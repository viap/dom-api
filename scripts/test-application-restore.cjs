/* Run manually after compilation: node scripts/test-application-restore.cjs
 * Requires two owner-created, disposable Mongo containers. Never creates or
 * deletes containers/databases. A second run deliberately refuses used labs.
 */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mongo } = require('mongoose');
require('tsconfig-paths').register({
  baseUrl: path.resolve(__dirname, '../dist'),
  paths: { '@/*': ['*'] },
});
const {
  attest,
  targetIdentity,
  checkRestore,
  applyRestore,
  verifyRestore,
  planDigest,
} = require('../dist/applications/application-restore.js');
const {
  DeletionJournal,
  readPinned,
  sourceIdentity,
  position,
  sha,
  retention,
} = require('../dist/applications/application-deletion-journal.js');
const {
  restoreIntegrity,
} = require('../dist/applications/application-restore-integrity.js');

const database = 'dom_journal_restore_test';
const journalCollection = 'application_deletion_journal';
const labs = [
  { name: 'dom-journal-source', port: '27942' },
  { name: 'dom-journal-target', port: '27943' },
];
const id = (n) => new mongo.ObjectId(n.toString(16).padStart(24, '0'));
const totals = { passed: 0, rejected: 0, corruptions: 0 };
const clients = [];
let temporary;

