import { ConflictException } from '@nestjs/common';
import { mongo, Types } from 'mongoose';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';

export const courseWriteConcern = { w: 'majority' as const, j: true };
export const idCollation = { locale: 'en', strength: 2 };
export const newId = () => new Types.ObjectId().toHexString();
export function rawId(value: unknown): string | null {
  if (value instanceof Types.ObjectId) return value.toHexString();
  return validateObjectId(value)?.toLowerCase() ?? null;
}
export function oid(id: string) {
  if (!validateObjectId(id)) throw new Error('Invalid stored technical ID');
  return new Types.ObjectId(id);
}
export function refs(id: string) {
  return [id, oid(id)];
}
export function sessionPersonFilter(psychologistId: string, clientId: string) {
  return {
    psychologist: { $in: refs(psychologistId) },
    client: { $in: refs(clientId) },
  };
}
export function conflict(
  code: string,
  targetId?: string,
  resumeRequestId?: string,
): never {
  throw new ConflictException({
    statusCode: 409,
    code,
    targetId,
    ...(resumeRequestId ? { resumeRequestId } : {}),
  });
}
export interface Entry {
  clientEntryId?: string;
  user: Types.ObjectId | string;
  therapyRequest?: Types.ObjectId | string;
  descr?: string;
  status?: 'active' | 'archived';
  revision?: number;
  history?: Array<{
    action: 'archive' | 'restore';
    at: Date;
    by: string;
    comment?: string;
    inputVersion: string;
  }>;
}
export type LinkState =
  | 'manual'
  | 'pending'
  | 'pair'
  | 'REQUEST_MISSING'
  | 'REVERSE_MISMATCH'
  | 'PENDING_HAS_LINK'
  | 'MULTIPLE_REQUEST_LINKS'
  | 'ACCEPTED_WITHOUT_ENTRY'
  | 'OWNER_MISMATCH';
export interface LinkFacts {
  requestExists: boolean;
  accepted?: boolean;
  ownerMatches?: boolean;
  forwardCount: number;
  reverseCount: number;
  reverseMatches?: boolean;
  sessionLinked?: boolean;
}
// Counts include all profiles and requests. The optional request.user is
// intentionally absent: it is not one of the two course links.
export function classifyLink(facts: LinkFacts): LinkState {
  if (!facts.requestExists) {
    return facts.forwardCount
      ? 'REQUEST_MISSING'
      : facts.reverseCount
      ? 'REVERSE_MISMATCH'
      : 'manual';
  }
  if (!facts.accepted) {
    return facts.forwardCount || facts.reverseCount || facts.sessionLinked
      ? 'PENDING_HAS_LINK'
      : 'pending';
  }
  if (facts.forwardCount !== 1)
    return facts.forwardCount
      ? 'MULTIPLE_REQUEST_LINKS'
      : 'ACCEPTED_WITHOUT_ENTRY';
  if (!facts.ownerMatches) return 'OWNER_MISMATCH';
  if (facts.reverseCount !== 1 || !facts.reverseMatches)
    return 'REVERSE_MISMATCH';
  return 'pair';
}

// Keep legacy records raw on read. The driver requires known array fields
// for typed $push and $pull operations.
type CourseCollection<Arrays extends mongo.Document> = mongo.Collection &
  Pick<mongo.Collection<Arrays>, 'updateOne'>;

export class CourseRecords {
  readonly profiles = this.db.collection('psychologists') as CourseCollection<{
    clients?: Entry[];
    sessionAdmissions?: mongo.Document[];
  }>;
  readonly requests = this.db.collection(
    'therapyrequests',
  ) as CourseCollection<{
    history?: Entry['history'];
  }>;
  readonly users = this.db.collection('users');
  readonly sessions = this.db.collection('therapysessions');
  constructor(readonly db: mongo.Db) {}

