import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mongo, Types } from 'mongoose';
import { applicationLinks } from '@/notifications/notifications.service';
import { NotificationStatuses } from '@/notifications/enums/notification-statuses.enum';
import {
  codec,
  requireTtlFence,
} from '@/psychologists/course-migration-snapshot';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { purgeBlockers } from '@/applications/application-lifecycle-policy';
import { inspectApplicationDeliveries } from '@/applications/application-delivery-lifecycle';
import {
  receiptReverseLookupCursor,
  therapyReverseLookupCursor,
} from '@/applications/application-lifecycle.service';
import { restoreIntegrity } from '@/applications/application-restore-integrity';
import {
  JournalSnapshot,
  liveWindow,
  position,
  requireJournal,
  retention,
  sha,
  sourceIdentity,
  validateSnapshot,
} from '@/applications/application-deletion-journal';

const collections = [
  'applications',
  'notifications',
  'applicationeditoroperations',
  'application_messages',
  'applicationassignmentdeliveries',
  'events',
  'therapyrequests',
  'users',
  'telegramidentities',
];
const hashDoc = (doc: mongo.Document) =>
  createHash('sha256').update(mongo.BSON.serialize(doc)).digest('hex');
const check = (ok: unknown) => {
  if (!ok) throw new Error('RESTORE_QUARANTINED');
};
export async function archiveDigest(path: string) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const part of createReadStream(path)) {
    hash.update(part);
    bytes += part.length;
  }
  check(bytes > 0);
  return hash.digest('hex');
}
async function identify(db: mongo.Db) {
  const hello = await db.admin().command({ hello: 1 });
  const host = (await db.admin().command({ hostInfo: 1 })).system.hostname;
  check(
    hello.topologyVersion?.processId &&
      !hello.setName &&
      hello.msg !== 'isdbgrid' &&
      host,
  );
  const catalog = await db
    .listCollections({ name: { $in: collections } }, { nameOnly: false })
    .toArray();
  const uuids = catalog
    .map((c) => [c.name, c.info.uuid.toString('hex')])
    .sort();
  return {
    database: db.databaseName,
    host,
    process: String(hello.topologyVersion.processId),
    catalog: sha(JSON.stringify(uuids)),
  };
}
export async function targetIdentity(db: mongo.Db) {
  await requireTtlFence(db, 'TTL_FENCE_REQUIRED');
  const identity = await identify(db);
  check(
    /^(?:dom_course_dev_[a-f0-9]{24}|[a-zA-Z0-9_]+_restore_test|dom_restore_[a-f0-9]{24})$/.test(
      identity.database,
    ),
  );
  return sha(JSON.stringify(identity));
}
type Hashes = { parent: string; copy?: string; closed?: string };
type Proof = {
  version: 1;
  source: string;
  database: string;
  namespace: string;
  process: string;
  catalog: string;
  startedAt: number;
  finishedAt: number;
  archiveSha256: string;
  consistent: true;
  content: string;
  revision: number;
  head: string;
};
export type RestorePlan = {
  proofHash: string;
  target: string;
  head: string;
  unaffected: string;
  items: Record<string, Hashes>;
};
export const planDigest = (plan: RestorePlan) => sha(JSON.stringify(plan));

