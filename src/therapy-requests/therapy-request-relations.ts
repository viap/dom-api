import { mongo, Types } from 'mongoose';
import {
  conflict,
  idCollation,
  oid,
  rawId,
  refs,
} from '@/psychologists/course-records';
import { isClosedApplication } from '@/applications/application-editor';

export type RequestRelation =
  | { kind: 'ordinary' }
  | { kind: 'linked'; application: mongo.WithId<mongo.Document> }
  | { kind: 'conflict' };
export function applicationAvailable(app: mongo.Document) {
  return (
    !Object.prototype.hasOwnProperty.call(app, 'intakePending') &&
    !app.trash &&
    !isClosedApplication(app.status) &&
    ![
      'reservation',
      'activeSave',
      'writeAttempt',
      'registrationWrite',
      'lifecycleOperation',
      'replyOperation',
      'deliveryOperation',
    ].some((key) => app[key] != null)
  );
}
const references = (value: unknown, id: string) =>
  rawId(value) === id ||
  (Array.isArray(value) && value.some((item) => rawId(item) === id));
export class TherapyRequestRelations {
  constructor(readonly db: mongo.Db) {}
  async classifyMany(
    rows: mongo.Document[],
  ): Promise<Map<string, RequestRelation>> {
    const result = new Map<string, RequestRelation>();
    if (!rows.length) return result;
    const ids = rows.map((row) => rawId(row._id)).filter(Boolean);
    const sources = rows
      .map((row) => rawId(row.sourceApplicationId))
      .filter(Boolean);
    const apps = await this.db
      .collection<mongo.Document & { _id: string | Types.ObjectId }>(
        'applications',
      )
      .find({
        $or: [
          { _id: { $in: sources.flatMap(refs) } },
          { 'handoff.requestId': { $in: ids.flatMap(refs) } },
        ],
      })
      .collation(idCollation)
      .toArray();
    const sourceIds = [
      ...new Set([
        ...sources,
        ...apps.map((app) => rawId(app._id)).filter(Boolean),
      ]),
    ];
    const linked = sourceIds.length
      ? await this.db
          .collection('therapyrequests')
          .find(
            { sourceApplicationId: { $in: sourceIds.flatMap(refs) } },
            { projection: { sourceApplicationId: 1 } },
          )
          .collation(idCollation)
          .toArray()
      : [];
    for (const row of rows) {
      const id = rawId(row._id),
        source = rawId(row.sourceApplicationId);
      const matches = apps.filter(
        (app) =>
          rawId(app._id) === source || references(app.handoff?.requestId, id),
      );
      if (
        row.sourceApplicationId == null &&
        row.websiteHandoff == null &&
        !matches.length
      ) {
        result.set(id, { kind: 'ordinary' });
        continue;
      }
      const app = matches[0];
      const pair =
        row.sourceApplicationId instanceof Types.ObjectId &&
        matches.length === 1 &&
        app?._id instanceof Types.ObjectId &&
        String(app._id) === source &&
        app.handoff?.requestId === id &&
        !Object.prototype.hasOwnProperty.call(app, 'intakePending') &&
        linked.filter((other) => references(other.sourceApplicationId, source))
          .length === 1 &&
        Number.isSafeInteger(app.handoff.revision) &&
        app.handoff.revision > 0 &&
        app.handoff.revision === row.websiteHandoff?.revision &&
        app.handoff.state === row.websiteHandoff?.state &&
        (app.handoff.psychologistId ?? null) === rawId(row.psychologist) &&
        (app.handoff.state === 'accepted') === (row.accepted === true);
      result.set(
        id,
        pair
          ? { kind: 'linked', application: app as mongo.WithId<mongo.Document> }
          : { kind: 'conflict' },
      );
    }
    return result;
  }
  async classify(row: mongo.Document) {
    return (await this.classifyMany([row])).get(rawId(row._id));
  }
  async require(row: mongo.Document) {
    const relation = await this.classify(row);
    if (relation.kind === 'conflict')
      conflict('REQUEST_LINK_INVALID', String(row._id));
    return relation;
  }
  async read(id: string) {
    if (!rawId(id)) return null;
    return this.db.collection('therapyrequests').findOne({ _id: oid(id) });
  }
}