// No shell, inherited Mongo URLs, credentials, application bootstrap or rclone.
function docker(args, options = {}) {
  return execFileSync('docker', args, {
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
}
function inspect(lab) {
  const [info] = JSON.parse(docker(['inspect', lab.name]));
  assert.equal(info.Name, `/${lab.name}`);
  assert.equal(info.State.Running, true);
  assert.equal(info.Config.Image, 'mongo:8.0.40');
  assert.equal(info.HostConfig.Privileged, false);
  assert.ok(
    !['host', 'container'].some((mode) =>
      info.HostConfig.NetworkMode.startsWith(mode),
    ),
  );
  assert.deepEqual(info.HostConfig.PortBindings, {
    '27017/tcp': [{ HostIp: '127.0.0.1', HostPort: lab.port }],
  });
  assert.deepEqual(info.NetworkSettings.Ports['27017/tcp'], [
    { HostIp: '127.0.0.1', HostPort: lab.port },
  ]);
  const mounts = info.Mounts.filter(
    (mount) => mount.Destination === '/data/db',
  );
  assert.equal(mounts.length, 1);
  assert.equal(mounts[0].Type, 'tmpfs');
  assert.ok(
    info.Mounts.every(
      (mount) =>
        mount.Type === 'tmpfs' ||
        (mount.Type === 'volume' && mount.Destination === '/data/configdb'),
    ),
  );
  return info.Id;
}

class MemoryArchive {
  files = new Map();
  async init() {}
  async list() {
    return [...this.files.keys()];
  }
  async put(name, content) {
    assert.ok(!this.files.has(name) || this.files.get(name) === content);
    this.files.set(name, content);
  }
  async read(name) {
    assert.ok(this.files.has(name));
    return this.files.get(name);
  }
  async remove(name) {
    this.files.delete(name);
  }
}
async function rejected(fn) {
  await assert.rejects(fn);
  totals.rejected++;
}
async function clean(db) {
  assert.deepEqual(await restoreIntegrity(db), {});
  totals.passed++;
}
async function state(db) {
  const result = [];
  for (const { name } of (await db.listCollections().toArray()).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rows = await db
      .collection(name)
      .find({}, { raw: true })
      .sort({ _id: 1 })
      .toArray();
    result.push([name, rows.map((row) => row.toString('hex'))]);
  }
  return JSON.stringify(result);
}
async function connect(lab) {
  const client = new mongo.MongoClient(
    `mongodb://127.0.0.1:${lab.port}/?directConnection=true`,
    {
      serverSelectionTimeoutMS: 4000,
    },
  );
  clients.push(client);
  await client.connect();
  const admin = client.db('admin');
  assert.equal((await admin.command({ buildInfo: 1 })).version, '8.0.40');
  assert.equal(
    (await admin.command({ getParameter: 1, ttlMonitorEnabled: 1 }))
      .ttlMonitorEnabled,
    false,
  );
  const hello = await admin.command({ hello: 1 });
  assert.ok(!hello.setName && hello.msg !== 'isdbgrid');
  const names = (await admin.admin().listDatabases()).databases.map(
    (row) => row.name,
  );
  assert.ok(names.every((name) => ['admin', 'config', 'local'].includes(name)));
  assert.ok(!names.includes(database));
  assert.equal(
    await client.db('local').collection(journalCollection).countDocuments(),
    0,
  );
  return client.db(database);
}
async function seed(db) {
  // Empty domain collections must exist in both catalogs before attestation.
  // Materialize them using only synthetic record writes, not admin commands.
  for (const name of [
    'applicationeditoroperations',
    'application_messages',
    'applicationassignmentdeliveries',
    'events',
    'therapyrequests',
  ]) {
    await db.collection(name).insertOne({ _id: id(990), synthetic: true });
    await db.collection(name).deleteOne({ _id: id(990) });
  }
  await db.collection('users').insertOne({ _id: id(90), synthetic: true });
  await db
    .collection('telegramidentities')
    .insertOne({ _id: id(91), user: id(90) });
  await db.collection('applications').insertMany([
    {
      _id: id(1),
      formType: 'contact',
      status: 'new',
      creationProtocolVersion: 1,
      purgePristine: true,
      initialNotification: {
        state: 'created',
        audience: { recipients: [id(90)], roles: [] },
      },
    },
    {
      _id: id(5),
      formType: 'contact',
      status: 'new',
      creationProtocolVersion: 1,
      purgePristine: true,
      initialNotification: { state: 'pending' },
    },
    {
      _id: id(2),
      status: 'new',
      initialNotification: { state: 'unavailable' },
    },
    {
      _id: id(3),
      status: 'archived',
      initialNotification: { state: 'unavailable' },
      trash: {
        at: new Date(1),
        actorId: id(90),
        operationId: 'synthetic-hidden',
      },
    },
  ]);
  await db.collection('notifications').insertOne({
    _id: id(4),
    status: 'active',
    recipients: [id(90)],
    roles: [],
    applicationReferences: [id(1)],
    applicationEvent: {
      version: 1,
      kind: 'creation',
      applicationId: id(1),
      eventId: String(id(1)),
    },
  });
}
function dump(lab, file) {
  assert.equal(inspect(lab), lab.containerId);
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try {
    // Intentionally no --db: this is the ordinary whole-instance dump.
    docker(['exec', lab.containerId, 'mongodump', '--archive'], {
      stdio: ['ignore', descriptor, 'pipe'],
    });
  } finally {
    fs.closeSync(descriptor);
  }
}
function archiveInventory(lab, file) {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      lab.containerId,
      'mongorestore',
      '--archive',
      '--dryRun',
      '--verbose',
    ],
    {
      input: fs.readFileSync(file),
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.equal(result.status, 0);
  const text = `${result.stdout}\n${result.stderr}`;
  assert.ok(text.includes(`${database}.applications`));
  assert.ok(!/\blocal\./.test(text));
  assert.ok(!text.includes(journalCollection));
  totals.passed++;
}

async function main() {
  // Validate BOTH laboratories before any database write.
  for (const lab of labs) lab.containerId = inspect(lab);
  assert.notEqual(labs[0].containerId, labs[1].containerId);
  const source = await connect(labs[0]);
  const target = await connect(labs[1]);
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dom-journal-restore-'));
  await seed(source);
  const archive = new MemoryArchive();
  const journal = new DeletionJournal(source, archive);
  const binding = await sourceIdentity(source);
  const write = archive.put.bind(archive);
  archive.put = async (...args) => {
    await write(...args);
    throw new Error('lost init');
  };
  await rejected(() => journal.initialize(binding));
  archive.put = write;
  const initial = await journal.initialize(binding);
  const firstHead = position(initial);
  assert.deepEqual(await readPinned(archive, firstHead), initial);
  await clean(source);

  const file = path.join(temporary, 'before.archive');
  const started = Date.now();
  dump(labs[0], file);
  const finished = Date.now();
  archiveInventory(labs[0], file);
  const proof = await attest(source, file, started, finished, initial);
  assert.equal(proof.consistent, true);
  assert.equal(inspect(labs[1]), labs[1].containerId);
  // Recheck absence immediately before restore. No --drop and no other namespace.
  assert.ok(
    !(await target.admin().listDatabases()).databases.some(
      (row) => row.name === database,
    ),
  );
  docker(
    [
      'exec',
      '-i',
      labs[1].containerId,
      'mongorestore',
      '--archive',
      '--stopOnError',
      '--nsInclude',
      `${database}.*`,
    ],
    { input: fs.readFileSync(file) },
  );
  assert.equal(
    await target.client
      .db('local')
      .collection(journalCollection)
      .countDocuments(),
    0,
  );
  assert.equal(await state(target), await state(source));

  const deletion = {
    applicationId: String(id(1)),
    actorId: String(id(90)),
    reason: 'test',
    key: sha('synthetic-deletion'),
  };
  await journal.transition(deletion, 'pending');
  await source.collection('notifications').deleteOne({ _id: id(4) });
  await journal.transition(deletion, 'ready');
  await source.collection('applications').deleteOne({ _id: id(1) });
  await journal.transition(deletion, 'confirmed');
  const queued = {
    ...deletion,
    applicationId: String(id(5)),
    key: sha('delayed-creation'),
  };
  await source
    .collection('applications')
    .updateOne(
      { _id: id(5) },
      { $set: { initialNotification: { state: 'unavailable' } } },
    );
  await journal.transition(queued, 'pending');
  await journal.transition(queued, 'ready');
  await source.collection('applications').deleteOne({ _id: id(5) });
  await journal.transition(queued, 'confirmed');
  const snapshot = await journal.read();
  const head = position(snapshot);
  assert.notEqual(head, firstHead);
  await rejected(() => readPinned(archive, firstHead));
  assert.deepEqual(await readPinned(archive, head), snapshot);
  const x = {
    db: target,
    proof,
    archive: file,
    head,
    target: await targetIdentity(target),
    readJournal: () => readPinned(archive, head),
  };
  // A frozen operator reads an exact, pre-expiry pinned object after its
  // oldest confirmation aged out. A late result wholly before the new
  // interval does not invalidate a later, consistent dump.
  const historical = new MemoryArchive();
  const oldTime = Date.now() - retention - 5000;
  const past = {
    ...snapshot.entries[0],
    key: sha('past'),
    applicationId: String(id(981)),
    startedAt: oldTime,
    readyAt: oldTime,
    confirmedAt: oldTime,
    deletedAt: oldTime,
    expiresAt: oldTime + retention,
  };
  const lateTime = initial.since - 1000;
  const late = {
    ...past,
    key: sha('late'),
    applicationId: String(id(982)),
    startedAt: lateTime,
    readyAt: lateTime,
    confirmedAt: lateTime + 1,
    deletedAt: null,
    expiresAt: lateTime + retention,
  };
  const frozen = { ...snapshot, entries: [past, late, ...snapshot.entries] };
  const pinned = position(frozen);
  historical.files.set(pinned, JSON.stringify(frozen));
  const thaw = {
    ...x,
    head: pinned,
    readJournal: () => readPinned(historical, pinned),
  };
  assert.equal((await checkRestore(thaw)).remaining, 2);
  const recovered = new DeletionJournal(target, historical);
  await recovered.recoverCopy(
    database,
    pinned,
    await sourceIdentity(target),
    snapshot.source,
  );
  assert.equal((await recovered.checkpoint()).head, pinned);
  assert.deepEqual((await recovered.read()).entries, [
    late,
    ...snapshot.entries,
  ]);
  await recovered.maintenance();
  assert.notEqual((await recovered.checkpoint()).head, pinned);
  assert.equal(historical.files.size, 1);
  const unresolved = {
    ...frozen,
    entries: [
      { ...past, deletedAt: null, confirmedAt: finished + 1 },
      ...snapshot.entries,
    ],
  };
  const unsafeHead = position(unresolved);
  await rejected(() =>
    checkRestore({
      ...x,
      head: unsafeHead,
      readJournal: async () => unresolved,
    }),
  );
  totals.passed++;
  const before = await state(target);
  const { plan, remaining } = await checkRestore(x);
  assert.equal(remaining, 2);
  assert.equal(await state(target), before); // check must be read-only
  const confirmation = planDigest(plan);

  // R2: wrong attestation/target, stale coverage, changed position and archive.
  for (const bad of [
    { proof: { ...proof, consistent: false } },
    { proof: { ...proof, startedAt: Date.now() - retention - 1 } },
    { proof: { ...proof, archiveSha256: '0'.repeat(64) } },
    { target: '0'.repeat(64) },
    { head: firstHead },
  ])
    await rejected(() => checkRestore({ ...x, ...bad }));
  const gap = { ...snapshot, gap: true };
  await rejected(() =>
    checkRestore({ ...x, head: position(gap), readJournal: async () => gap }),
  );
  await rejected(() => applyRestore(x, plan, 'wrong-confirmation'));
  const original = archive.files.get(head);
  archive.files.set(
    head,
    JSON.stringify({ ...snapshot, revision: snapshot.revision + 1 }),
  );
  await rejected(() => readPinned(archive, head));
  archive.files.delete(head);
  await rejected(() => journal.read());
  archive.files.set(head, original);
  archive.files.set(firstHead, JSON.stringify(initial));
  await rejected(() => readPinned(archive, head));
  archive.files.delete(firstHead);

  // Only the synthetic journal row is removed, never a database or collection.
  const rows = source.client.db('local').collection(journalCollection);
  assert.equal((await rows.deleteOne({ _id: database })).deletedCount, 1);
  await rejected(() => journal.read());
  await rejected(() =>
    journal.recoverCopy(database, firstHead, snapshot.source, snapshot.source),
  );
  await journal.recoverCopy(
    database,
    head,
    await sourceIdentity(source),
    snapshot.source,
  );
  await journal.recoverCopy(database, head, binding, snapshot.source);
  await rejected(() =>
    journal.recoverCopy(database + '-other', head, binding, snapshot.source),
  );
  assert.deepEqual(await journal.read(), snapshot);

  // R28: independent corruptions outside the deletion set. Restore each exact
  // row, then prove both integrity and R1 admission are clean again.
  const cases = [
    ['applications', { _id: id(2), assignedTo: id(999) }, 'assignment'],
    [
      'applications',
      { _id: id(2), handoff: { state: 'awaiting', requestId: id(999) } },
      'handoff',
    ],
    [
      'applications',
      {
        _id: id(2),
        formType: 'event_registration',
        source: { entityType: 'event', entityId: id(999) },
      },
      'registration',
    ],
    [
      'applications',
      { _id: id(3), status: 'archived', trash: {} },
      'hidden_record',
    ],
    [
      'applicationeditoroperations',
      { _id: id(101), applicationId: id(999), result: { _id: id(999) } },
      'receipt',
    ],
    [
      'application_messages',
      { _id: id(102), applicationId: id(999), direction: 'inbound' },
      'message',
    ],
    [
      'application_messages',
      {
        _id: id(103),
        applicationId: id(2),
        replySourceId: id(999),
        direction: 'inbound',
      },
      'message_reply',
    ],
    [
      'applicationassignmentdeliveries',
      {
        _id: id(104),
        applicationId: id(999),
        parts: [{ duty: 'coordinator', revision: 0 }],
      },
      'assignment',
    ],
    [
      'therapyrequests',
      { _id: id(105), sourceApplicationId: id(999) },
      'reverse_handoff',
    ],
    [
      'notifications',
      { _id: id(106), applicationReferences: [id(999)] },
      'queue',
    ],
    [
      'notifications',
      { _id: id(107), applicationReferences: [id(3)] },
      'hidden_queue',
    ],
    [
      'events',
      { _id: id(108), registrationOperation: { key: 'synthetic' } },
      'registration_pending',
    ],
  ];
  for (const [name, broken, code] of cases) {
    const collection = target.collection(name);
    // All collections already exist: corruption/repair preserves catalog UUIDs.
    const saved = await collection.findOne({ _id: broken._id });
    await collection.replaceOne({ _id: broken._id }, broken, { upsert: true });
    try {
      assert.ok((await restoreIntegrity(target))[code] > 0);
      await rejected(() => checkRestore(x, plan));
      totals.corruptions++;
    } finally {
      if (saved) await collection.replaceOne({ _id: broken._id }, saved);
      else await collection.deleteOne({ _id: broken._id });
    }
    await clean(target);
    assert.equal((await checkRestore(x, plan)).remaining, 2);
  }

  // Inject exactly one failure after the sole trusted copy is removed but
  // before parent deletion. No failpoints or administrative mutation required.
  let interrupted = false;
  const failure = new Error('synthetic-interruption');
  const interruptedDb = new Proxy(target, {
    get(db, key) {
      if (key === 'collection')
        return (name, ...args) => {
          const collection = db.collection(name, ...args);
          if (name !== 'applications') return collection;
          return new Proxy(collection, {
            get(value, method) {
              if (method === 'deleteOne')
                return async (...parameters) => {
                  if (!interrupted) {
                    interrupted = true;
                    throw failure;
                  }
                  return value.deleteOne(...parameters);
                };
              const member = Reflect.get(value, method);
              return typeof member === 'function' ? member.bind(value) : member;
            },
          });
        };
      const member = Reflect.get(db, key);
      return typeof member === 'function' ? member.bind(db) : member;
    },
  });
  await assert.rejects(
    () => applyRestore({ ...x, db: interruptedDb }, plan, confirmation),
    (error) => error === failure,
  );
  assert.equal(interrupted, true);
  assert.equal(
    await target.collection('notifications').countDocuments({ _id: id(4) }),
    0,
  );
  assert.equal(
    await target.collection('applications').countDocuments({ _id: id(1) }),
    1,
  );
  assert.deepEqual(
    await restoreIntegrity(target, new Set([String(id(1))])),
    {},
  );
  await rejected(() => checkRestore(x)); // cannot invent a fresh plan mid-flight
  assert.equal((await checkRestore(x, plan)).remaining, 2);
  assert.equal(await applyRestore(x, plan, confirmation), 2);
  assert.deepEqual(await verifyRestore(x, plan, confirmation), {
    remaining: 0,
    issues: 0,
  });
  const corrected = await state(target);
  assert.equal(corrected, await state(source)); // visible, hidden and identity controls
  assert.equal(await applyRestore(x, plan, confirmation), 0);
  assert.equal(await state(target), corrected);
  await clean(target);

  // A genuine post-deletion archive also admits the corrected restored target.
  const afterFile = path.join(temporary, 'after.archive');
  const afterStart = Date.now();
  dump(labs[0], afterFile);
  const afterProof = await attest(
    source,
    afterFile,
    afterStart,
    Date.now(),
    snapshot,
  );
  const after = { ...x, archive: afterFile, proof: afterProof };
  const afterCheck = await checkRestore(after);
  assert.equal(afterCheck.remaining, 0);
  assert.deepEqual(
    await verifyRestore(after, afterCheck.plan, planDigest(afterCheck.plan)),
    { remaining: 0, issues: 0 },
  );
  totals.passed++;
}

main()
  .then(
    () => {
      console.log(JSON.stringify({ ok: true, ...totals }));
    },
    (error) => {
      const lines = String(error.stack).match(
        /(?:test-application-restore.cjs|application-[a-z-]+.js):[0-9]+/g,
      );
      console.error(JSON.stringify({ ok: false, ...totals, lines }));
      process.exitCode = 1;
    },
  )
  .finally(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  });
