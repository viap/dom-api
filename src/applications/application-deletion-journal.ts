import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mongo } from 'mongoose';
import { commandDigest } from './application-editor';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import type { ApplicationLifecycleOperation } from '@/applications/application-inbox-policy';

export const retention = 90 * 86400000;
const maxBytes = 8 * 1024 * 1024;
const collection = 'application_deletion_journal';
const durable = { writeConcern: { w: 'majority' as const, j: true } };
export type Deletion = {
  applicationId: string;
  actorId: string;
  reason: NonNullable<ApplicationLifecycleOperation['reason']>;
  key: string;
  phase: 'pending' | 'ready' | 'confirmed';
  startedAt: number;
  readyAt?: number;
  deletedAt?: number | null;
  confirmedAt?: number;
  expiresAt?: number;
};
export type JournalSnapshot = {
  source: string;
  revision: number;
  since: number;
  writtenAt: number;
  previous: string | null;
  entries: Deletion[];
  gap?: true;
  resolution?: string;
};
type Stored = {
  _id: string;
  binding: string;
  namespace: string;
  head: string;
  published: boolean;
  snapshot: JournalSnapshot;
};
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const position = (s: JournalSnapshot) =>
  s.revision + '-' + sha(JSON.stringify(s)) + '.json';
const namePattern = /^(?:0|[1-9]\d*)-[a-f0-9]{64}\.json$/;

// Never propagate provider output, raw IDs or database errors to the caller.
export class JournalUnavailable extends Error {
  constructor() {
    super('application_journal_unavailable');
  }
}
export function requireJournal(ok: unknown): asserts ok {
  if (!ok) throw new JournalUnavailable();
}
function exactKeys(row: object, keys: string) {
  const allowed = new Set(keys.split(' '));
  requireJournal(Object.keys(row).every((k) => allowed.has(k)));
}
const time = (t: number) => Number.isSafeInteger(t) && t > 0;
export function validateSnapshot(
  s: JournalSnapshot,
  head: string,
  now: number,
) {
  requireJournal(
    s &&
      position(s) === head &&
      namePattern.test(head) &&
      Number.isSafeInteger(s.revision) &&
      s.revision >= 0 &&
      typeof s.source === 'string' &&
      /^[a-f0-9]{64}$/.test(s.source) &&
      time(s.since) &&
      time(s.writtenAt) &&
      s.since <= s.writtenAt &&
      s.writtenAt <= now &&
      Array.isArray(s.entries) &&
      (s.revision === 0
        ? s.previous === null && !s.entries.length
        : typeof s.previous === 'string' &&
          namePattern.test(s.previous) &&
          s.previous.startsWith(s.revision - 1 + '-')),
  );
  exactKeys(
    s,
    'source revision since writtenAt previous entries gap resolution',
  );
  requireJournal(s.gap === undefined || s.gap === true);
  requireJournal(
    s.resolution === undefined ||
      (typeof s.resolution === 'string' && /^[a-f0-9]{64}$/.test(s.resolution)),
  );
  const ids = new Set<string>();
  for (const e of s.entries) {
    requireJournal(
      e &&
        typeof e.applicationId === 'string' &&
        typeof e.actorId === 'string' &&
        validateObjectId(e.applicationId) === e.applicationId &&
        e.applicationId.toLowerCase() === e.applicationId &&
        validateObjectId(e.actorId) === e.actorId &&
        e.actorId.toLowerCase() === e.actorId &&
        typeof e.key === 'string' &&
        /^[a-f0-9]{64}$/.test(e.key) &&
        ['mistake', 'test', 'spam', 'duplicate'].includes(e.reason) &&
        !ids.has(e.applicationId) &&
        time(e.startedAt) &&
        e.startedAt <= s.writtenAt,
    );
    ids.add(e.applicationId);
    let keys = 'applicationId actorId key reason phase startedAt';
    if (e.phase !== 'pending') {
      requireJournal(
        time(e.readyAt) && e.readyAt >= e.startedAt && e.readyAt <= s.writtenAt,
      );
      keys += ' readyAt';
      if (e.phase !== 'ready') {
        requireJournal(
          e.phase === 'confirmed' &&
            time(e.confirmedAt) &&
            e.confirmedAt >= e.readyAt &&
            e.confirmedAt <= s.writtenAt &&
            (e.deletedAt === null || e.deletedAt === e.confirmedAt) &&
            e.expiresAt === (e.deletedAt ?? e.readyAt) + retention,
        );
        keys += ' confirmedAt deletedAt expiresAt';
      }
    }
    exactKeys(e, keys);
  }
  requireJournal(Buffer.byteLength(JSON.stringify(s)) <= maxBytes);
}