  async ownerExists(profile: mongo.Document) {
    const id = rawId(profile?.user);
    return (
      !!id &&
      !!(await this.users.findOne({ _id: oid(id) }, { projection: { _id: 1 } }))
    );
  }

  async entries(field: 'therapyRequest' | 'clientEntryId', id: string) {
    const key = 'clients.' + field;
    return this.profiles
      .aggregate<{ owner: Types.ObjectId; entry: Entry }>(
        [
          { $match: { [key]: { $in: refs(id) } } },
          { $unwind: '$clients' },
          { $match: { [key]: { $in: refs(id) } } },
          {
            $project: {
              _id: 0,
              owner: '$_id',
              entry: {
                clientEntryId: '$clients.clientEntryId',
                user: '$clients.user',
                therapyRequest: '$clients.therapyRequest',
                status: '$clients.status',
                revision: '$clients.revision',
              },
            },
          },
          { $limit: 2 },
        ],
        { collation: idCollation },
      )
      .toArray();
  }

  async checkEntry(
    owner: string,
    entry: Entry,
    target: string,
    completing?: string,
  ) {
    const id = rawId(entry.clientEntryId);
    if (!id) conflict('ENTRY_ID_INVALID', target);
    const [same, reverse, user] = await Promise.all([
      this.entries('clientEntryId', id),
      this.requests
        .find(
          { clientEntryId: { $in: refs(id) } },
          { collation: idCollation, projection: { _id: 1 } },
        )
        .limit(2)
        .toArray(),
      rawId(entry.user) &&
        this.users.findOne(
          { _id: oid(rawId(entry.user)) },
          { projection: { _id: 1 } },
        ),
    ]);
    if (same.length !== 1 || rawId(same[0].owner) !== owner)
      conflict('ENTRY_ID_NOT_UNIQUE', target);
    if (!user) conflict('CLIENT_USER_MISSING', target);
    const requestId = rawId(entry.therapyRequest);
    if (!requestId && entry.therapyRequest != null)
      conflict('REQUEST_LINK_INVALID', target);
    const request =
      requestId &&
      (await this.requests.findOne(
        { _id: oid(requestId) },
        { projection: { history: 0 } },
      ));
    const forward = requestId
      ? await this.entries('therapyRequest', requestId)
      : [];
    if (
      request &&
      request.accepted != null &&
      typeof request.accepted !== 'boolean'
    )
      conflict('REQUEST_STATE_INVALID', target);
    const state = classifyLink({
      requestExists: !!request,
      accepted:
        request?.accepted ||
        (completing && request?.acceptance?.id === completing),
      forwardCount: forward.length,
      ownerMatches: rawId(request?.psychologist) === owner,
      reverseCount: reverse.length,
      reverseMatches:
        rawId(reverse[0]?._id) === requestId &&
        rawId(request?.clientEntryId) === id,
    });
    if (state !== 'pair' && state !== 'manual') conflict(state, target);
    return { state, archived: (request || entry).status === 'archived' };
  }

  async checkPending(request: mongo.WithId<mongo.Document>) {
    const id = rawId(request._id);
    const state = classifyLink({
      requestExists: true,
      accepted: false,
      forwardCount: (await this.entries('therapyRequest', id)).length,
      reverseCount: request.clientEntryId != null ? 1 : 0,
      sessionLinked: !!(await this.sessions.findOne(
        { therapyRequest: { $in: refs(id) } },
        { projection: { _id: 1 }, collation: idCollation },
      )),
    });
    if (state !== 'pending') conflict(state, id);
  }

  async checkPair(request: mongo.WithId<mongo.Document>, completing?: string) {
    const id = rawId(request._id);
    const links = await this.entries('therapyRequest', id);
    if (links.length !== 1)
      conflict(
        links.length ? 'MULTIPLE_REQUEST_LINKS' : 'ACCEPTED_WITHOUT_ENTRY',
        id,
      );
    const owner = rawId(request.psychologist);
    if (rawId(links[0].owner) !== owner) conflict('OWNER_MISMATCH', id);
    const profile = await this.profiles.findOne(
      { _id: oid(owner) },
      { projection: { user: 1 } },
    );
    if (!(await this.ownerExists(profile))) conflict('OWNER_USER_MISSING', id);
    await this.checkEntry(owner, links[0].entry, id, completing);
    return links[0].entry;
  }

