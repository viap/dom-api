const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const {
  mkdtempSync,
  cpSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  mkdirSync,
  statSync,
  rmSync,
} = require('node:fs');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { mongo } = require('mongoose');
const { JwtService } = require('@nestjs/jwt');
const { createCourseIndexes } = require('./fixtures/course-indexes');
const root = path.resolve(__dirname, '..');
const id = () => new mongo.ObjectId();
async function port() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return String(value);
}
test(
  'compiled API readiness across cutover, compatible releases, local development and fresh installations',
  { skip: !process.env.MONGO_TEST_URL, timeout: 120000 },
  async (t) => {
    const url = new URL(process.env.MONGO_TEST_URL);
    assert.ok(
      url.protocol === 'mongodb:' &&
        url.hostname === '127.0.0.1' &&
        !url.username &&
        !url.password &&
        !url.search &&
        /^\/[a-z0-9_]+_test$/.test(url.pathname),
    );
    const uri = 'mongodb://' + url.host;
    const client = await mongo.MongoClient.connect(uri);
    const server = client.db('admin');
    const { ttlMonitorEnabled: previousTtl } = await server.command({
      getParameter: 1,
      ttlMonitorEnabled: 1,
    });
    const setTtl = (enabled) =>
      server.command({ setParameter: 1, ttlMonitorEnabled: enabled });
    const suffix = id().toHexString();
    const db = client.db('course_startup_' + suffix),
      fresh = client.db('dom_course_dev_' + id().toHexString()),
      local = client.db('dom_course_dev_' + suffix),
      wrong = client.db('course_wrong_' + suffix),
      incomplete = client.db('course_incomplete_' + suffix),
      operatorDb = client.db('course_operator_' + suffix);
    const dir = mkdtempSync(path.join(tmpdir(), 'dom-course-startup-'));
    try {
      const candidate = path.join(dir, 'dist'),
        main = path.join(candidate, 'main.js');
      cpSync(path.join(root, 'dist'), candidate, { recursive: true });
      symlinkSync(
        path.join(root, 'node_modules'),
        path.join(dir, 'node_modules'),
        'dir',
      );
      const receiptFile = path.join(dir, 'receipt'),
        manifest = path.join(dir, 'manifest');
      const host = (await client.db('admin').command({ hostInfo: 1 })).system
        .hostname;
      const admin = id(),
        submitter = id(),
        ownerUser = id(),
        owner = id(),
        spare = id(),
        assigned = id(),
        therapist = id(),
        profile = id(),
        patient = id(),
        pending = id();
      for (const n of [
        'psychologists',
        'users',
        'therapysessions',
        'therapyrequests',
      ])
        await db.createCollection(n);
      await db.collection('users').insertMany([
        { _id: admin, roles: ['admin'] },
        { _id: submitter, roles: ['user'] },
        { _id: ownerUser, roles: ['psychologist'] },
        { _id: spare, name: 'Synthetic assignee', roles: ['psychologist'] },
      ]);
      await db.collection('psychologists').insertMany([
        { _id: owner, user: ownerUser, clients: [] },
        { _id: assigned, user: spare, clients: [] },
      ]);
      await db.collection('therapyrequests').insertOne({
        user: submitter,
        psychologist: assigned,
        accepted: false,
      });
      const uuid = async (d) =>
        (
          await d.listCollections({ name: 'psychologists' }).next()
        ).info.uuid.toString('hex');
      let env = {
        PATH: process.env.PATH,
        NODE_ENV: 'prod',
        MONGO_URL: uri,
        MONGO_DBNAME: db.databaseName,
        COURSE_MIGRATION_KEY: randomBytes(32).toString('hex'),
        COURSE_EXPECT_HOST: host,
        COURSE_EXPECT_DB: db.databaseName,
        COURSE_EXPECT_PROFILE_UUID: await uuid(db),
        COURSE_PREPARE_DB: db.databaseName,
        COURSE_PREPARE_MONGO_URL: uri,
        COURSE_BACKUP_REF: 'synthetic-backup',
        COURSE_MIGRATION_RELEASE: 'synthetic-A',
        COURSE_WRITER_LOCK_DIR: require('node:fs').realpathSync(dir),
        PORT: await port(),
        WEBSOCKET_PORT: await port(),
        PUBLIC_WEB_URL: 'http://127.0.0.1:3006',
        CORS_ORIGINS: 'http://127.0.0.1:3006',
        TELEGRAM_BOT_USERNAME: 'syntheticbot',
        APPLICATION_MESSAGING_ENABLED: 'false',
        JWT_SECRET: randomBytes(32).toString('hex'),
        BOT_CLIENT_NAME: 'fixture-bot',
        WEB_CLIENT_NAME: 'fixture-web',
        BOT_CLIENT_PASSWORD: 'fixture-bot-only',
        WEB_CLIENT_PASSWORD: 'fixture-web-only',
      };
      const run = (args, config = env) =>
        spawnSync(process.execPath, args, {
          cwd: dir,
          env: config,
          encoding: 'utf8',
          timeout: 10000,
        });
      const cli = (...a) =>
        run([
          path.join(candidate, 'psychologists/course-migration-cli.js'),
          ...a,
        ]);
      const ok = (r) => {
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout);
      };
      const prod = ['--course-production'];
      const development = ['--course-local-development'];
      const runtimeEnv = (overrides) => ({
        ...Object.fromEntries(
          Object.entries(env).filter(([name]) => !name.startsWith('COURSE_')),
        ),
        ...overrides,
      });
      const registry = db.collection('schemaMigrations');
      const marker = { _id: 'therapy-course-identity' };
      const deployProbe = (config = runtimeEnv()) =>
        run(
          [
            path.join(candidate, 'psychologists/course-schema-version.js'),
            ...prod,
          ],
          config,
        );
      const denied = (config, pattern, args = prod) => {
        const r = run([main, ...args], config);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, pattern);
        assert.doesNotMatch(r.stdout, /Nest application successfully started/);
      };
      // Bind test listeners to loopback, including Socket.IO's separate server.
      const preload = path.join(dir, 'loopback.cjs');
      writeFileSync(
        preload,
        "const n=require('node:net'),listen=n.Server.prototype.listen;n.Server.prototype.listen=function(...a){if(typeof a[0]==='number'||typeof a[0]==='string'&&/^\\d+$/.test(a[0])){if(typeof a[1]==='string')a[1]='127.0.0.1';else a.splice(1,0,'127.0.0.1')}return listen.apply(this,a)}",
      );
      const boot = async (config, args = prod, business) => {
        const child = spawn(process.execPath, ['-r', preload, main, ...args], {
          cwd: dir,
          env: config,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        const stopped = once(child, 'exit');
        let logs = '';
        child.stdout.on('data', (b) => (logs = (logs + b).slice(-4000)));
        child.stderr.on('data', (b) => (logs = (logs + b).slice(-4000)));
        let timer;
        try {
          await Promise.race([
            once(child, 'message').then(([m]) => assert.equal(m, 'ready')),
            stopped.then(() => assert.fail('premature exit ' + logs)),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(Error('startup timeout ' + logs)),
                15000,
              );
            }),
          ]);
          const base = 'http://127.0.0.1:' + config.PORT;
          assert.match(await (await fetch(base + '/auth/ping')).text(), /pong/);
          if (business) await business(base);
        } finally {
          clearTimeout(timer);
          child.kill('SIGTERM');
          const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
          await stopped;
          clearTimeout(kill);
        }
      };
      await t.test(
        'operator file uses the API connection and refuses a different target or backup',
        async () => {
          const app = path.join(dir, 'operator-installation');
          const ops = path.join(dir, 'operator-data');
          mkdirSync(path.join(app, 'config'), { recursive: true });
          mkdirSync(ops, { mode: 0o700 });
          const root = id(),
            user = id(),
            psychologist = id();
          for (const name of [
            'users',
            'psychologists',
            'therapyrequests',
            'therapysessions',
          ])
            await operatorDb.createCollection(name);
          await operatorDb.collection('users').insertMany([
            { _id: root, roles: ['psychologist'] },
            { _id: user, roles: ['user'] },
          ]);
          await operatorDb.collection('psychologists').insertOne({
            _id: psychologist,
            user: root,
            clients: [{ user, descr: '' }],
          });
          writeFileSync(
            path.join(app, 'config/.env'),
            `MONGO_URL=${uri}\nMONGO_DBNAME=${operatorDb.databaseName}\n`,
          );
          const archive = path.join(ops, 'database.archive');
          const archiveContents = Buffer.from('synthetic test archive bytes');
          const operation = {
            target: {
              host,
              database: operatorDb.databaseName,
              profileUuid: await uuid(operatorDb),
            },
            release: 'a'.repeat(40),
            backup: {
              file: 'database.archive',
              sha256: createHash('sha256')
                .update(archiveContents)
                .digest('hex'),
            },
          };
          const settings = path.join(ops, 'operation.json');
          const newManifest = path.join(ops, 'manifest');
          const newReceipt = path.join(ops, 'receipt');
          const writeSettings = (overrides = {}) =>
            writeFileSync(
              settings,
              JSON.stringify({ ...operation, ...overrides }),
              { mode: 0o600 },
            );
          const migrate = (...args) =>
            spawnSync(
              process.execPath,
              [
                path.join(candidate, 'psychologists/course-migration-cli.js'),
                '--operator',
                settings,
                ...args,
              ],
              {
                cwd: app,
                env: { PATH: process.env.PATH },
                encoding: 'utf8',
                timeout: 10000,
              },
            );
          const refused = (result, reason) => {
            assert.equal(result.status, 1, result.stderr);
            assert.match(result.stderr, reason);
          };
          writeSettings({
            target: { ...operation.target, database: 'another_db' },
          });
          refused(migrate('inventory'), /TARGET_DATABASE/);
          writeSettings({
            target: { ...operation.target, host: 'another_server' },
          });
          refused(migrate('inventory'), /TARGET_DEPLOYMENT/);
          writeSettings({
            target: { ...operation.target, profileUuid: '0'.repeat(32) },
          });
          refused(migrate('inventory'), /TARGET_MISMATCH/);
          writeSettings();
          const inventory = migrate('inventory');
          assert.equal(inventory.status, 1, inventory.stderr);
          assert.ok(JSON.parse(inventory.stdout).blocking.ENTRY_ID_MISSING);
          assert.equal(
            statSync(path.join(ops, 'migration.key')).mode & 0o777,
            0o600,
          );
          await setTtl(false);
          refused(migrate('plan', newManifest), /OPERATOR_BACKUP/);
          writeFileSync(archive, archiveContents);
          const summary = ok(migrate('plan', newManifest));
          assert.equal(summary.documents, 1);
          refused(
            migrate('apply', newManifest, '--confirm-frozen'),
            /MANIFEST_BINDING/,
          );
          writeSettings({ manifestSha256: summary.sha256 });
          appendFileSync(archive, 'tampered');
          refused(
            migrate('apply', newManifest, '--confirm-frozen'),
            /RECOVERY_ARCHIVE_MISMATCH/,
          );
          assert.equal(
            (
              await operatorDb
                .collection('psychologists')
                .findOne({ _id: psychologist })
            ).clients[0].clientEntryId,
            undefined,
          );
          writeFileSync(archive, archiveContents);
          assert.equal(
            ok(migrate('apply', newManifest, '--confirm-frozen')).entryIds,
            1,
          );
          assert.equal(
            ok(migrate('verify', newManifest, newReceipt)).verified,
            true,
          );
          assert.equal(
            ok(migrate('apply', newManifest, '--confirm-frozen')).entryIds,
            0,
          );
          await createCourseIndexes(operatorDb);
          assert.deepEqual(
            ok(migrate('finalize', newReceipt, '--confirm-frozen')),
            { schemaVersion: 1, published: true },
          );
          assert.deepEqual(
            ok(migrate('finalize', newReceipt, '--confirm-frozen')),
            { schemaVersion: 1, published: false },
          );
        },
      );
      await t.test(
        'ordinary deployment serves existing clients, requests and sessions before manual cutover',
        async () => {
          const people = db.collection('users');
          const profiles = db.collection('psychologists');
          const requests = db.collection('therapyrequests');
          await people.insertMany([
            {
              _id: therapist,
              name: 'Legacy therapist',
              roles: ['psychologist'],
            },
            { _id: patient, name: 'Legacy patient', roles: ['user'] },
          ]);
          await profiles.insertOne({
            _id: profile,
            user: therapist,
            clients: [],
          });
          await requests.insertOne({
            _id: pending,
            user: patient,
            psychologist: profile,
            accepted: false,
            name: 'Legacy request',
            contacts: [],
          });
          const jwt = new JwtService({ secret: env.JWT_SECRET });
          await boot(runtimeEnv(), prod, async (base) => {
            const token = jwt.sign({ userId: String(therapist) });
            const call = async (method, route, code, body, access = token) => {
              const response = await fetch(base + route, {
                method,
                headers: {
                  Authorization: 'Bearer ' + access,
                  'Content-Type': 'application/json',
                },
                body: body && JSON.stringify(body),
              });
              const result = await response.json();
              assert.equal(
                response.status,
                code,
                route + ' ' + JSON.stringify(result),
              );
              return result;
            };
            assert.equal(
              (await call('GET', '/therapy-requests/psychologist/me', 200))[0]
                ._id,
              String(pending),
            );
            assert.equal(
              await call(
                'POST',
                '/therapy-requests/' + pending + '/accept',
                201,
                {},
              ),
              true,
            );
            const cards = await call('GET', '/psychologists/me/clients', 200);
            assert.equal(cards[0].user._id, String(patient));
            assert.equal(cards[0].therapyRequest._id, String(pending));
            assert.equal(cards[0].clientEntryId, undefined);
            const requestRoute = '/therapy-requests/' + pending;
            const adminToken = jwt.sign({ userId: String(admin) });
            const linked = [
              ['PUT', requestRoute, { psychologist: String(assigned) }, token],
              ['DELETE', requestRoute, undefined, adminToken],
              ['DELETE', '/users/' + patient, undefined, adminToken],
              ['DELETE', '/psychologists/' + profile, undefined, adminToken],
              [
                'DELETE',
                '/psychologists/me/delete-client/' + patient,
                undefined,
                token,
              ],
            ];
            for (const [method, route, body, access] of linked) {
              const rejected = await call(method, route, 409, body, access);
              assert.equal(rejected.code, 'COURSE_PROTECTED');
            }
            const racingClient = id();
            await people.insertOne({ _id: racingClient, roles: ['user'] });
            const headers = { Authorization: 'Bearer ' + adminToken };
            const [added, deleted] = await Promise.all([
              fetch(
                base +
                  '/psychologists/' +
                  profile +
                  '/add-client/' +
                  racingClient,
                {
                  method: 'POST',
                  headers,
                },
              ),
              fetch(base + '/users/' + racingClient, {
                method: 'DELETE',
                headers,
              }),
            ]);
            assert.equal(added.status, 201);
            const retained = await added.json();
            assert.equal(deleted.status, retained ? 409 : 200);
            await deleted.text();
            assert.equal(
              !!(await people.findOne({ _id: racingClient })),
              retained,
            );
            if (retained)
              assert.equal(
                await call(
                  'DELETE',
                  '/psychologists/me/delete-client/' + racingClient,
                  200,
                ),
                true,
              );
            const disposable = id();
            await requests.insertOne({
              _id: disposable,
              user: submitter,
              psychologist: profile,
              accepted: false,
            });
            const disposableRoute = '/therapy-requests/' + disposable;
            assert.equal(
              (
                await call('PUT', disposableRoute, 200, {
                  psychologist: String(assigned),
                })
              ).psychologist._id,
              String(assigned),
            );
            assert.equal(
              await call('DELETE', disposableRoute, 200, undefined, adminToken),
              true,
            );
            await call('PUT', '/psychologists/me/edit-client/' + patient, 200, {
              descr: 'Legacy edit',
            });
            const session = await call('POST', '/therapy-sessions/me', 201, {
              psychologist: 'me',
              client: String(patient),
              duration: 50,
              price: { currency: 'gel', value: 100 },
            });
            assert.equal(session.therapyRequest, String(pending));
            assert.equal(session.clientEntryId, undefined);
            await call('PUT', '/therapy-sessions/' + session._id, 200, {
              therapyRequest: String(pending),
              descr: 'Legacy session edit',
            });
            const blocked = await call(
              'POST',
              '/therapy-requests/' + pending + '/archive',
              409,
              {
                expectedVersion: '0'.repeat(64),
              },
            );
            assert.equal(blocked.code, 'COURSE_MIGRATION_REQUIRED');
          });
          assert.equal(await registry.findOne(marker), null);
          assert.equal(
            String((await requests.findOne({ _id: pending })).psychologist),
            String(profile),
          );
          assert.equal(
            (await profiles.findOne({ _id: profile })).clients[0].descr,
            'Legacy edit',
          );
          assert.ok(
            !(await profiles.indexes()).some((index) =>
              index.name.startsWith('course_'),
            ),
          );
        },
      );
      await t.test(
        'A verifies cutover, publishes the version, serves three admin deletes and restarts',
        async () => {
          ok(cli('plan', manifest));
          env.COURSE_MANIFEST_SHA256 = createHash('sha256')
            .update(readFileSync(manifest))
            .digest('hex');
          ok(cli('apply', manifest, '--confirm-frozen'));
          denied(runtimeEnv(), /COURSE_SCHEMA_INCOMPLETE/);
          assert.match(deployProbe().stderr, /^COURSE_SCHEMA_MISSING$/m);
          await setTtl(true);
          assert.match(
            cli('verify', manifest, receiptFile).stderr,
            /^COURSE_TTL_FENCE$/m,
          );
          await setTtl(false);
          ok(cli('verify', manifest, receiptFile));
          assert.deepEqual(ok(cli('apply', manifest, '--confirm-frozen')), {
            entryIds: 0,
            reverseLinks: 0,
          });
          assert.match(
            cli('finalize', receiptFile, '--confirm-frozen').stderr,
            /COURSE_INDEX_INVALID/,
          );
          assert.equal(await registry.findOne(marker), null);
          await createCourseIndexes(db);
          await setTtl(true);
          assert.match(
            cli('finalize', receiptFile, '--confirm-frozen').stderr,
            /^COURSE_TTL_FENCE$/m,
          );
          assert.equal(await registry.findOne(marker), null);
          await setTtl(false);
          const userBefore = await db
            .collection('users')
            .findOne({ _id: admin });
          await db
            .collection('users')
            .updateOne({ _id: admin }, { $set: { afterVerify: true } });
          assert.match(
            cli('finalize', receiptFile, '--confirm-frozen').stderr,
            /COURSE_VERIFIED_DATA_DRIFT/,
          );
          assert.equal(await registry.findOne(marker), null);
          await db.collection('users').replaceOne({ _id: admin }, userBefore);

          const changedEnv = {
            ...env,
            COURSE_EXPECT_PROFILE_UUID: id().toHexString().padStart(32, '0'),
          };
          assert.match(
            run(
              [
                path.join(candidate, 'psychologists/course-migration-cli.js'),
                'finalize',
                receiptFile,
                '--confirm-frozen',
              ],
              changedEnv,
            ).stderr,
            /TARGET_MISMATCH/,
          );
          const lostAcknowledgement = path.join(dir, 'lost-ack.cjs');
          writeFileSync(
            lostAcknowledgement,
            `
            const { mongo } = require('mongoose');
            const insert = mongo.Collection.prototype.insertOne;
            mongo.Collection.prototype.insertOne = async function (...args) {
              const result = await insert.apply(this, args);
              if (this.collectionName === 'schemaMigrations') throw new Error('lost acknowledgement');
              return result;
            };
          `,
          );
          assert.deepEqual(
            ok(
              run([
                '-r',
                lostAcknowledgement,
                path.join(candidate, 'psychologists/course-migration-cli.js'),
                'finalize',
                receiptFile,
                '--confirm-frozen',
              ]),
            ),
            { schemaVersion: 1, published: false },
          );
          const completed = await registry.findOne(marker);
          assert.equal(completed.version, 1);
          assert.equal(deployProbe().status, 0);
          await setTtl(true);
          assert.deepEqual(
            ok(cli('finalize', receiptFile, '--confirm-frozen')),
            {
              schemaVersion: 1,
              published: false,
            },
          );
          await setTtl(false);
          assert.deepEqual(await registry.findOne(marker), completed);
          await registry.updateOne(marker, { $set: { version: 2 } });
          assert.match(deployProbe().stderr, /^COURSE_SCHEMA_UNSUPPORTED$/m);
          assert.match(
            cli('finalize', receiptFile, '--confirm-frozen').stderr,
            /COURSE_SCHEMA_CONFLICT/,
          );
          assert.equal((await registry.findOne(marker)).version, 2);
          await registry.replaceOne(marker, completed);
          const token = new JwtService({ secret: env.JWT_SECRET }).sign({
            userId: admin.toString(),
          });
          await boot(runtimeEnv(), prod, async (base) => {
            const therapistToken = new JwtService({
              secret: env.JWT_SECRET,
            }).sign({ userId: String(therapist) });
            const response = await fetch(base + '/psychologists/me/clients', {
              headers: { Authorization: 'Bearer ' + therapistToken },
            });
            assert.equal(response.status, 200);
            const [card] = await response.json();
            assert.match(card.clientEntryId, /^[a-f0-9]{24}$/);
            assert.equal(card.therapyRequest.clientEntryId, card.clientEntryId);
            assert.deepEqual(card.allowedActions, ['archive']);
            for (const route of [
              '/users/' + submitter,
              '/users/' + ownerUser,
              '/psychologists/' + assigned,
            ]) {
              const response = await fetch(base + route, {
                method: 'DELETE',
                headers: { Authorization: 'Bearer ' + token },
              });
              assert.equal(response.status, 200, route.split('/')[1]);
              assert.notEqual(await response.text(), 'false');
            }
          });
          assert.equal(
            await db.collection('users').findOne({ _id: ownerUser }),
            null,
          );
          assert.equal(
            await db.collection('psychologists').findOne({ _id: assigned }),
            null,
          );
          assert.equal(ok(cli('ready', receiptFile)).ready, true);
          await boot(runtimeEnv());
        },
      );
      await t.test(
        'B changes the compiled tool, rejects the old manifest and uses the same database version',
        async () => {
          const tool = path.join(
            candidate,
            'psychologists/course-migration.js',
          );
          const proof = JSON.parse(JSON.parse(readFileSync(receiptFile)).data);
          assert.equal(proof.origin, 'offline-cutover');
          appendFileSync(tool, '\n// compatible release B compiler output\n');
          const b = run([
            '-p',
            'require(' + JSON.stringify(tool) + ').toolVersion',
          ]);
          assert.equal(b.status, 0);
          assert.notEqual(b.stdout.trim(), proof.toolVersion);
          for (const args of [
            ['apply', manifest, '--confirm-frozen'],
            ['verify', manifest, path.join(dir, 'unexpected')],
          ]) {
            const result = cli(...args);
            assert.equal(result.status, 1);
            assert.match(result.stderr, /^TOOL_VERSION$/m);
          }
          await boot(runtimeEnv());
        },
      );
      await t.test(
        'production denies missing, invalid, unsupported or unreadable version before opening listeners',
        async () => {
          denied(runtimeEnv({ NODE_ENV: 'dev' }), /COURSE_LAUNCH_MODE/);
          denied(runtimeEnv(), /COURSE_LAUNCH_MODE/, development);
          denied(runtimeEnv({ NODE_ENV: 'dev' }), /COURSE_LAUNCH_MODE/, [
            ...prod,
            ...development,
          ]);
          denied(
            runtimeEnv({ MONGO_DBNAME: wrong.databaseName }),
            /COURSE_SCHEMA_MISSING/,
          );
          denied(
            runtimeEnv({ MONGO_URL: 'mongodb://127.0.0.1:' + (await port()) }),
            /COURSE_SCHEMA_UNAVAILABLE/,
          );
          const completed = await registry.findOne(marker);
          for (const [delta, error] of [
            [{ version: 0 }, /COURSE_SCHEMA_UNSUPPORTED/],
            [{ version: 2 }, /COURSE_SCHEMA_UNSUPPORTED/],
            [{ version: '1' }, /COURSE_SCHEMA_INVALID/],
            [{ completedAt: null }, /COURSE_SCHEMA_INVALID/],
            [{ evidenceSha256: '' }, /COURSE_SCHEMA_INVALID/],
          ]) {
            const invalid = { ...completed, ...delta };
            await registry.replaceOne(marker, invalid);
            denied(runtimeEnv(), error);
            assert.deepEqual(await registry.findOne(marker), invalid);
          }
          await registry.replaceOne(marker, completed);
        },
      );
      await t.test(
        'production refuses archived request state without a schema version or course IDs',
        async () => {
          for (const name of [
            'psychologists',
            'users',
            'therapysessions',
            'therapyrequests',
          ])
            await incomplete.createCollection(name);
          const user = id();
          const psychologist = id();
          const request = id();
          await incomplete.collection('users').insertOne({ _id: user });
          await incomplete.collection('psychologists').insertOne({
            _id: psychologist,
            user,
            clients: [],
          });
          const archived = {
            _id: request,
            psychologist,
            accepted: false,
            status: 'archived',
            courseRevision: 1,
            lastTransition: { action: 'archive' },
            history: [{ action: 'archive' }],
          };
          const requests = incomplete.collection('therapyrequests');
          await requests.insertOne(archived);
          denied(
            runtimeEnv({ MONGO_DBNAME: incomplete.databaseName }),
            /COURSE_SCHEMA_INCOMPLETE/,
          );
          assert.deepEqual(await requests.findOne({ _id: request }), archived);
        },
      );
      await t.test(
        'development starts on a new isolated standalone and checks its populated schema on restart',
        async () => {
          const dev = runtimeEnv({
            NODE_ENV: 'dev',
            MONGO_DBNAME: local.databaseName,
          });
          denied(
            { ...dev, MONGO_DBNAME: 'domData' },
            /LOCAL_TARGET/,
            development,
          );
          denied(
            { ...dev, MONGO_URL: 'mongodb://production.invalid:27017' },
            /LOCAL_TARGET/,
            development,
          );
          await boot(dev, development);
          await boot(dev, []);
          const unlinked = { _id: id(), psychologist: id(), accepted: true };
          const requests = local.collection('therapyrequests');
          await requests.insertOne(unlinked);
          denied(dev, /UNATTESTED_HISTORICAL_CASE/, development);
          await requests.deleteOne({ _id: unlinked._id });
          await local
            .collection('psychologists')
            .insertOne({ user: admin, clients: [{ user: admin }] });
          denied(dev, /ENTRY_ID_MISSING/, development);
        },
      );
      await t.test(
        'fresh installation binds its independently provisioned empty anchor and rejects foreign or occupied namespaces',
        async () => {
          for (const d of [fresh, wrong])
            await d.createCollection('psychologists');
          const pathFresh = path.join(dir, 'fresh-receipt');
          env = {
            ...env,
            COURSE_EXPECT_PROFILE_UUID: await uuid(fresh),
            COURSE_EXPECT_DB: fresh.databaseName,
            COURSE_PREPARE_DB: fresh.databaseName,
            MONGO_DBNAME: fresh.databaseName,
          };
          const init = () =>
            cli('init-fresh', pathFresh, '--confirm-empty-frozen');
          const targetEnv = env;
          env = {
            ...env,
            COURSE_EXPECT_DB: wrong.databaseName,
            COURSE_PREPARE_DB: wrong.databaseName,
          };
          assert.match(init().stderr, /FRESH_TARGET/);
          assert.equal((await wrong.listCollections().toArray()).length, 1);
          env = { ...env, COURSE_EXPECT_PROFILE_UUID: await uuid(wrong) };
          const occupied = await wrong
            .collection('psychologists')
            .insertOne({});
          assert.match(init().stderr, /FRESH_TARGET/);
          await wrong
            .collection('psychologists')
            .deleteOne({ _id: occupied.insertedId });
          await wrong.createCollection('unrelated');
          assert.match(init().stderr, /FRESH_TARGET/);
          env = targetEnv;
          denied(runtimeEnv(), /COURSE_SCHEMA_MISSING/);
          assert.equal(ok(init()).origin, 'fresh-install');
          const proof = JSON.parse(JSON.parse(readFileSync(pathFresh)).data);
          assert.equal(proof.origin, 'fresh-install');
          assert.ok(!('backup' in proof.target));
          denied(runtimeEnv(), /COURSE_SCHEMA_MISSING/);
          await createCourseIndexes(fresh);
          assert.deepEqual(ok(cli('finalize', pathFresh, '--confirm-frozen')), {
            schemaVersion: 1,
            published: true,
          });
          await boot(runtimeEnv());
          await boot(runtimeEnv({ NODE_ENV: 'dev' }), development);

          // Simulate a previously issued, authenticated proof without the new
          // completion fingerprint. Adoption still verifies the live target.
          const legacy = path.join(dir, 'legacy-receipt');
          delete proof.verifiedContent;
          const data = JSON.stringify(proof);
          writeFileSync(
            legacy,
            JSON.stringify({
              data,
              mac: createHmac('sha256', env.COURSE_MIGRATION_KEY)
                .update(data)
                .digest('hex'),
            }),
          );
          await fresh.collection('schemaMigrations').deleteOne(marker);
          assert.match(
            cli('finalize', legacy, '--confirm-frozen').stderr,
            /COURSE_VERIFICATION_BINDING/,
          );
          assert.deepEqual(
            ok(cli('adopt-prepared', legacy, '--confirm-frozen')),
            {
              schemaVersion: 1,
              published: true,
            },
          );
          await boot(runtimeEnv());
          await fresh.collection('users').drop();
          await fresh.createCollection('users');
          assert.match(cli('ready', pathFresh).stderr, /TARGET_MISMATCH/);
        },
      );
    } finally {
      try {
        for (const d of [db, fresh, local, wrong, incomplete, operatorDb])
          await d.dropDatabase();
      } finally {
        try {
          await setTtl(previousTtl);
        } finally {
          await client.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  },
);
