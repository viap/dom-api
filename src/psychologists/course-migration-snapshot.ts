import {
  systemArchiveActor,
  systemArchiveReasons,
} from '@/therapy-requests/therapy-request-assignment';
import { createHmac } from 'node:crypto';
import { mongo } from 'mongoose';

export const domain = [
  'psychologists',
  'therapyrequests',
  'therapysessions',
  'users',
];
export const codec = {
  promoteValues: false,
  promoteLongs: false,
  bsonRegExp: true,
};
export type Row = mongo.Document;
export type Image = { key: string; hash: string; doc: Row };
export type Snapshot = {
  catalog: Record<string, string>;
  indexes: Record<string, mongo.Document[]>;
  hashes: Record<string, Record<string, string>>;
  rows: Record<string, Image[]>;
};
const fields: Record<string, string[]> = {
  users: [],
  therapysessions: [
    'clientEntryId',
    'therapyRequest',
    'psychologist',
    'client',
  ],
  psychologists: [
    'user',
    'clients',
    'courseLocks',
    'courseVersions',
    'manualIntents',
    'sessionAdmissions',
    'deletionGeneration',
  ],
  therapyrequests: [
    'user',
    'psychologist',
    'accepted',
    'clientEntryId',
    'acceptancePending',
    'acceptance',
    'courseRevision',
    'status',
    'history',
  ],
};
export class MigrationError extends Error {}
export function requireFact(value: unknown, code: string): asserts value {
  if (!value) throw new MigrationError(code);
}
export async function requireTtlFence(db: mongo.Db, code: string) {
  const ttl = await db
    .admin()
    .command({ getParameter: 1, ttlMonitorEnabled: 1 })
    .catch(() => null);
  requireFact(ttl?.ttlMonitorEnabled === false, code);
}
export function digest(key: string, value: string | Uint8Array) {
  return createHmac('sha256', key).update(value).digest('hex');
}
export function bytes(doc: Row) {
  return mongo.BSON.serialize(doc);
}
export function own(doc: Row, field: string) {
  return Object.prototype.hasOwnProperty.call(doc, field);
}
export function technical(value: unknown): string | null {
  if (value instanceof mongo.ObjectId) return value.toHexString();
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)
    ? value.toLowerCase()
    : null;
}
export function plain(value: unknown): value is Row {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}
// Preserve only structurally valid transition history as an empty array in the
// relationship graph. Full bytes remain covered by the offline document hash.
export function historyShape(value: unknown, request = false) {
  if (!Array.isArray(value)) return value;
  const valid = value.every(
    (e) =>
      plain(e) &&
      ['archive', 'restore'].includes(e.action) &&
      e.at instanceof Date &&
      (technical(e.by) ||
        (request &&
          e.action === 'archive' &&
          e.by === systemArchiveActor &&
          Object.prototype.hasOwnProperty.call(
            systemArchiveReasons,
            e.reason,
          ))) &&
      typeof e.inputVersion === 'string' &&
      /^[0-9a-f]{64}$/.test(e.inputVersion) &&
      (e.comment === undefined || typeof e.comment === 'string'),
  );
  return valid ? [] : false;
}
export function decodeRaw(raw: Buffer) {
  const doc = mongo.BSON.deserialize(raw, codec);
  requireFact(
    own(doc, '_id') && Buffer.from(bytes(doc)).equals(raw),
    'UNSUPPORTED_BSON_ROUNDTRIP',
  );
  return doc;
}
export async function snapshot(
  db: mongo.Db,
  key: string,
  mode: boolean | 'recovery' = false,
): Promise<Snapshot> {
  const runtime = mode === true;
  const catalog: Snapshot['catalog'] = Object.create(null);
  const indexCatalog: Snapshot['indexes'] = Object.create(null);
  const hashes: Snapshot['hashes'] = Object.create(null);
  const rows: Snapshot['rows'] = Object.create(null);
  for (const col of (
    await db.listCollections({}, { nameOnly: false }).toArray()
  ).sort((a, b) => a.name.localeCompare(b.name))) {
    if (runtime && !domain.includes(col.name)) continue;
    requireFact(
      'info' in col && col.type === 'collection' && col.info?.uuid,
      'UNSUPPORTED_COLLECTION',
    );
    const uuid = col.info.uuid.toString('hex');
    catalog[col.name] = uuid + ':' + digest(key, bytes(col.options ?? {}));
    if (!runtime) {
      const indexes = await db.collection(col.name).listIndexes().toArray();
      indexes.sort((a, b) => a.name.localeCompare(b.name));
      indexCatalog[col.name] = indexes;
      catalog[col.name] += ':' + digest(key, bytes({ indexes }));
    }
    hashes[col.name] = Object.create(null);
    if (domain.includes(col.name)) rows[col.name] = [];
    // The full raw document is retained only while verifying this cursor item.
    // Runtime needs only the identity graph, never other collections' payloads.
    const collection = db.collection(col.name);
    const projection = runtime
      ? Object.fromEntries(
          ['_id', ...fields[col.name]].map((field) => [field, 1]),
        )
      : undefined;
    for await (const value of collection.find(
      {},
      { raw: true, promoteValues: false, projection },
    )) {
      const raw = value as unknown as Buffer;
      requireFact(Buffer.isBuffer(raw), 'RAW_BSON_UNAVAILABLE');
      const doc = decodeRaw(raw);
      const token = digest(key, bytes({ _id: doc._id }));
      requireFact(!own(hashes[col.name], token), 'DUPLICATE_TYPED_ID');
      const hash = digest(key, raw);
      hashes[col.name][token] = hash;
      if (rows[col.name]) {
        // Keep only the fields needed for relationship classification.
        const subset: Row = { _id: doc._id };
        for (const f of fields[col.name]) if (own(doc, f)) subset[f] = doc[f];
        if (Array.isArray(subset.clients))
          subset.clients = subset.clients.map((card) => {
            if (!plain(card)) return card;
            const facts: Row = {};
            for (const f of [
              'user',
              'clientEntryId',
              'therapyRequest',
              'status',
              'history',
              'revision',
            ])
              if (own(card, f))
                facts[f] = f === 'history' ? historyShape(card[f]) : card[f];
            return facts;
          });
        if (own(subset, 'history'))
          subset.history = historyShape(
            subset.history,
            col.name === 'therapyrequests',
          );
        rows[col.name].push({ key: token, hash, doc: subset });
      }
    }
  }
  requireFact(
    domain.every((n) => own(rows, n)),
    'MISSING_REQUIRED_COLLECTION',
  );
  requireFact(
    mode !== false || (rows.users.length && rows.psychologists.length),
    'EMPTY_OR_WRONG_DATABASE',
  );
  return { catalog, indexes: indexCatalog, hashes, rows };
}