// Hash the complete application domain in deterministic order, retaining no
// contents in the attestation. Exclusions are derived from the confirmed list.
async function scan(db: mongo.Db, exclude = new Set<string>()) {
  const hash = createHash('sha256');
  const names = (
    await db
      .listCollections({ name: { $in: collections } }, { nameOnly: false })
      .toArray()
  )
    .map((c) => c.name)
    .sort();
  check(names.includes('applications'));
  for (const name of names) {
    hash.update(JSON.stringify(name));
    for await (const row of db
      .collection(name)
      .find({}, codec)
      .sort({ _id: 1 })
      .batchSize(100)) {
      if (exclude.has(name + ':' + String(row._id))) continue;
      hash.update(hashDoc(row));
    }
  }
  return hash.digest('hex');
}
async function intact(db: mongo.Db, removedCopies = new Set<string>()) {
  const issues = await restoreIntegrity(db, removedCopies);
  if (Object.keys(issues).length)
    throw new Error('INTEGRITY ' + JSON.stringify(issues));
}
export async function attest(
  db: mongo.Db,
  archive: string,
  startedAt: number,
  finishedAt: number,
  journal:
    | JournalSnapshot
    | {
        source: string;
        head: string;
        writtenAt: number;
        revision: number;
        since: number;
        unfinished: number;
      },
  namespace = db.databaseName,
): Promise<Proof> {
  await requireTtlFence(db, 'TTL_FENCE_REQUIRED');
  const origin = await identify(db);
  const source = journal.source;
  check(
    journal.writtenAt <= startedAt &&
      startedAt <= finishedAt &&
      finishedAt <= Date.now() &&
      journal.since <= startedAt &&
      ('entries' in journal
        ? !journal.gap && journal.entries.every((e) => e.phase === 'confirmed')
        : journal.unfinished === 0),
  );
  await intact(db);
  const content = await scan(db);
  const archiveSha256 = await archiveDigest(archive);
  check(
    content === (await scan(db)) &&
      JSON.stringify(origin) === JSON.stringify(await identify(db)),
  );
  return {
    version: 1,
    source,
    namespace,
    database: db.databaseName,
    process: origin.process,
    catalog: origin.catalog,
    startedAt,
    finishedAt,
    archiveSha256,
    consistent: true,
    content,
    revision: journal.revision,
    head: 'head' in journal ? journal.head : position(journal),
  };
}

export type RestoreInputs = {
  db: mongo.Db;
  proof: Proof;
  archive: string;
  target: string;
  head: string;
  readJournal: () => Promise<JournalSnapshot>;
};
async function evidence(x: RestoreInputs) {
  const { db, proof: p } = x;
  const journal = await x.readJournal();
  validateSnapshot(journal, x.head, Date.now());
  const now = Date.now();
  const target = await identify(db);
  const live = liveWindow(journal, now);
  check(
    x.target === (await targetIdentity(db)) &&
      target.process !== p.process &&
      target.catalog !== p.catalog &&
      p.source !== (await sourceIdentity(db)) &&
      p.version === 1 &&
      p.consistent === true &&
      !journal.gap &&
      journal.source === p.source &&
      p.startedAt >= Math.max(live.since, now - retention) &&
      p.finishedAt >= p.startedAt &&
      p.finishedAt <= now &&
      Number.isSafeInteger(p.revision) &&
      p.revision >= 0 &&
      p.revision <= journal.revision &&
      (p.revision !== journal.revision || p.head === x.head) &&
      live.entries.every(
        (e) =>
          e.phase === 'confirmed' &&
          e.expiresAt > now &&
          (e.deletedAt !== null ||
            e.readyAt >= journal.since ||
            e.confirmedAt <= p.startedAt),
      ) &&
      p.archiveSha256 === (await archiveDigest(x.archive)),
  );
  return live;
}

async function inspectCandidate(db: mongo.Db, id: string, prior?: Hashes) {
  requireJournal(!!validateObjectId(id));
  const oid = new Types.ObjectId(id);
  const parent = await db.collection('applications').findOne({ _id: oid });
  const facts = await inspectApplicationDeliveries(db, oid);
  check(
    !facts.history &&
      !facts.ambiguous &&
      !facts.unresolvedNotices &&
      !facts.reconciliations.length &&
      !facts.pendingReplies &&
      !(await receiptReverseLookupCursor(db, oid).hasNext()) &&
      !(await therapyReverseLookupCursor(db, oid).hasNext()),
  );
  if (!parent) {
    check(!facts.creationCopies && !facts.serviceIssues);
    return;
  }
  check(
    // The archive may predate delivery of the creation notification. Only
    // an already confirmed deletion can suppress this queued, unsent copy.
    purgeBlockers(parent as any).every(
      (reason) =>
        reason === 'creation_pending' &&
        parent.initialNotification?.state === 'pending' &&
        !facts.creationCopies &&
        facts.serviceIssues === 1,
    ) &&
      ![
        'registrationWrite',
        'writeAttempt',
        'lifecycleOperation',
        'activeSave',
        'reservation',
        'replyOperation',
        'deliveryOperation',
        'intakePending',
      ].some((k) => parent[k] != null),
  );
  const copy = await db.collection('notifications').findOne({
    'applicationEvent.applicationId': oid,
    'applicationEvent.kind': 'creation',
  });
  check(facts.creationCopies === (copy ? 1 : 0));
  const hashes: Hashes = { parent: hashDoc(parent) };
  if (copy) {
    check(
      copy.applicationEvent.version === 1 &&
        copy.applicationEvent.eventId === id &&
        parent.initialNotification.state === 'created' &&
        applicationLinks({
          title: copy.title,
          message: copy.message,
          messageEntities: copy.messageEntities,
          type: copy.type,
          applicationEvent: copy.applicationEvent,
        }).every((v) => v.equals(oid)),
    );
    hashes.copy = hashDoc(copy);
    hashes.closed = hashDoc({
      ...copy,
      dispatchClosed: true,
      status: NotificationStatuses.INACTIVE,
    });
  } else check(parent.initialNotification.state !== 'created' || !!prior?.copy);
  if (prior)
    check(
      prior.parent === hashes.parent &&
        (!copy || prior.copy === hashes.copy || prior.closed === hashes.copy),
    );
  return { parent, copy, hashes };
}

