import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mongo } from 'mongoose';
import { classify, Edit } from './prepare-client-entries';
import { schemaVersion } from './course-schema-version';
import { isCourseIndex } from './course-index-readiness';
import {
  bytes,
  codec,
  digest,
  domain,
  requireFact,
  Row,
  snapshot,
  Snapshot,
} from './course-migration-snapshot';

const toolHash = createHash('sha256');
for (const modulePath of [
  './course-migration',
  './course-migration-cli',
  './course-migration-operator',
  './course-recovery',
  './prepare-client-entries',
  './course-migration-snapshot',
  './course-index-readiness',
  './course-schema-version',
]) {
  toolHash.update(readFileSync(require.resolve(modulePath)));
}
export const toolVersion = 'course-offline-v1:' + toolHash.digest('hex');
export const receiptFormat = 1;
export { schemaVersion };
export interface Binding {
  deployment: string;
  database: string;
  profileUuid: string;
  release: string;
  backup: string;
}
export interface Manifest {
  runId: string;
  version: string;
  target: Binding;
  catalog: Snapshot['catalog'];
  baseline: Snapshot['hashes'];
  changes: Edit[];
  historical: string[];
  runtimeHistorical: string[];
}
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
export function validateTarget(data: Snapshot, db: mongo.Db, target: Binding) {
  requireFact(
    target.database === db.databaseName &&
      data.catalog.psychologists.split(':')[0] === target.profileUuid &&
      target.deployment &&
      target.release &&
      target.backup,
    'TARGET_MISMATCH',
  );
}
export async function plan(
  db: mongo.Db,
  key: string,
  target: Binding,
): Promise<Manifest> {
  const data = await snapshot(db, key);
  validateTarget(data, db, target);
  const { cases, changes } = classify(data, key, { allocate: true });
  requireFact(
    !Object.keys(cases.blocking).length,
    'BLOCKING_INVENTORY:' + Object.keys(cases.blocking).join(','),
  );
  return {
    runId: randomUUID(),
    version: toolVersion,
    target,
    catalog: data.catalog,
    baseline: data.hashes,
    changes,
    historical: cases.historical,
    runtimeHistorical: cases.runtimeHistorical,
  };
}
function revisionValue(type: string, n: number) {
  if (type === 'Int32') return new mongo.Int32(n);
  if (type === 'Long') return mongo.Long.fromNumber(n);
  if (type === 'Double') return new mongo.Double(n);
  requireFact(false, 'REVISION_TYPE');
}
// Independent inverse of the allowlist. After removing only exact authorized
// additions and restoring the precise original numeric type, every BSON byte
// must agree with the frozen document, including order and unrelated fields.
function isPost(doc: Row, edit: Edit, key: string, expected: string) {
  const copy = mongo.BSON.deserialize(bytes(doc), codec);
  if (edit.collection === 'psychologists') {
    for (const [path, val] of Object.entries(edit.fields)) {
      const m = /^clients\.(0|[1-9]\d*)\.clientEntryId$/.exec(path);
      requireFact(m && /^[a-f0-9]{24}$/.test(val), 'INVALID_EDIT');
      const card = copy.clients?.[Number(m[1])];
      if (!card || card.clientEntryId !== val) return false;
      delete card.clientEntryId;
    }
  } else {
    requireFact(
      edit.collection === 'therapyrequests' &&
        same(Object.keys(edit.fields), ['clientEntryId']),
      'INVALID_EDIT',
    );
    if (
      copy.accepted !== true ||
      copy.clientEntryId !== edit.fields.clientEntryId ||
      Number(copy.courseRevision) !== edit.revision + 1 ||
      copy.courseRevision?._bsontype !==
        (edit.revisionType === 'absent' ? 'Int32' : edit.revisionType)
    )
      return false;
    delete copy.clientEntryId;
    if (edit.revisionType === 'absent') delete copy.courseRevision;
    else copy.courseRevision = revisionValue(edit.revisionType, edit.revision);
  }
  return digest(key, bytes(copy)) === expected;
}
async function fullRow(db: mongo.Db, edit: Edit) {
  const raw = await db
    .collection(edit.collection)
    .findOne({ _id: new mongo.ObjectId(edit.id) }, { raw: true });
  requireFact(Buffer.isBuffer(raw), 'MISSING_DOCUMENT');
  const doc = mongo.BSON.deserialize(raw, codec);
  requireFact(
    Buffer.from(bytes(doc)).equals(raw),
    'UNSUPPORTED_BSON_ROUNDTRIP',
  );
  return { doc, raw };
}
export async function preservation(
  db: mongo.Db,
  key: string,
  m: Manifest,
  complete: boolean,
) {
  const data = await snapshot(db, key);
  validateTarget(data, db, m.target);
  requireFact(m.version === toolVersion, 'TOOL_VERSION');
  requireFact(same(data.catalog, m.catalog), 'CATALOG_DRIFT');
  const edits = new Map(m.changes.map((e) => [e.collection + '/' + e.key, e]));
  const before = new Set<string>();
  for (const [name, rows] of Object.entries(m.baseline)) {
    const live = data.hashes[name];
    requireFact(
      live && same(Object.keys(rows).sort(), Object.keys(live).sort()),
      'DOCUMENT_SET_DRIFT',
    );
    for (const [id, hash] of Object.entries(rows)) {
      const ref = name + '/' + id,
        edit = edits.get(ref);
      if (live[id] === hash) {
        if (edit) before.add(ref);
      } else {
        requireFact(edit, 'PROTECTED_DOCUMENT_CHANGED');
        const { doc } = await fullRow(db, edit);
        requireFact(isPost(doc, edit, key, hash), 'PROTECTED_FIELD_CHANGED');
      }
    }
  }
  if (complete) {
    requireFact(before.size === 0, 'MIGRATION_INCOMPLETE');
    const { cases } = classify(data, key);
    requireFact(
      !Object.keys(cases.blocking).length &&
        same(cases.historical, m.historical) &&
        same(cases.runtimeHistorical, m.runtimeHistorical),
      'CASE_DRIFT',
    );
  }
  return { before, data };
}
export async function apply(db: mongo.Db, key: string, m: Manifest) {
  const { before } = await preservation(db, key, m, false);
  const counters = { entryIds: 0, reverseLinks: 0 };
  let checkedProfiles = false;
  for (const edit of m.changes) {
    if (edit.collection === 'therapyrequests' && !checkedProfiles) {
      const { before: remaining } = await preservation(db, key, m, false);
      requireFact(
        ![...remaining].some((ref) => ref.startsWith('psychologists/')),
        'FORWARD_NOT_DURABLE',
      );
      checkedProfiles = true;
    }
    if (!before.has(edit.collection + '/' + edit.key)) continue;
    const hash = m.baseline[edit.collection][edit.key];
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      const { doc, raw } = await fullRow(db, edit);
      if (isPost(doc, edit, key, hash)) {
        done = true;
        break;
      }
      requireFact(digest(key, raw) === hash, 'FROZEN_DOCUMENT_DRIFT');
      const filter: mongo.Document = {
        _id: doc._id,
        $expr: { $eq: ['$$ROOT', { $literal: doc }] },
      };
      for (const path of Object.keys(edit.fields))
        filter[path] = { $exists: false };
      const update: mongo.Document = { $set: edit.fields };
      if (edit.collection === 'therapyrequests') {
        filter.accepted = true;
        filter.psychologist = doc.psychologist;
        filter.acceptancePending = { $ne: true };
        update.$inc = { courseRevision: new mongo.Int32(1) };
      }
      try {
        const r = await db
          .collection(edit.collection)
          .updateOne(filter, update, {
            collation: { locale: 'simple' },
            writeConcern: { w: 'majority', j: true },
          });
        if (r.modifiedCount) {
          if (edit.collection === 'psychologists')
            counters.entryIds += Object.keys(edit.fields).length;
          else counters.reverseLinks++;
          done = true;
        }
      } catch {
        // Unknown acknowledgement: never choose another ID or blindly replay.
        const now = await fullRow(db, edit);
        if (isPost(now.doc, edit, key, hash)) {
          done = true;
          if (edit.collection === 'psychologists')
            counters.entryIds += Object.keys(edit.fields).length;
          else counters.reverseLinks++;
          break;
        }
        requireFact(digest(key, now.raw) === hash, 'FROZEN_DOCUMENT_DRIFT');
        throw new Error('WRITE_RESULT_UNCERTAIN');
      }
    }
    requireFact(done, 'CAS_EXHAUSTED');
  }
  await preservation(db, key, m, true);
  return counters;
}
type DatabaseIdentity = Pick<
  Binding,
  'deployment' | 'database' | 'profileUuid'
