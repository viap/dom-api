const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, fork } = require('node:child_process');
const { createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { mongo } = require('mongoose');
const {
  bind,
  cli,
  dist,
  dockerGate,
  domain,
  fixtureDirectory,
  rebindEnv,
  sha,
  signed,
  createLab,
  docker,
  waitForExpiry,
} = require('./fixtures/course-recovery-standalone');
const { createCourseIndexes } = require('./fixtures/course-indexes');

const observer = path.join(__dirname, 'fixtures/course-recovery-observer.js');
const id = (i) => new mongo.ObjectId(i.toString(16).padStart(24, '0'));
async function seed(db) {
  for (const name of domain) await db.createCollection(name);
  await db
    .collection('users')
    .insertMany([1, 2, 3].map((n) => ({ _id: id(n) })));
  await db
    .collection('psychologists')
    .insertOne({ _id: id(4), user: id(1), clients: [{ user: id(2) }] });
  await db.collection('therapyrequests').insertMany([
    { _id: id(5), user: id(2), psychologist: id(4), accepted: true },
    { _id: id(6), user: id(3), psychologist: id(4), accepted: false },
  ]);
  // A separately attested pending request has two surviving historical meetings.
  await db.collection('therapysessions').insertMany(
    [9, 10].map((n) => ({
      _id: id(n),
      therapyRequest: id(6),
      psychologist: id(4),
      client: id(2),
    })),
  );
  await db
    .collection('ttl_sessions')
    .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('ttl_sessions').insertOne({
    _id: id(7),
    expiresAt: new Date(0),
    value: new mongo.Double(2),
  });
}
async function state(db) {
  const entries = (await db.listCollections().toArray()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const out = {};
  for (const c of entries) {
    const collection = db.collection(c.name);
    const documents = await collection
      .find({}, { raw: true })
      .sort({ _id: 1 })
      .toArray();
    const indexes = (await collection.indexes()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    out[c.name] = {
      uuid: c.info.uuid.toString('hex'),
      options: c.options,
      indexes,
      documents: documents.map((b) => b.toString('hex')),
    };
  }
  return out;
}
function writeSigned(file, data, key) {
  const serialized = JSON.stringify(data);
  fs.writeFileSync(
    file,
    JSON.stringify({
      data: serialized,
      mac: createHmac('sha256', key).update(serialized).digest('hex'),
    }),
    { mode: 0o600 },
  );
}
async function boot(dir, instance) {
  const loopback = path.join(dir, 'listen.cjs');
  fs.writeFileSync(
    loopback,
    `const net=require('node:net'),listen=net.Server.prototype.listen;
  net.Server.prototype.listen=function(port,...rest){return listen.call(this,port,'127.0.0.1',...rest)};`,
  );
  const child = fork(path.join(dist, 'main.js'), ['--course-production'], {
    cwd: dir,
    execArgv: ['--require', loopback],
    silent: true,
    env: {
      NODE_ENV: 'prod',
      MONGO_URL: instance.adminUri,
      MONGO_DBNAME: instance.db.databaseName,
      JWT_SECRET: randomBytes(32).toString('hex'),
      PORT: '0',
      WEBSOCKET_PORT: '0',
      PUBLIC_WEB_URL: 'http://127.0.0.1:3006',
      CORS_ORIGINS: 'http://127.0.0.1:3006',
      BOT_CLIENT_NAME: 'bot',
      BOT_CLIENT_PASSWORD: 'fixture-bot',
      WEB_CLIENT_NAME: 'web',
      WEB_CLIENT_PASSWORD: 'fixture-web',
      TELEGRAM_BOT_USERNAME: 'fixturebot',
      APPLICATION_MESSAGING_ENABLED: 'false',
    },
  });
  let logs = '',
    timer;
  for (const s of [child.stdout, child.stderr])
    s.on('data', (b) => (logs = (logs + b).slice(-3000)));
  const stopped = once(child, 'exit');
  try {
    const ready = await Promise.race([
      once(child, 'message'),
      stopped.then(() => assert.fail(logs)),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error('startup timeout: ' + logs)),
          20000,
        );
      }),
    ]);
    assert.equal(ready[0], 'ready');
  } finally {
    clearTimeout(timer);
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      await stopped;
    } finally {
      clearTimeout(kill);
    }
  }
}