// An approved plan is immutable. Only the exact transition open -> closed ->
// removed -> parent removed may differ on resume. Everything else is hashed.
export async function checkRestore(x: RestoreInputs, approved?: RestorePlan) {
  const journal = await evidence(x);
  const proofHash = sha(JSON.stringify(x.proof));
  if (approved)
    check(
      approved.target === x.target &&
        approved.head === x.head &&
        approved.proofHash === proofHash,
    );
  else check((await scan(x.db)) === x.proof.content);
  const removedCopies = new Set<string>();
  const items: Record<string, Hashes> = {};
  const exclude = new Set<string>();
  for (const entry of journal.entries) {
    const id = entry.applicationId;
    const key = sha(id);
    const state = await inspectCandidate(x.db, id, approved?.items[key]);
    if (!state) continue;
    check(!approved || !!approved.items[key]);
    if (approved?.items[key]?.copy && !state.copy) removedCopies.add(id);
    items[key] = state.hashes;
    exclude.add('applications:' + id);
    if (state.copy) exclude.add('notifications:' + String(state.copy._id));
  }
  await intact(x.db, removedCopies);
  const unaffected = await scan(x.db, exclude);
  if (approved) check(approved.unaffected === unaffected);
  const plan = approved ?? {
    proofHash,
    target: x.target,
    head: x.head,
    unaffected,
    items,
  };
  check(
    position(await x.readJournal()) === x.head &&
      x.target === (await targetIdentity(x.db)),
  );
  return { plan, remaining: Object.keys(items).length };
}

const exactDocument = (row: mongo.Document) => ({
  _id: row._id,
  $expr: { $eq: ['$$ROOT', { $literal: row }] },
});
export async function applyRestore(
  x: RestoreInputs,
  plan: RestorePlan,
  confirmation: string,
) {
  check(confirmation === planDigest(plan));
  await checkRestore(x, plan);
  const { db } = x;
  const journal = await evidence(x);
  let removed = 0;
  for (const { applicationId: id } of journal.entries) {
    const prior = plan.items[sha(id)];
    if (!prior) continue;
    const current = await inspectCandidate(db, id, prior);
    if (!current) continue;
    check(
      x.target === (await targetIdentity(db)) &&
        position(await x.readJournal()) === x.head,
    );
    if (current.copy) {
      const notices = db.collection('notifications');
      const { copy } = current;
      const result = await notices.updateOne(exactDocument(copy), {
        $set: { dispatchClosed: true, status: NotificationStatuses.INACTIVE },
      });
      check(result.matchedCount === 1);
      const closed = await notices.findOne({ _id: copy._id });
      check(closed && hashDoc(closed) === prior.closed);
      check(
        (await notices.deleteOne(exactDocument(closed))).deletedCount === 1,
      );
    }
    const after = await inspectCandidate(db, id, prior);
    check(after && !after.copy);
    check(
      (
        await db
          .collection('applications')
          .deleteOne(exactDocument(after.parent))
      ).deletedCount === 1,
    );
    removed++;
  }
  await verifyRestore(x, plan, confirmation);
  return removed;
}
export async function verifyRestore(
  x: RestoreInputs,
  plan: RestorePlan,
  confirmation: string,
) {
  check(confirmation === planDigest(plan));
  const result = await checkRestore(x, plan);
  check(result.remaining === 0);
  await evidence(x);
  return { remaining: 0, issues: 0 };
}
