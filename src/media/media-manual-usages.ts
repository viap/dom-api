import { ServiceUnavailableException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { DomainDocument } from '@/domains/schemas/domain.schema';
import { EventStatus } from '@/events/enums/event-status.enum';
import { PageStatus } from '@/pages/enums/page-status.enum';
import { PageDocument } from '@/pages/schemas/page.schema';
import { DomainEventDocument } from '@/events/schemas/domain-event.schema';
import { PageRootBlock } from '@/pages/types/page-block.interface';
import { ManualReference } from './types/media-usage.interface';
import { normalizeEffectiveLifecycle } from '@/events/utils/event-lifecycle';
import { blockPlacements } from './media-placements';
import {
  Sources,
  pagePaths,
  rootPaths,
  readMediaUsages,
  candidates,
} from './media-usages';
import {
  extractHtmlImageReferences,
  extractSeoReferences,
  MediaUsageAddresses,
} from './media-manual-references';
import {
  ManualMediaUsages,
  MediaOwner,
  MediaUsageCursor,
  OwnerKind,
  ownerKinds,
} from './types/media-usage.interface';

const BATCH_SIZE = 21;
export const MEDIA_USAGE_BUDGET_MS = 25_000;
export class MediaUsageReadBudget {
  // Request-local diagnostic context. Only fixed operation names may be logged.
  stage: OwnerKind | 'media' | 'domain' | 'structured' | 'html' | 'seo' =
    'media';
  readonly controller = new AbortController();
  readonly deadline = Date.now() + MEDIA_USAGE_BUDGET_MS;
  private readonly timer = setTimeout(
    () => this.controller.abort(),
    MEDIA_USAGE_BUDGET_MS,
  );
  private readonly cancel = () => this.controller.abort();
  constructor(private readonly signal?: AbortSignal) {
    signal?.addEventListener('abort', this.cancel, { once: true });
    if (signal?.aborted) this.cancel();
  }
  check() {
    if (this.controller.signal.aborted || Date.now() >= this.deadline)
      throw new ServiceUnavailableException('Media usage check interrupted');
  }
  options() {
    this.check();
    return {
      maxTimeMS: Math.max(1, this.deadline - Date.now()),
      signal: this.controller.signal,
    };
  }
  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.signal?.removeEventListener('abort', this.cancel);
  }
}
const htmlCommon = [
  'content',
  'buttons.block.content',
  'customItems.button.block.content',
  'snippets.button.block.content',
];
export const htmlRootPaths = [
  ...htmlCommon,
  'items.buttons.block.content',
  'items.button.block.content',
].map((path) => 'blocks.' + path);
export const htmlPagePaths = [
  ...htmlRootPaths,
  ...htmlCommon.map((path) => 'blocks.blocks.' + path),
];
export function seoCandidateFilter(mediaId: string) {
  return {
    $expr: {
      $anyElementTrue: {
        $map: {
          input: {
            $objectToArray: {
              $cond: [{ $eq: [{ $type: '$seo' }, 'object'] }, '$seo', {}],
            },
          },
          as: 'field',
          in: {
            $regexMatch: {
              input: {
                $cond: [
                  { $eq: [{ $type: '$$field.v' }, 'string'] },
                  '$$field.v',
                  '',
                ],
              },
              regex: mediaId,
              options: 'i',
            },
          },
        },
      },
    },
  };
}
export async function readManualMediaUsages(
  models: Sources & { domain: Model<DomainDocument> },
  mediaId: string,
  cursor: MediaUsageCursor | undefined,
  addresses: MediaUsageAddresses | undefined,
  domainScope: ManualMediaUsages['domainScope'],
  budget: MediaUsageReadBudget,
): Promise<ManualMediaUsages> {
  if (!addresses) {
    budget.stage = 'structured';
    const legacy = await readMediaUsages(models, mediaId, cursor, budget);
    return {
      ...legacy,
      owners: legacy.owners.map((owner) => ({
        ...owner,
        manualReferences: [],
      })),
      coverage: 'manual-v1',
      domainScope: 'notApplicable',
      ...(!cursor ? { domains: [] } : {}),
    };
  }
  const result: ManualMediaUsages = {
    mediaId,
    owners: [],
    nextCursor: null,
    coverage: 'manual-v1',
    domainScope,
  };
  const media = new Types.ObjectId(mediaId);
  if (!cursor) {
    result.domains = [];
    if (addresses) {
      budget.stage = 'domain';
      const domains = await models.domain
        .find(domainScope === 'all' ? {} : { isActive: true })
        .select('title slug isActive seo')
        .sort({ order: 1, _id: 1 })
        .setOptions(budget.options())
        .lean()
        .exec();
      for (const doc of domains) {
        budget.check();
        budget.stage = 'seo';
        const manualReferences = extractSeoReferences(
          doc.seo,
          mediaId,
          addresses,
        );
        if (manualReferences.length)
          result.domains.push({
            id: doc._id.toString(),
            title: doc.title,
            slug: doc.slug,
            isActive: doc.isActive,
            manualReferences,
          });
      }
    }
  }
  for (const kind of ownerKinds.slice(
    cursor ? ownerKinds.indexOf(cursor.kind) : 0,
  )) {
    budget.stage = kind;
    if (kind === 'person' || kind === 'partner') {
      const batch = await candidates(
        models,
        kind,
        mediaId,
        cursor?.kind === kind ? cursor.id : undefined,
        BATCH_SIZE - result.owners.length,
        budget,
      );
      budget.check();
      for (const owner of batch) {
        if (result.owners.length === 20) {
          const last = result.owners[19];
          result.nextCursor = [mediaId, last.kind, last.id].join(':');
          return result;
        }
        result.owners.push({ ...owner, manualReferences: [] });
      }
      continue;
    }
    const model = models[kind] as Model<PageDocument | DomainEventDocument>;
    const structural = {
      $or: [
        ...(kind === 'event' ? [{ mediaId: media }] : []),
        ...(kind === 'page' ? pagePaths : rootPaths).map((path) => ({
          [path]: mediaId,
        })),
      ],
    };
    const filters: Record<string, unknown>[] = [structural];
    if (addresses && (kind === 'page' || kind === 'event')) {
      filters.push(
        {
          $or: (kind === 'page' ? htmlPagePaths : htmlRootPaths).map(
            (path) => ({ [path]: { $regex: mediaId, $options: 'i' } }),
          ),
        },
        seoCandidateFilter(mediaId),
      );
    }
    const streams = filters.map((filter) => ({
      filter,
      after: cursor?.kind === kind ? cursor.id : undefined,
      ids: [] as string[],
      done: false,
    }));
    while (true) {
      const ids: string[] = [];
      while (ids.length < BATCH_SIZE) {
        for (const stream of streams) {
          if (stream.ids.length || stream.done) continue;
          const docs = await model
            .find({
              ...stream.filter,
              ...(stream.after
                ? { _id: { $gt: new Types.ObjectId(stream.after) } }
                : {}),
            })
            .select('_id')
            .sort({ _id: 1 })
            .limit(BATCH_SIZE)
            .setOptions(budget.options())
            .lean()
            .exec();
          stream.ids = docs.map((doc) => doc._id.toString());
          stream.done = docs.length < BATCH_SIZE;
          if (docs.length) stream.after = stream.ids[stream.ids.length - 1];
        }
        budget.check();
        const next = streams
          .map((stream) => stream.ids[0])
          .filter(Boolean)
          .sort()[0];
        if (!next) break;
        ids.push(next);
        for (const stream of streams)
          if (stream.ids[0] === next) stream.ids.shift();
      }
      if (!ids.length) break;
      const fields = 'title slug domainId status mediaId blocks seo';
      const docs = await model
        .find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
        .select(fields)
        .setOptions(budget.options())
        .lean()
        .exec();
      const byId = new Map(docs.map((doc) => [doc._id.toString(), doc]));
      for (const id of ids) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        budget.check();
        const doc = byId.get(id);
        if (!doc) continue;
        const owner = toOwner(kind, doc, mediaId, addresses, budget);
        budget.check();
        if (!owner.placements.length && !owner.manualReferences.length)
          continue;
        if (result.owners.length === 20) {
          const last = result.owners[19];
          result.nextCursor = [mediaId, last.kind, last.id].join(':');
          return result;
        }
        result.owners.push(owner);
      }
    }
  }
  budget.check();
  return result;
}
function toOwner(
  kind: OwnerKind,
  doc: {
    _id: Types.ObjectId;
    slug?: string;
    title: string;
    domainId?: Types.ObjectId;
    status: PageStatus | EventStatus;
    mediaId?: Types.ObjectId;
    blocks?: unknown[];
    seo?: unknown;
  },
  mediaId: string,
  addresses: MediaUsageAddresses,
  budget: MediaUsageReadBudget,
): MediaOwner {
  const base = {
    kind,
    id: doc._id.toString(),
    ...(doc.slug ? { slug: doc.slug } : {}),
  };
  const manualReferences: ManualReference[] = [];
  budget.stage = 'structured';
  const placements = blockPlacements(
    doc.blocks as PageRootBlock[],
    mediaId,
    (content, segments, hidden) => {
      budget.stage = 'html';
      manualReferences.push(
        ...extractHtmlImageReferences(
          content,
          mediaId,
          addresses,
          segments,
          hidden,
        ),
      );
      budget.stage = 'structured';
    },
  );
  budget.stage = 'seo';
  manualReferences.push(...extractSeoReferences(doc.seo, mediaId, addresses));
  budget.stage = kind;
  if (kind === 'event' && doc.mediaId?.toString() === mediaId)
    placements.unshift({ hidden: false, segments: [{ type: 'cover' }] });
  return {
    ...base,
    label: doc.title,
    status:
      kind === 'event'
        ? normalizeEffectiveLifecycle(doc.status)
        : (doc.status as PageStatus),
    ...(kind === 'event' ? { domainId: doc.domainId.toString() } : {}),
    placements,
    manualReferences,
  };
}
