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
  rmSync,
} = require('node:fs');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { mongo } = require('mongoose');
const { JwtService } = require('@nestjs/jwt');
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
    const suffix = id().toHexString();
    const db = client.db('course_startup_' + suffix),
      fresh = client.db('dom_course_dev_' + id().toHexString()),
      local = client.db('dom_course_dev_' + suffix),
      wrong = client.db('course_wrong_' + suffix);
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
        assigned = id();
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
        COURSE_LAUNCH_MODE: 'prepared',
        MONGO_URL: uri,
        MONGO_DBNAME: db.databaseName,
        COURSE_MIGRATION_KEY: randomBytes(32).toString('hex'),
        COURSE_READY_FILE: receiptFile,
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
      function ok(r) {
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout);
      }
      const prod = ['--course-production'];
      function denied(config, pattern, args = prod) {
        const r = run([main, ...args], config);
        assert.equal(r.status, 1, r.stderr);
        assert.match(r.stderr, pattern);
        assert.doesNotMatch(r.stdout, /Nest application successfully started/);
      }
      // Bind test listeners to loopback, including Socket.IO's separate server.
      const preload = path.join(dir, 'loopback.cjs');
      writeFileSync(
        preload,
        "const n=require('node:net'),listen=n.Server.prototype.listen;n.Server.prototype.listen=function(...a){if(typeof a[0]==='number'||typeof a[0]==='string'&&/^\\d+$/.test(a[0])){if(typeof a[1]==='string')a[1]='127.0.0.1';else a.splice(1,0,'127.0.0.1')}return listen.apply(this,a)}",
      );
      async function boot(config, args = prod, business) {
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
      }
      await t.test(
        'A verifies cutover, serves three admin deletes and restarts',
        async () => {
          ok(cli('plan', manifest));
          env.COURSE_MANIFEST_SHA256 = createHash('sha256')
            .update(readFileSync(manifest))
            .digest('hex');
          ok(cli('apply', manifest, '--confirm-frozen'));
          ok(cli('verify', manifest, receiptFile));
          assert.deepEqual(ok(cli('apply', manifest, '--confirm-frozen')), {
            entryIds: 0,
            reverseLinks: 0,
          });
          const token = new JwtService({ secret: env.JWT_SECRET }).sign({
            userId: admin.toString(),
          });
          await boot(env, prod, async (base) => {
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
          await boot(env);
        },
      );
      await t.test(
        'B changes the compiled tool, rejects the old manifest and serves the same signed receipt',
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
            assert.match(result.stderr, /CATALOG_DRIFT|TOOL_VERSION/);
          }
          await boot(env);
        },
      );
      await t.test(
        'production denies missing config or receipt, wrong target, forged proof and unsupported schema',
        async () => {
          denied(
            { ...env, COURSE_MIGRATION_KEY: '' },
            /CONFIG_COURSE_MIGRATION_KEY/,
          );
          denied(
            { ...env, COURSE_READY_FILE: path.join(dir, 'absent') },
            /COURSE_PREPARATION_FAILED/,
          );
          denied({ ...env, COURSE_LAUNCH_MODE: '' }, /COURSE_LAUNCH_MODE/);
          denied(
            {
              ...env,
              NODE_ENV: 'dev',
              COURSE_LAUNCH_MODE: 'local-development',
            },
            /COURSE_LAUNCH_MODE/,
          );
          denied({ ...env, COURSE_EXPECT_HOST: 'wrong' }, /TARGET_/);
          denied(
            { ...env, MONGO_DBNAME: wrong.databaseName },
            /TARGET_DATABASE/,
          );
          const envelope = JSON.parse(readFileSync(receiptFile)),
            orig = JSON.parse(envelope.data);
          const bad = path.join(dir, 'invalid');
          const check = (value, error) => {
            writeFileSync(bad, JSON.stringify(value));
            denied({ ...env, COURSE_READY_FILE: bad }, error);
          };
          check({ ...envelope, mac: '0'.repeat(64) }, /INTEGRITY/);
          check({ data: envelope.data }, /INTEGRITY/);
          for (const delta of [
            { schemaVersion: 0 },
            { schemaVersion: 2 },
            { formatVersion: 2 },
            { target: { ...orig.target, database: wrong.databaseName } },
            { target: { ...orig.target, profileUuid: 'wrong' } },
            { catalog: { ...orig.catalog, users: 'wrong' } },
          ]) {
            const data = JSON.stringify({ ...orig, ...delta });
            check({ ...envelope, data }, /INTEGRITY/);
            check(
              {
                data,
                mac: createHmac('sha256', env.COURSE_MIGRATION_KEY)
                  .update(data)
                  .digest('hex'),
              },
              /READINESS_VERSION|TARGET_MISMATCH/,
            );
          }
          await db
            .collection('psychologists')
            .updateOne({ _id: owner }, { $push: { clients: { user: admin } } });
          denied(env, /ENTRY_ID_MISSING/);
        },
      );
      await t.test(
        'development starts on a new isolated standalone and checks its populated schema on restart',
        async () => {
          const dev = {
            ...env,
            NODE_ENV: 'dev',
            COURSE_LAUNCH_MODE: 'local-development',
            MONGO_DBNAME: local.databaseName,
          };
          for (const k of Object.keys(dev))
            if (k.startsWith('COURSE_') && k !== 'COURSE_LAUNCH_MODE')
              delete dev[k];
          denied({ ...dev, MONGO_DBNAME: 'domData' }, /LOCAL_TARGET/, []);
          denied(
            { ...dev, MONGO_URL: 'mongodb://production.invalid:27017' },
            /LOCAL_TARGET/,
            [],
          );
          await boot(dev, []);
          await boot(dev, []);
          await local
            .collection('psychologists')
            .insertOne({ user: admin, clients: [{ user: admin }] });
          denied(dev, /ENTRY_ID_MISSING/, []);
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
            COURSE_READY_FILE: pathFresh,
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
          denied(env, /COURSE_PREPARATION_FAILED/);
          assert.equal(ok(init()).origin, 'fresh-install');
          const proof = JSON.parse(JSON.parse(readFileSync(pathFresh)).data);
          assert.equal(proof.origin, 'fresh-install');
          assert.ok(!('backup' in proof.target));
          await boot(env);
          await boot(
            {
              ...env,
              NODE_ENV: 'dev',
              COURSE_LAUNCH_MODE: 'local-development',
            },
            [],
          );
          await fresh.collection('users').drop();
          await fresh.createCollection('users');
          denied(env, /TARGET_MISMATCH/);
        },
      );
    } finally {
      try {
        for (const d of [db, fresh, local, wrong]) await d.dropDatabase();
      } finally {
        await client.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  },
);
