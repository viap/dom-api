import { mongo, Types } from 'mongoose';
import {
  CourseRecords,
  courseWriteConcern,
  conflict,
  idCollation,
  oid,
  rawId,
  refs,
} from './course-records';

interface Marker {
  id: string;
  owner: string;
  client: string;
  entryId: string;
}

// Registration precedes final admission. Archive writers do not consult this field.
export class SessionAdmission {
  readonly id = new Types.ObjectId();
  private marker?: Marker;
  constructor(
    private readonly records: CourseRecords,
    private readonly owner: string,
    private readonly client: string,
  ) {}
  async register(entryId: string) {
    const marker = {
      id: this.id.toHexString(),
      owner: rawId(this.owner),
      client: rawId(this.client),
      entryId: rawId(entryId),
    };
    this.marker = marker;
    const result = await this.records.profiles.updateOne(
      {
        _id: oid(this.owner),
        clients: {
          $elemMatch: {
            clientEntryId: { $in: refs(marker.entryId) },
            user: { $in: refs(marker.client) },
            therapyRequest: null,
            status: { $ne: 'archived' },
          },
        },
        'sessionAdmissions.id': { $ne: marker.id },
      },
      { $push: { sessionAdmissions: marker }, $inc: { deletionGeneration: 1 } },
      { collation: idCollation, writeConcern: courseWriteConcern },
    );
    if (!result.matchedCount) conflict('COURSE_PROTECTED', this.owner);
  }
  async release() {
    if (!this.marker) return;
    const marker = this.marker;
    await this.records.profiles.updateOne(
      { _id: oid(this.owner), sessionAdmissions: { $elemMatch: marker } },
      { $pull: { sessionAdmissions: { ...marker } } },
      { writeConcern: courseWriteConcern },
    );
    this.marker = undefined;
  }
  async releaseIfSaved() {
    if (!this.marker) return;
    const m = this.marker;
    if (
      await this.records.sessions.findOne(
        {
          _id: this.id,
          psychologist: { $in: refs(m.owner) },
          client: { $in: refs(m.client) },
          clientEntryId: { $in: refs(m.entryId) },
          therapyRequest: null,
        },
        {
          projection: { _id: 1 },
          collation: idCollation,
          readConcern: { level: 'majority' },
        },
      )
    )
      await this.release();
  }
}

export function deletionGuard(profile: mongo.Document, entryId?: string) {
  const pins = profile.sessionAdmissions ?? [],
    generation = profile.deletionGeneration ?? 0;
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !Array.isArray(pins) ||
    pins.some((pin) => !entryId || rawId(pin?.entryId) === entryId)
  )
    conflict('COURSE_PROTECTED', rawId(profile._id));
  return {
    deletionGeneration: generation || { $in: [0, null] },
    ...(entryId
      ? { sessionAdmissions: { $not: { $elemMatch: { entryId } } } }
      : { 'sessionAdmissions.0': { $exists: false } }),
  };
}

export async function hasSavedSession(
  records: CourseRecords,
  owner: string,
  cards: { clientEntryId?: unknown; user: unknown }[],
) {
  const entries = cards
    .map((c) => rawId(c.clientEntryId))
    .filter(Boolean)
    .flatMap(refs);
  const users = cards
    .map((c) => rawId(c.user))
    .filter(Boolean)
    .flatMap(refs);
  return records.sessions.findOne(
    {
      $or: [
        { clientEntryId: { $in: entries } },
        {
          psychologist: { $in: refs(owner) },
          client: { $in: users },
          clientEntryId: null,
          therapyRequest: null,
        },
      ],
    },
    { projection: { _id: 1 }, collation: idCollation },
  );
}