> &
  Partial<Pick<Binding, 'release' | 'backup'>>;
export type Receipt = {
  formatVersion: number;
  schemaVersion: number;
  origin: 'offline-cutover' | 'fresh-install';
  toolVersion: string;
  target: DatabaseIdentity;
  catalog: Record<string, string>;
  historical: string[];
  verifiedContent?: string;
};

// The four approved index definitions are verified separately after DDL.
// Preserve all other indexes as well as the namespaces and typed documents.
export function verifiedContent(data: Snapshot, key: string) {
  const rows = Object.keys(data.catalog)
    .sort()
    .map((name) => [
      name,
      data.catalog[name].split(':').slice(0, 2),
      digest(
        key,
        bytes({
          indexes: data.indexes[name].filter(
            (i) => !isCourseIndex(name, i.name),
          ),
        }),
      ),
      Object.entries(data.hashes[name]).sort(([a], [b]) => a.localeCompare(b)),
    ]);
  return digest(key, JSON.stringify(rows));
}
export function receipt(m: Manifest): Receipt {
  return {
    formatVersion: receiptFormat,
    schemaVersion,
    origin: 'offline-cutover',
    toolVersion: m.version,
    target: m.target,
    catalog: Object.fromEntries(
      domain.map((n) => [n, m.catalog[n].split(':').slice(0, 2).join(':')]),
    ),
    historical: m.runtimeHistorical,
  };
}
export function validateReceipt(r: Receipt) {
  requireFact(
    r.formatVersion === receiptFormat &&
      r.schemaVersion === schemaVersion &&
      (r.origin === 'offline-cutover' || r.origin === 'fresh-install') &&
      Array.isArray(r.historical) &&
      (r.origin !== 'fresh-install' || !r.historical.length),
    'READINESS_VERSION',
  );
}
export async function ready(db: mongo.Db, key: string, r: Receipt) {
  validateReceipt(r);
  const s = await snapshot(db, key, true);
  requireFact(
    r.target.database === db.databaseName &&
      r.target.profileUuid === s.catalog.psychologists.split(':')[0],
    'TARGET_MISMATCH',
  );
  requireFact(
    domain.every((n) => s.catalog[n] === r.catalog[n]),
    'TARGET_MISMATCH',
  );
  return runtimeInvariants(s, key, r.historical);
}
export function runtimeInvariants(
  s: Snapshot,
  key: string,
  historical: string[],
  exactHistorical = false,
) {
  const { cases } = classify(s, key, { runtime: true });
  const blockers = Object.keys(cases.blocking);
  const allowed = new Set(historical);
  if (cases.runtimeHistorical.some((k) => !allowed.has(k)))
    blockers.push('UNATTESTED_HISTORICAL_CASE');
  requireFact(!blockers.length, 'READINESS_FAILED:' + blockers.join(','));
  if (exactHistorical)
    requireFact(
      same(cases.runtimeHistorical, historical),
      'REBIND_HISTORICAL_DRIFT',
    );
  const result = { ready: true, historical: cases.historical.length };
  return Object.keys(cases.diagnostics).length
    ? { ...result, diagnostics: cases.diagnostics }
    : result;
}
