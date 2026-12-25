import type { MediaUsageReadBudget } from './media-manual-usages';
import { Model, Types } from 'mongoose';
import type { DomainEventDocument } from '@/events/schemas/domain-event.schema';
import { normalizeEffectiveLifecycle } from '@/events/utils/event-lifecycle';
import type { PageDocument } from '@/pages/schemas/page.schema';
import type { PageRootBlock } from '@/pages/types/page-block.interface';
import type { PartnerDocument } from '@/partners/schemas/partner.schema';
import type { PersonDocument } from '@/people/schemas/person.schema';
import { blockPlacements } from './media-placements';
import {
  MediaOwner,
  MediaUsageCursor,
  MediaUsages,
  OwnerKind,
  ownerKinds,
} from './types/media-usage.interface';

const PAGE_SIZE = 20;
export interface Sources {
  page: Model<PageDocument>;
  event: Model<DomainEventDocument>;
  person: Model<PersonDocument>;
  partner: Model<PartnerDocument>;
}

// Button content is one level deep. Groups are page-only and cannot contain Hero.
const leaves = ['media.mediaId', 'items.mediaId', 'customItems.mediaId'];
const buttonLeaves = (prefix: string) =>
  leaves.map((leaf) => prefix + '.block.' + leaf);
const commonPaths = [
  ...leaves,
  ...buttonLeaves('buttons'),
  ...buttonLeaves('customItems.button'),
  ...buttonLeaves('snippets.button'),
];
export const rootPaths = [
  ...commonPaths,
  'backgroundMedia.mediaId',
  ...buttonLeaves('items.buttons'),
  ...buttonLeaves('items.button'),
].map((path) => 'blocks.' + path);
export const pagePaths = [
  ...rootPaths,
  ...commonPaths.map((path) => 'blocks.blocks.' + path),
];

export async function candidates(
  models: Sources,
  kind: OwnerKind,
  mediaId: string,
  after: string | undefined,
  limit: number,
  budget?: MediaUsageReadBudget,
): Promise<MediaOwner[]> {
  const range = after ? { _id: { $gt: new Types.ObjectId(after) } } : {};
  const media = new Types.ObjectId(mediaId);
  const base = (doc: { _id: Types.ObjectId; slug?: string }) => ({
    kind,
    id: doc._id.toString(),
    ...(doc.slug ? { slug: doc.slug } : {}),
  });
  switch (kind) {
    case 'page': {
      const docs = await withBudget(
        models.page
          .find({
            ...range,
            $or: pagePaths.map((path) => ({ [path]: mediaId })),
          })
          .select('title slug status blocks')
          .sort({ _id: 1 })
          .limit(limit),
        budget,
      )
        .lean()
        .exec();
      return docs.map((doc) => ({
        ...base(doc),
        label: doc.title,
        status: doc.status,
        placements: blockPlacements(doc.blocks as PageRootBlock[], mediaId),
      }));
    }
    case 'event': {
      const docs = await withBudget(
        models.event
          .find({
            ...range,
            $or: [
              { mediaId: media },
              ...rootPaths.map((path) => ({ [path]: mediaId })),
            ],
          })
          .select('title slug domainId status mediaId blocks')
          .sort({ _id: 1 })
          .limit(limit),
        budget,
      )
        .lean()
        .exec();
      return docs.map((doc) => {
        const placements = blockPlacements(
          doc.blocks as PageRootBlock[],
          mediaId,
        );
        if (doc.mediaId?.equals(media)) {
          placements.unshift({ hidden: false, segments: [{ type: 'cover' }] });
        }
        return {
          ...base(doc),
          label: doc.title,
          domainId: doc.domainId.toString(),
          status: normalizeEffectiveLifecycle(doc.status),
          placements,
        };
      });
    }
    case 'person': {
      const docs = await withBudget(
        models.person
          .find({ ...range, photoId: media })
          .select('fullName slug isPublished')
          .sort({ _id: 1 })
          .limit(limit),
        budget,
      )
        .lean()
        .exec();
      return docs.map((doc) => ({
        ...base(doc),
        label: doc.fullName,
        status: doc.isPublished ? 'published' : 'unpublished',
        placements: [{ hidden: false, segments: [{ type: 'photo' }] }],
      }));
    }
    case 'partner': {
      const docs = await withBudget(
        models.partner
          .find({ ...range, logoId: media })
          .select('title slug isPublished')
          .sort({ _id: 1 })
          .limit(limit),
        budget,
      )
        .lean()
        .exec();
      return docs.map((doc) => ({
        ...base(doc),
        label: doc.title,
        status: doc.isPublished ? 'published' : 'unpublished',
        placements: [{ hidden: false, segments: [{ type: 'logo' }] }],
      }));
    }
  }
}

export async function readMediaUsages(
  models: Sources,
  mediaId: string,
  cursor?: MediaUsageCursor,
  budget?: MediaUsageReadBudget,
): Promise<MediaUsages> {
  const owners: MediaOwner[] = [];
  for (const kind of ownerKinds.slice(
    cursor ? ownerKinds.indexOf(cursor.kind) : 0,
  )) {
    let after = cursor?.kind === kind ? cursor.id : undefined;
    // A legacy Hero button shadowed by buttons[] can match the index but yield
    // no placement. Look ahead by one actual owner, even across collections.
    let limit = PAGE_SIZE + 1 - owners.length;
    while (true) {
      const batch = await candidates(
        models,
        kind,
        mediaId,
        after,
        limit,
        budget,
      );
      budget?.check();
      for (const owner of batch) {
        if (!owner.placements.length) continue;
        if (owners.length === PAGE_SIZE) {
          const last = owners[PAGE_SIZE - 1];
          return {
            mediaId,
            owners,
            nextCursor: [mediaId, last.kind, last.id].join(':'),
          };
        }
        owners.push(owner);
      }
      if (batch.length < limit) break;
      after = batch[batch.length - 1].id;
      // A run of shadowed matches at the boundary must not cost one query each.
      limit = PAGE_SIZE + 1;
    }
  }
  return { mediaId, owners, nextCursor: null };
}

function withBudget<T>(query: T, budget?: MediaUsageReadBudget): T {
  if (budget)
    (query as T & { setOptions(options: unknown): T }).setOptions(
      budget.options(),
    );
  return query;
}