test('recovery CLI rejects invalid arguments before connecting', (t) => {
  const { warnings } = fixtureDirectory(t, 'course-recovery-args-');
  for (const args of [
    ['rebind-host', 'in', 'out'],
    ['rebind-host', 'in', 'out', '--force'],
    ['rebind-host', 'in', 'out', '--confirm-frozen', 'extra'],
    ['recovery-proof', 'in', 'archive', 'out'],
    ['reattest', 'in', 'archive', 'proof', 'out', '--confirm-empty-frozen'],
  ]) {
    const r = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: { NODE_REDIRECT_WARNINGS: warnings },
    });
    assert.equal(r.status, 1);
    assert.equal(r.stderr.trim(), 'CLI_USAGE');
  }
});

test('recovery refuses replica set, router and non-writable hello before scanning', async () => {
  const { recover } = require(path.join(
    dist,
    'psychologists/course-recovery.js',
  ));
  const source = {
    formatVersion: 1,
    schemaVersion: 1,
    origin: 'fresh-install',
    historical: [],
  };
  for (const hello of [
    { isWritablePrimary: true, setName: 'fixture' },
    { isWritablePrimary: true, msg: 'isdbgrid' },
    { isWritablePrimary: false },
  ]) {
    const db = {
      admin: () => ({
        command: async (command) => {
          assert.deepEqual(command, { hello: 1 });
          return hello;
        },
      }),
    };
    await assert.rejects(
      recover(db, 'fixture', { source }, undefined, { mode: 'reattest' }),
      { message: 'RECOVERY_TOPOLOGY' },
    );
  }
});