export interface JournalArchive {
  init(): Promise<void>;
  list(): Promise<string[]>;
  put(name: string, content: string): Promise<void>;
  read(name: string): Promise<string>;
  remove(name: string): Promise<void>;
}

// A dedicated prefix on the existing crypt remote. No shell, credentials,
// application content or operator-provided path in command arguments.
export class EncryptedArchive implements JournalArchive {
  private readonly root: string;
  constructor(database: string) {
    this.root =
      'gdrive-crypt:applications-deletion-journal/' + sha(database) + '/';
  }
  private command(args: string[], input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        'rclone',
        [
          ...args,
          '--retries',
          '1',
          '--low-level-retries',
          '1',
          '--log-level',
          'ERROR',
        ],
        {
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 15000,
          killSignal: 'SIGKILL',
        },
      );
      const chunks: Buffer[] = [];
      let bytes = 0;
      const fail = () => reject(new JournalUnavailable());
      child.once('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('data', (part: Buffer) => {
        bytes += part.length;
        if (bytes > maxBytes) child.kill('SIGKILL');
        else chunks.push(part);
      });
      child.once('close', (code) =>
        code === 0 && bytes <= maxBytes
          ? resolve(Buffer.concat(chunks).toString('utf8'))
          : fail(),
      );
      child.stdin.end(input);
    });
  }
  private path(name: string) {
    requireJournal(namePattern.test(name));
    return this.root + name;
  }
  async init() {
    await this.command(['mkdir', this.root]);
  }
  async list() {
    const names = (
      await this.command(['lsf', this.root, '--files-only', '--max-depth', '1'])
    )
      .split(/\r?\n/)
      .filter(Boolean);
    requireJournal(
      names.every((n) => namePattern.test(n)) &&
        new Set(names).size === names.length,
    );
    return names;
  }
  async put(name: string, data: string) {
    await this.command(['rcat', this.path(name), '--immutable'], data);
  }
  read(name: string) {
    return this.command(['cat', this.path(name)]);
  }
  async remove(name: string) {
    await this.command([
      'deletefile',
      this.path(name),
      '--drive-use-trash=false',
    ]);
  }
}

export async function sourceIdentity(db: mongo.Db) {
  const hello = await db.admin().command({ hello: 1 });
  const [catalog] = await db
    .listCollections({ name: 'applications' }, { nameOnly: false })
    .toArray();
  requireJournal(
    !hello.setName && hello.msg !== 'isdbgrid' && catalog?.info?.uuid,
  );
  return sha(db.databaseName + ':' + catalog.info.uuid.toString('hex'));
}

// Keep the digest of the exact pinned bytes. An expired late confirmation
// can only be omitted for backups made AFTER the entire uncertainty interval.
export function liveWindow(snapshot: JournalSnapshot, now: number) {
  let since = snapshot.since;
  const entries = snapshot.entries.filter((entry) => {
    if (entry.phase !== 'confirmed') {
      requireJournal(entry.startedAt + retention > now);
      return true;
    }
    if (entry.expiresAt > now) return true;
    since = Math.max(since, entry.confirmedAt + 1);
    return false;
  });
  return { entries, since };
}

// Private operator evidence. Check the full object before deriving its
// live window; never hash a filtered list as though it were the original.
async function authenticatedCopy(
  archive: JournalArchive,
  head: string,
  now = Date.now(),
) {
  const names = await archive.list();
  requireJournal(names.length === 1 && names[0] === head);
  const snapshot: JournalSnapshot = JSON.parse(await archive.read(head));
  validateSnapshot(snapshot, head, now);
  return snapshot;
}