  // Bulk lists use the same raw link counts as addressable commands. Populate
  // would discard a dangling reference, and checking one row at a time would
  // turn each queue read into a series of database round trips.
  async listLinkCounts(
    requestIds: string[],
    entryIds: string[],
    pendingIds: string[] = [],
  ) {
    const requestRefs = [...new Set(requestIds.filter(Boolean))].flatMap(refs);
    const entryRefs = [...new Set(entryIds.filter(Boolean))].flatMap(refs);
    const match = {
      $or: [
        { 'clients.therapyRequest': { $in: requestRefs } },
        { 'clients.clientEntryId': { $in: entryRefs } },
      ],
    };
    const [links, reverse, meetings] = await Promise.all([
      this.profiles
        .aggregate<{ owner: unknown; request: unknown; entry: unknown }>(
          [
            { $match: match },
            { $unwind: '$clients' },
            { $match: match },
            {
              $project: {
                _id: 0,
                owner: '$_id',
                request: '$clients.therapyRequest',
                entry: '$clients.clientEntryId',
              },
            },
          ],
          { collation: idCollation },
        )
        .toArray(),
      this.requests
        .find(
          { clientEntryId: { $in: entryRefs } },
          { projection: { clientEntryId: 1 }, collation: idCollation },
        )
        .toArray(),
      pendingIds.length
        ? this.sessions.distinct(
            'therapyRequest',
            {
              therapyRequest: { $in: pendingIds.flatMap(refs) },
            },
            { collation: idCollation },
          )
        : [],
    ]);
    const byRequest = new Map<string, typeof links>(),
      byEntry = new Map<string, number>(),
      reverseCounts = new Map<string, number>();
    for (const link of links) {
      const rid = rawId(link.request),
        eid = rawId(link.entry);
      if (rid) {
        const group = byRequest.get(rid) ?? [];
        group.push(link);
        byRequest.set(rid, group);
      }
      if (eid) byEntry.set(eid, (byEntry.get(eid) ?? 0) + 1);
    }
    for (const row of reverse) {
      const id = rawId(row.clientEntryId);
      reverseCounts.set(id, (reverseCounts.get(id) ?? 0) + 1);
    }
    const sessions = new Set(meetings.map(rawId));
    return {
      requestCase: (
        rid: string,
        eid: string,
        owner: string,
        accepted: boolean,
      ) => {
        const rows = byRequest.get(rid) ?? [];
        const state = classifyLink({
          requestExists: true,
          accepted,
          forwardCount: rows.length,
          ownerMatches: rawId(rows[0]?.owner) === owner,
          reverseCount: eid ? reverseCounts.get(eid) ?? 0 : 0,
          reverseMatches: !!eid && rawId(rows[0]?.entry) === eid,
          sessionLinked: sessions.has(rid),
        });
        if (state !== 'pair' && state !== 'pending') return state;
        return eid && byEntry.get(eid) !== 1 ? 'ENTRY_ID_NOT_UNIQUE' : null;
      },
      entryCase: (eid: string, manual: boolean) =>
        !eid
          ? 'ENTRY_ID_INVALID'
          : byEntry.get(eid) !== 1
          ? 'ENTRY_ID_NOT_UNIQUE'
          : manual && reverseCounts.has(eid)
          ? 'REVERSE_MISMATCH'
          : null,
    };
  }

  async pendingFor(owner: string, user: string) {
    return this.requests.findOne(
      {
        'acceptance.owner': owner,
        acceptancePending: true,
        'acceptance.userId': user,
      },
      { projection: { _id: 1, 'acceptance.entryId': 1 } },
    );
  }
}