test(
  'compiled operator CLI on frozen standalone source, restore and renamed storage',
  { skip: dockerGate, timeout: 240000 },
  async (t) => {
    const { dir, warnings } = fixtureDirectory(t, 'course-recovery-cli-');
    const file = (n) => path.join(dir, n);
    const lab = createLab(dir);
    const key = randomBytes(32).toString('hex');
    const base = {
      PATH: process.env.PATH,
      COURSE_MIGRATION_KEY: key,
      NODE_REDIRECT_WARNINGS: warnings,
      COURSE_MIGRATION_RELEASE: 'synthetic-release',
      COURSE_BACKUP_REF: 'synthetic-cutover',
      COURSE_WRITER_LOCK_DIR: dir,
      COURSE_REBIND_CA_FILE: lab.ca,
    };
    const old = file('original'),
      manifest = file('manifest'),
      archive = file('dump'),
      proof = file('proof');
    const restored = file('restored'),
      rebound = file('rebound'),
      denied = file('denied'),
      freeze = '--confirm-frozen';
    const trace = file('commands');
    function call(env, args, observed = false) {
      return spawnSync(
        process.execPath,
        [...(observed ? ['-r', observer] : []), cli, ...args],
        {
          cwd: dir,
          env: { ...env, COURSE_TEST_TRACE: trace },
          encoding: 'utf8',
          timeout: 20000,
        },
      );
    }
    function ok(env, args, observed = false) {
      const r = call(env, args, observed);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    }
    function refuse(env, args, code) {
      const r = call(env, args);
      assert.equal(r.status, 1, r.stderr);
      assert.equal(r.stderr.trim(), code);
      assert.equal(fs.existsSync(denied), false);
    }
    function expectReadOnly(env, args, count) {
      fs.writeFileSync(trace, '');
      const result = ok(env, args, true);
      const commands = fs.readFileSync(trace, 'utf8').trim().split('\n');
      const reads = [
        'ping',
        'hello',
        'hostInfo',
        'getParameter',
        'listCollections',
        'listIndexes',
        'find',
        'getMore',
        'killCursors',
        'endSessions',
      ];
      for (const command of commands)
        assert.ok(reads.includes(command), command);
      for (const name of ['listIndexes', 'find'])
        assert.equal(commands.filter((c) => c === name).length, 2 * count);
      assert.equal(result.historical, 2);
      assert.deepEqual(result.diagnostics, { REQUEST_USER_MISSING: 1 });
      t.diagnostic(
        result.mode +
          ' commands ' +
          JSON.stringify(
            Object.fromEntries(
              [...new Set(commands)].map((n) => [
                n,
                commands.filter((c) => c === n).length,
              ]),
            ),
          ),
      );
    }
    try {
      const src = await lab.start('source');
      const dst = await lab.start('restore');
      const ttl = async (c) =>
        (
          await c.client
            .db('admin')
            .command({ getParameter: 1, ttlMonitorEnabled: 1 })
        ).ttlMonitorEnabled;
      assert.equal(await ttl(src), false);
      await seed(src.db);
      const source = await bind(src, base);
      const writer = { ...source, COURSE_PREPARE_MONGO_URL: src.adminUri };
      writer.COURSE_MANIFEST_SHA256 = ok(writer, ['plan', manifest]).sha256;
      assert.equal(ok(writer, ['apply', manifest, freeze]).entryIds, 1);
      ok(writer, ['verify', manifest, old]);
      await createCourseIndexes(src.db);
      assert.equal(ok(writer, ['finalize', old, freeze]).published, true);
      const original = signed(old, key),
        originalSha = sha(old);
      const operationalReceipt = { ...original };
      delete operationalReceipt.verifiedContent;
      assert.equal(original.historical.length, 3);
      await src.db.collection('users').deleteOne({ _id: id(3) });
      assert.equal(
        ok(source, ['ready', old]).diagnostics.REQUEST_USER_MISSING,
        1,
      );

      docker(
        'exec',
        src.container,
        'mongodump',
        '--config=/tmp/tools.yml',
        '--db',
        lab.dbName,
        '--archive=/tmp/dump',
      );
      docker('cp', src.container + ':/tmp/dump', archive);
      source.COURSE_RECOVERY_ARCHIVE_SHA256 = sha(archive);
      ok(source, ['recovery-proof', old, archive, proof, freeze]);
      const packet = signed(proof, key);
      assert.equal(packet.receiptSha256, originalSha);
      assert.equal(packet.archiveSha256, sha(archive));
      const sourceState = await state(src.db);
      assert.equal(await ttl(dst), false);
      assert.equal((await dst.db.listCollections().toArray()).length, 0);
      docker('cp', archive, dst.container + ':/tmp/dump');
      docker(
        'exec',
        dst.container,
        'mongorestore',
        '--config=/tmp/tools.yml',
        '--archive=/tmp/dump',
        '--stopOnError',
      );
      const target = await bind(dst, {
        ...base,
        COURSE_RECOVERY_ARCHIVE_SHA256: sha(archive),
      });
      const initial = await state(dst.db);
      for (const name of Object.keys(sourceState)) {
        const { uuid, ...other } = sourceState[name];
        assert.notEqual(initial[name].uuid, uuid);
        assert.deepEqual(initial[name], { ...other, uuid: initial[name].uuid });
      }
      assert.equal(initial.ttl_sessions.documents.length, 1);
      const args = (
        output = denied,
        input = old,
        archiveFile = archive,
        proofFile = proof,
      ) => ['reattest', input, archiveFile, proofFile, output, freeze];
      const rebind = (output = denied, input = old) => [
        'rebind-host',
        input,
        output,
        freeze,
      ];
      const approve = (env, instance, changes) =>
        rebindEnv(dir, lab.ca, originalSha, env, instance, changes);
      const col = dst.db.collection('ttl_sessions');
      const anomaly = { _id: id(8), accepted: true, psychologist: id(4) };
      await t.test(
        'refuses foreign targets, artifacts, keys and archive checksums',
        async () => {
          const targetRebind = approve(target, dst);
          refuse(targetRebind, rebind(), 'TARGET_MISMATCH');
          refuse(approve(source, src), rebind(), 'RECOVERY_TARGET_UNCHANGED');
          refuse(
            target,
            ['recovery-proof', old, archive, denied, freeze],
            'TARGET_MISMATCH',
          );
          refuse(source, args(), 'RECOVERY_TARGET_UNCHANGED');
          refuse(
            { ...target, COURSE_EXPECT_HOST: src.host },
            args(),
            'TARGET_DEPLOYMENT',
          );
          refuse(
            { ...target, COURSE_EXPECT_DB: 'wrong' },
            args(),
            'TARGET_DATABASE',
          );
          refuse(
            {
              ...target,
              COURSE_EXPECT_DOMAIN_UUIDS: source.COURSE_EXPECT_DOMAIN_UUIDS,
            },
            args(),
            'RECOVERY_TARGET_CATALOG',
          );
          refuse(
            { ...target, COURSE_MIGRATION_KEY: '0'.repeat(64) },
            args(),
            'RECOVERY_RECEIPT_INTEGRITY',
          );
          refuse(target, args(denied, old, old), 'RECOVERY_ARCHIVE_MISMATCH');
          for (const [f, code] of [
            [old, 'RECOVERY_RECEIPT_INTEGRITY'],
            [proof, 'RECOVERY_PROOF_INTEGRITY'],
          ]) {
            const bad = file('bad-mac');
            const o = JSON.parse(fs.readFileSync(f));
            o.mac = '0'.repeat(64);
            fs.writeFileSync(bad, JSON.stringify(o));
            refuse(
              target,
              f === old ? args(denied, bad) : args(denied, old, archive, bad),
              code,
            );
          }
          for (const field of ['archiveSha256', 'receiptSha256']) {
            const other = file('other-proof');
            writeSigned(other, { ...packet, [field]: '1'.repeat(64) }, key);
            refuse(
              target,
              args(denied, old, archive, other),
              'RECOVERY_PROVENANCE',
            );
          }
          refuse(
            target,
            args(denied, old, file('absent-archive')),
            'RECOVERY_ARCHIVE_UNREADABLE',
          );
          refuse(target, args('relative-output'), 'RECOVERY_OUTPUT_PATH');
          assert.equal(fs.existsSync(file('relative-output')), false);
        },
      );
      await t.test(
        'refuses changed collection options on an otherwise verified restore',
        async () => {
          const other = dst.client.db(lab.dbName + '_fresh');
          docker(
            'exec',
            dst.container,
            'mongorestore',
            '--config=/tmp/tools.yml',
            '--archive=/tmp/dump',
            '--stopOnError',
            '--nsFrom=' + lab.dbName + '.*',
            '--nsTo=' + other.databaseName + '.*',
          );
          const binding = await bind({ ...dst, db: other }, target);
          const output = file('verified-renamed-db');
          ok(binding, args(output));
          assert.equal(ok(binding, ['ready', output]).ready, true);
          await other.command({
            collMod: 'therapysessions',
            validator: { _id: { $type: 'objectId' } },
          });
          refuse(binding, args(), 'RECOVERY_OPTIONS');
        },
      );
      await t.test(
        'detects typed BSON, index and historical case drift',
        async () => {
          await col.createIndex({ value: 1 });
          refuse(target, args(), 'RECOVERY_CONTENT_MISMATCH');
          await col.dropIndex('value_1');
          await col.updateOne({}, { $set: { value: new mongo.Int32(2) } });
          refuse(target, args(), 'RECOVERY_CONTENT_MISMATCH');
          await col.updateOne({}, { $set: { value: new mongo.Double(2) } });
          await dst.db.collection('therapyrequests').insertOne(anomaly);
          refuse(target, args(), 'READINESS_FAILED:UNATTESTED_HISTORICAL_CASE');
          await dst.db
            .collection('therapyrequests')
            .deleteOne({ _id: anomaly._id });
        },
      );
      await t.test(
        'rejects a real write between the two reattestation scans',
        async (t) => {
          const { recover } = require(path.join(
            dist,
            'psychologists/course-recovery.js',
          ));
          // Interpose only on the second catalog read. Both scans use real cursors.
          const db = dst.client.db(lab.dbName);
          const list = db.listCollections.bind(db);
          let scans = 0;
          t.mock.method(db, 'listCollections', (...args) => {
            const cursor = list(...args);
            if (++scans === 2) {
              const read = cursor.toArray.bind(cursor);
              cursor.toArray = async () => {
                const write = await col.updateOne(
                  { _id: id(7) },
                  { $set: { value: new mongo.Int32(3) } },
                );
                assert.equal(write.modifiedCount, 1);
                return read();
              };
            }
            return cursor;
          });
          try {
            await assert.rejects(
              recover(
                db,
                key,
                {
                  source: original,
                  receiptSha256: originalSha,
                  archiveSha256: sha(archive),
                  target: {
                    deployment: dst.host,
                    database: lab.dbName,
                    profileUuid: target.COURSE_EXPECT_PROFILE_UUID,
                  },
                  expectedUuids: target.COURSE_EXPECT_DOMAIN_UUIDS,
                },
                denied,
                { mode: 'reattest', proof: packet },
              ),
              { message: 'RECOVERY_SNAPSHOT_DRIFT' },
            );
            assert.equal(scans, 2);
            assert.equal(fs.existsSync(denied), false);
          } finally {
            await col.updateOne(
              { _id: id(7) },
              { $set: { value: new mongo.Double(2) } },
            );
          }
          assert.deepEqual(await state(dst.db), initial);
        },
      );
      await t.test(
        'retains expired rows and authenticates both sides of interrupted publication',
        async () => {
          // Inventory still reports its stricter cutover blocker for the deleted applicant.
          const inventory = call(target, ['inventory']);
          assert.equal(
            JSON.parse(inventory.stdout).restoreProof,
            packet.content,
          );
          for (const [phase, dest] of [
            ['before-link', restored],
            ['after-link', file('complete-link')],
          ]) {
            const cut = call(
              { ...target, COURSE_TEST_INTERRUPT: phase },
              args(dest),
              true,
            );
            assert.equal(cut.signal, 'SIGKILL');
            assert.equal(fs.existsSync(dest), phase === 'after-link');
            if (phase === 'after-link') {
              const published = sha(dest);
              assert.equal(ok(target, ['ready', dest]).ready, true);
              refuse(target, args(dest), 'RECOVERY_OUTPUT_EXISTS');
              assert.equal(sha(dest), published);
            }
          }
          expectReadOnly(target, args(restored), Object.keys(initial).length);
          refuse(target, args(old), 'RECOVERY_OUTPUT_EXISTS');
          assert.deepEqual(await state(dst.db), initial);
          assert.deepEqual(signed(restored, key), {
            ...operationalReceipt,
            target: {
              ...original.target,
              deployment: dst.host,
              profileUuid: target.COURSE_EXPECT_PROFILE_UUID,
            },
            catalog: Object.fromEntries(
              domain.map((n) => [
                n,
                initial[n].uuid + ':' + original.catalog[n].split(':')[1],
              ]),
            ),
          });
          assert.equal(ok(target, ['ready', restored]).ready, true);
          assert.equal(await ttl(dst), false);
          assert.equal(await col.countDocuments(), 1);
          await boot(dir, dst);
          await dst.client
            .db('admin')
            .command({ setParameter: 1, ttlMonitorEnabled: true });
          await waitForExpiry(dst.db);
          refuse(target, args(), 'RECOVERY_CONTENT_MISMATCH');
        },
      );

      await src.db
        .collection('users')
        .updateOne({ _id: id(1) }, { $set: { name: 'Edited after backup' } });
      const currentState = await state(src.db);
      assert.notDeepEqual(currentState, sourceState);
      assert.notEqual(
        JSON.parse(call(source, ['inventory']).stdout).restoreProof,
        packet.content,
      );
      const freshName = lab.dbName + '_fresh';
      const freshSource = src.client.db(freshName);
      await freshSource.createCollection('psychologists');
      const anchor = await freshSource
        .listCollections({ name: 'psychologists' })
        .next();
      const freshOld = file('fresh-original');
      ok(
        {
          ...writer,
          COURSE_EXPECT_DB: freshName,
          COURSE_PREPARE_DB: freshName,
          COURSE_EXPECT_PROFILE_UUID: anchor.info.uuid.toString('hex'),
        },
        ['init-fresh', freshOld, '--confirm-empty-frozen'],
      );
      // Restart the original data volume on a differently named standalone.
      await src.client.close();
      docker('stop', src.container);
      const renamed = await lab.start('renamed', src);
      const next = await bind(renamed, base);
      const authorized = approve(next, renamed);
      assert.deepEqual(await state(renamed.db), currentState);
      await t.test(
        'rebinds a fresh-install receipt without any source archive or proof',
        async () => {
          const fresh = { ...renamed, db: renamed.client.db(freshName) };
          const binding = await bind(fresh, base);
          const output = file('fresh-rebound');
          const allowed = approve(binding, fresh, {
            receiptSha256: sha(freshOld),
          });
          const result = ok(allowed, rebind(output, freshOld));
          assert.equal(result.historical, 0);
          const prior = signed(freshOld, key);
          assert.equal(prior.origin, 'fresh-install');
          delete prior.verifiedContent;
          assert.deepEqual(signed(output, key), {
            ...prior,
            target: { ...prior.target, deployment: renamed.host },
          });
          assert.equal(ok(binding, ['ready', output]).ready, true);
        },
      );
      await t.test(
        'requires independently pinned provenance, endpoint, CA and exact exceptions',
        async () => {
          refuse(
            approve(next, renamed, { receiptSha256: sha(restored) }),
            rebind(),
            'REBIND_PROVENANCE',
          );
          refuse(
            { ...authorized, COURSE_PREPARE_MONGO_URL: dst.readerUri },
            rebind(),
            'REBIND_ENDPOINT',
          );
          refuse(
            {
              ...authorized,
              COURSE_PREPARE_MONGO_URL:
                renamed.readerUri + '/?tlsInsecure=true',
            },
            rebind(),
            'REBIND_ENDPOINT',
          );
          refuse(
            { ...authorized, COURSE_REBIND_CA_FILE: file('certs/server.crt') },
            rebind(),
            'REBIND_APPROVAL',
          );
          refuse(
            {
              ...approve(next, renamed, { database: 'other' }),
              COURSE_EXPECT_DB: 'other',
              COURSE_PREPARE_DB: 'other',
            },
            rebind(),
            'TARGET_MISMATCH',
          );
          refuse(
            { ...authorized, COURSE_REBIND_APPROVAL_SHA256: '0'.repeat(64) },
            rebind(),
            'REBIND_APPROVAL',
          );
          refuse(
            approve(next, renamed, { continuityRecord: '' }),
            rebind(),
            'REBIND_APPROVAL',
          );
          refuse(
            {
              ...authorized,
              COURSE_EXPECT_DOMAIN_UUIDS: target.COURSE_EXPECT_DOMAIN_UUIDS,
            },
            rebind(),
            'RECOVERY_TARGET_CATALOG',
          );
          const incomplete = file('missing-provenance');
          const payload = { ...original, target: { ...original.target } };
          delete payload.target.backup;
          writeSigned(incomplete, payload, key);
          refuse(
            approve(next, renamed, { receiptSha256: sha(incomplete) }),
            rebind(denied, incomplete),
            'REBIND_PROVENANCE',
          );
          const requests = renamed.db.collection('therapyrequests');
          await requests.insertOne(anomaly);
          refuse(
            authorized,
            rebind(),
            'READINESS_FAILED:UNATTESTED_HISTORICAL_CASE',
          );
          await requests.deleteOne({ _id: anomaly._id });
          const meetings = renamed.db.collection('therapysessions');
          const meeting = await meetings.findOne({ _id: id(9) });
          await meetings.deleteOne({ _id: id(9) });
          refuse(authorized, rebind(), 'REBIND_HISTORICAL_DRIFT');
          await meetings.insertOne(meeting);
          const historical = await requests.findOne({ _id: id(5) });
          await requests.deleteOne({ _id: id(5) });
          refuse(authorized, rebind(), 'REBIND_HISTORICAL_DRIFT');
          await requests.insertOne(historical);
        },
      );
      await t.test(
        'rebinds a renamed volume and starts with the new receipt after later business writes',
        async () => {
          expectReadOnly(
            authorized,
            rebind(rebound),
            Object.keys(currentState).length,
          );
          assert.deepEqual(signed(rebound, key), {
            ...operationalReceipt,
            target: { ...original.target, deployment: renamed.host },
          });
          const issuedSha = sha(rebound);
          refuse(authorized, rebind(rebound), 'RECOVERY_OUTPUT_EXISTS');
          assert.equal(sha(rebound), issuedSha);
          assert.equal(sha(old), originalSha);
          assert.deepEqual(await state(renamed.db), currentState);
          assert.deepEqual(ok(next, ['ready', rebound]), {
            ready: true,
            historical: 2,
            diagnostics: { REQUEST_USER_MISSING: 1 },
          });
          refuse(next, ['ready', old], 'TARGET_MISMATCH');
          await boot(dir, renamed);
          await renamed.client
            .db('admin')
            .command({ setParameter: 1, ttlMonitorEnabled: true });
          refuse(authorized, rebind(), 'REBIND_TTL_FENCE');
          await renamed.client
            .db('admin')
            .command({ setParameter: 1, ttlMonitorEnabled: false });
          await renamed.db.command({
            collMod: 'therapysessions',
            validator: { _id: { $exists: true } },
          });
          refuse(authorized, rebind(), 'RECOVERY_OPTIONS');
          await renamed.db.collection('therapysessions').drop();
          await renamed.db.createCollection('therapysessions');
          const remapped = await bind(renamed, base);
          refuse(approve(remapped, renamed), rebind(), 'TARGET_MISMATCH');
        },
      );
    } finally {
      await lab.close();
    }
  },
);