export async function readPinned(
  archive: JournalArchive,
  head: string,
  now = Date.now(),
) {
  const snapshot = await authenticatedCopy(archive, head, now);
  requireJournal(!snapshot.gap);
  liveWindow(snapshot, now);
  return snapshot;
}

// Single fork per service. The queue serializes the timer and all HTTP calls.
// A durable CAS also protects a second process from publishing a losing draft.
export class DeletionJournal {
  private tail: Promise<void> = Promise.resolve();
  constructor(
    private readonly db: mongo.Db,
    private readonly override?: JournalArchive,
    private readonly clock: () => number = Date.now,
  ) {}
  private namespace = this.db.databaseName;
  private get archive() {
    return this.override ?? new EncryptedArchive(this.namespace);
  }
  private get id() {
    return this.db.databaseName;
  }
  private get rows() {
    return this.db.client.db('local').collection<Stored>(collection);
  }
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn).catch(() => {
      throw new JournalUnavailable();
    });
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private async local() {
    const row = await this.rows.findOne({ _id: this.id });
    requireJournal(
      row &&
        row.binding === (await sourceIdentity(this.db)) &&
        typeof row.namespace === 'string' &&
        !!row.namespace,
    );
    this.namespace = row.namespace;
    validateSnapshot(row.snapshot, row.head, this.clock());
    return row;
  }
  private async publish(row: Stored) {
    const { head, snapshot: s } = row;
    const names = await this.archive.list();
    if (row.published) {
      requireJournal(
        names.length === 1 &&
          names[0] === head &&
          (await this.archive.read(head)) === JSON.stringify(s),
      );
      return s;
    }
    requireJournal(names.every((n) => n === head || n === s.previous));
    if (!names.includes(head)) {
      requireJournal(
        !row.published &&
          (s.previous ? names.includes(s.previous) : names.length === 0),
      );
      await this.archive.put(head, JSON.stringify(s));
    }
    requireJournal((await this.archive.read(head)) === JSON.stringify(s));
    if (s.previous && names.includes(s.previous))
      await this.archive.remove(s.previous);
    const remaining = await this.archive.list();
    requireJournal(remaining.length === 1 && remaining[0] === head);
    const committed = await this.rows.updateOne(
      { _id: this.id, head, published: false },
      { $set: { published: true } },
      durable,
    );
    requireJournal(committed.matchedCount === 1);
    return s;
  }
  private async replace(
    row: Stored,
    entries: Deletion[],
    since = row.snapshot.since,
    gap = !!row.snapshot.gap,
    resolution = row.snapshot.resolution,
  ) {
    const s: JournalSnapshot = {
      source: row.snapshot.source,
      revision: row.snapshot.revision + 1,
      since,
      writtenAt: this.clock(),
      previous: row.head,
      entries,
      ...(gap ? { gap: true as const } : {}),
      ...(resolution ? { resolution } : {}),
    };
    const draft = {
      _id: this.id,
      namespace: row.namespace,
      binding: row.binding,
      head: position(s),
      snapshot: s,
      published: false,
    };
    validateSnapshot(s, draft.head, this.clock());
    const cas = await this.rows.replaceOne(
      { _id: this.id, head: row.head, published: true },
      draft,
      durable,
    );
    requireJournal(cas.matchedCount === 1);
    // The previous head was verified in this same serialized operation.
    // A parallel preview must not sit behind the provider's upload queue.
    if (!row.snapshot.gap && !s.gap)
      this.publishing = { head: draft.head, started: Date.now() };
    try {
      return await this.publish(draft);
    } finally {
      this.publishing = undefined;
    }
  }
  // Operator only. Neither API startup nor a missing collection enrolls a source.
  initialize(expectedSource: string) {
    return this.serialize(async () => {
      requireJournal(expectedSource === (await sourceIdentity(this.db)));
      if (
        await this.rows.findOne({ _id: this.id }, { projection: { _id: 1 } })
      ) {
        const original = await this.local();
        requireJournal(
          original.snapshot.revision === 0 &&
            original.snapshot.source === expectedSource &&
            original.namespace === this.id &&
            !original.snapshot.gap,
        );
        return this.publish(original);
      }
      await this.archive.init();
      requireJournal((await this.archive.list()).length === 0);
      const now = this.clock();
      const snapshot = {
        source: expectedSource,
        revision: 0,
        since: now,
        writtenAt: now,
        previous: null,
        entries: [],
      };
      const row = {
        _id: this.id,
        binding: expectedSource,
        namespace: this.id,
        head: position(snapshot),
        published: false,
        snapshot,
      };
      await this.rows.insertOne(row, durable);
      return this.publish(row);
    });
  }
  // After an operator-approved restore only. Never overwrite an existing
  // journal or choose an earlier snapshot when the pinned object is missing.
  async recoverCopy(
    namespace: string,
    head: string,
    expectedBinding: string,
    expectedSource: string,
  ) {
    return this.serialize(async () => {
      requireJournal(expectedBinding === (await sourceIdentity(this.db)));
      // Reconstitute even a quarantined head verbatim. Only readPinned
      // and checkpoint grant coverage; recovery cannot make a gap valid.
      const snapshot = await authenticatedCopy(
        this.override ?? new EncryptedArchive(namespace),
        head,
        this.clock(),
      );
      requireJournal(snapshot.source === expectedSource);
      if (
        await this.rows.findOne({ _id: this.id }, { projection: { _id: 1 } })
      ) {
        const existing = await this.local();
        requireJournal(
          existing.published &&
            existing.namespace === namespace &&
            existing.head === head &&
            existing.binding === expectedBinding,
        );
        return;
      }
      await this.rows.insertOne(
        {
          _id: this.id,
          namespace,
          binding: expectedBinding,
          snapshot,
          head,
          published: true,
        },
        durable,
      );
    });
  }
  async origin() {
    return this.serialize(async () => (await this.local()).namespace);
  }
  // A gap is permanent for earlier dumps. Only an offline operator may
  // anchor a *new* coverage interval after reconciling the incident.
  gapPosition() {
    return this.serialize(async () => {
      const row = await this.local();
      requireJournal(row.published && row.snapshot.gap);
      await this.publish(row);
      return {
        head: row.head,
        binding: row.binding,
        source: row.snapshot.source,
      };
    });
  }
  startCoverage(head: string, binding: string, resolution: string) {
    return this.serialize(async () => {
      const row = await this.local();
      requireJournal(
        row.published &&
          row.head === head &&
          row.binding === binding &&
          row.snapshot.gap &&
          row.snapshot.entries.every(
            (e) =>
              e.phase === 'confirmed' || e.startedAt + retention > this.clock(),
          ) &&
          /^[a-f0-9]{64}$/.test(resolution),
      );
      await this.publish(row);
      const now = this.clock();
      // Old reservations remain quarantined by the service's age fence,
      // regardless of their uncertain marker. Keep younger pending/ready
      // evidence: only the original owner can advance those after the freeze.
      return this.replace(
        row,
        liveWindow(row.snapshot, now).entries,
        now,
        false,
        resolution,
      );
    });
  }
  // Authenticate the actual head before filtering any expired entries.
  private async current() {
    const row = await this.local();
    requireJournal(row.published && !row.snapshot.gap);
    const snapshot = await this.publish(row);
    requireJournal(
      snapshot.entries.every(
        (e) =>
          e.phase === 'confirmed' || e.startedAt + retention > this.clock(),
      ),
    );
    return snapshot;
  }
  read() {
    return this.serialize(async () => {
      const raw = await this.current();
      return { ...raw, ...liveWindow(raw, this.clock()) };
    });
  }
  checkpoint() {
    return this.serialize(async () => {
      const raw = await this.current();
      const { entries, since } = liveWindow(raw, this.clock());
      return {
        head: position(raw),
        source: raw.source,
        revision: raw.revision,
        writtenAt: raw.writtenAt,
        since,
        unfinished: entries.filter((e) => e.phase !== 'confirmed').length,
      };
    });
  }
  private publishing?: { head: string; started: number };
  private probe?: Promise<boolean>;
  // Read independently of the write queue. A slow transition or maintenance
  // must not consume a different request's entire preflight deadline.
  private async probeAvailable() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.local();
      requireJournal(!row.snapshot.gap);
      liveWindow(row.snapshot, this.clock());
      if (!row.published)
        return (
          this.publishing?.head === row.head &&
          Date.now() - this.publishing.started < 30000
        );
      try {
        await this.publish(row); // published rows are read-only
      } catch (error) {
        if ((await this.local()).head !== row.head) continue;
        throw error;
      }
      if ((await this.local()).head === row.head) return true;
    }
    return false;
  }
  async available() {
    this.probe ??= this.probeAvailable()
      .catch(() => false)
      .finally(() => {
        this.probe = undefined;
      });
    let timer: NodeJS.Timeout;
    try {
      return await Promise.race([
        this.probe,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 3500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async ensure(
    input: Pick<Deletion, 'applicationId' | 'actorId' | 'reason' | 'key'>,
    phase: Deletion['phase'],
  ) {
    const e = (await this.serialize(() => this.current())).entries.find(
      (row) => row.applicationId === input.applicationId,
    );
    requireJournal(
      e?.phase === phase &&
        e.key === input.key &&
        e.actorId === input.actorId &&
        e.reason === input.reason,
    );
  }
  transition(
    input: Pick<Deletion, 'applicationId' | 'actorId' | 'reason' | 'key'>,
    phase: Deletion['phase'],
    late = false,
  ) {
    return this.serialize(async () => {
      const row = await this.local();
      const data = await this.publish(row);
      const now = this.clock();
      requireJournal(
        !data.gap &&
          data.entries.every(
            (e) => e.phase === 'confirmed' || e.startedAt + retention > now,
          ),
      );
      const { entries, since } = liveWindow(data, now);
      const index = entries.findIndex(
        (e) => e.applicationId === input.applicationId,
      );
      const old = entries[index];
      if (old) {
        requireJournal(
          old.actorId === input.actorId &&
            old.key === input.key &&
            old.reason === input.reason,
        );
        if (old.phase === phase) return old;
      }
      const { applicationId, actorId, key, reason } = input;
      let entry: Deletion;
      if (phase === 'pending') {
        requireJournal(!old);
        entry = { applicationId, actorId, key, reason, startedAt: now, phase };
        entries.push(entry);
      } else {
        requireJournal(
          old &&
            (phase === 'ready'
              ? old.phase === 'pending'
              : old.phase === 'ready'),
        );
        entry =
          phase === 'ready'
            ? { ...old, phase, readyAt: now }
            : {
                ...old,
                phase,
                deletedAt: late ? null : now,
                confirmedAt: now,
                expiresAt: (late ? old.readyAt : now) + retention,
              };
        entries[index] = entry;
      }
      await this.replace(row, entries, since);
      return entry;
    });
  }
  // Offline only, with senders and writers stopped and an independently
  // approved finding that this exact parent survived. Never infer a deletion.
  cancelPurge(head: string, binding: string, key: string, approval: string) {
    return this.serialize(async () => {
      const row = await this.local();
      requireJournal(
        row.published &&
          !row.snapshot.gap &&
          row.head === head &&
          row.binding === binding &&
          /^[a-f0-9]{64}$/.test(key) &&
          /^[a-f0-9]{64}$/.test(approval),
      );
      await this.publish(row);
      const { entries } = liveWindow(row.snapshot, this.clock());
      const parents = this.db.collection<{
        lifecycleOperation?: ApplicationLifecycleOperation;
        lifecycleGeneration: number;
        initialNotification?: { state: string };
        purgePristine?: boolean;
        lifecycleReceipts?: Record<string, unknown>[];
      }>('applications');
      const matches = await parents
        .find(
          {
            $or: [
              { 'lifecycleOperation.key': key },
              {
                lifecycleReceipts: {
                  $elemMatch: {
                    key,
                    approval,
                    state: 'rejected',
                    action: 'purge',
                  },
                },
              },
            ],
          },
          {
            projection: {
              lifecycleOperation: 1,
              lifecycleGeneration: 1,
              initialNotification: 1,
              lifecycleReceipts: 1,
            },
          },
        )
        .limit(2)
        .toArray();
      requireJournal(matches.length === 1);
      const [parent] = matches;
      const op = parent.lifecycleOperation;
      const rejected = parent.lifecycleReceipts?.find(
        (r) =>
          r.key === key &&
          r.action === 'purge' &&
          r.state === 'rejected' &&
          r.approval === approval,
      );
      const intent = op ?? rejected;
      const id = String(parent._id);
      requireJournal(
        intent &&
          intent.action === 'purge' &&
          intent.key === key &&
          key === commandDigest([intent.actorId, id, intent.operationId]),
      );
      const entry = entries.find(
        (e) => e.applicationId === id || e.key === key,
      );
      requireJournal(
        !entry ||
          (entry.applicationId === id &&
            entry.key === key &&
            entry.actorId === intent.actorId &&
            entry.phase !== 'confirmed' &&
            entry.reason === intent.reason),
      );
      if (op) {
        requireJournal(
          !rejected && op.generation === parent.lifecycleGeneration,
        );
        // A lost acknowledgement can leave the phase at issues_closed
        // even after deleteMany. Never recreate the copy or reopen delivery.
        const copyRemoved =
          parent.initialNotification?.state === 'created' &&
          ['issues_closed', 'copies_removed', 'absence_verified'].includes(
            op.phase,
          ) &&
          !(await this.db.collection('notifications').findOne(
            {
              'applicationEvent.kind': 'creation',
              'applicationEvent.applicationId': { $in: [parent._id, id] },
            },
            { projection: { _id: 1 } },
          ));
        // Record the rejection before retiring the unfinished intention. A
        // restart between writes reuses this receipt, never a missing parent.
        const result = await parents.updateOne(
          {
            _id: parent._id,
            lifecycleOperation: op,
            initialNotification: parent.initialNotification ?? null,
            lifecycleGeneration: op.generation,
            'lifecycleReceipts.key': { $ne: key },
          },
          {
            $push: {
              lifecycleReceipts: {
                key,
                action: 'purge',
                actorId: op.actorId,
                operationId: op.operationId,
                fingerprint: op.fingerprint,
                reason: op.reason,
                state: 'rejected',
                code: 'application_removal_forbidden',
                approval,
              },
            },
            $set: {
              purgePristine: false,
              ...(copyRemoved
                ? { 'initialNotification.state': 'cancelled' }
                : {}),
            },
            $unset: { lifecycleOperation: '' },
          },
          durable,
        );
        requireJournal(result.matchedCount === 1);
      }
      if (entry)
        await this.replace(
          row,
          entries.filter((e) => e !== entry),
          this.clock(),
          false,
          approval,
        );
    });
  }
  // Periodic expiry also runs when there are no purge requests. A missing
  // enrollment never triggers a remote request, a write, or an implicit reset.
  maintenance() {
    return this.serialize(async () => {
      if (
        !(await this.rows.findOne({ _id: this.id }, { projection: { _id: 1 } }))
      )
        return [];
      const row = await this.local();
      const now = this.clock();
      const entries = row.snapshot.entries;
      const keep = entries.filter(
        (e) => (e.expiresAt ?? e.startedAt + retention) > now,
      );
      const gap =
        row.snapshot.gap ||
        entries.some((e) => !e.expiresAt && e.startedAt + retention <= now) ||
        undefined;
      if (
        !row.published ||
        keep.length !== entries.length ||
        entries.some((e) => e.phase !== 'confirmed')
      ) {
        await this.publish(row);
        if (keep.length !== entries.length)
          await this.replace(
            row,
            keep,
            entries.reduce(
              (start, e) =>
                e.expiresAt && e.expiresAt <= now
                  ? Math.max(start, e.confirmedAt + 1)
                  : start,
              row.snapshot.since,
            ),
            gap,
          );
      }
      requireJournal(!gap);
      return keep.filter((e) => e.phase !== 'confirmed');
    });
  }
}
