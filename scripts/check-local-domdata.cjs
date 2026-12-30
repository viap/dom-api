// Run only inside the disposable Linux lab described in docs/specs/local-development.md.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { mongo } = require('mongoose');
const { run, withCleanup } = require('./fixtures/local-domdata-process.cjs');
const { createCourseIndexes } = require('./fixtures/course-indexes');
const { domain } = require('../dist/psychologists/course-migration-snapshot');
const {
  readCourseVersion,
} = require('../dist/psychologists/course-schema-version');

const mode = process.argv[2] || 'suite';
const secret = () => randomBytes(24).toString('hex');
const database = 'domData';
const address = 'mongodb://127.0.0.1:27017';
const marker = { _id: 'therapy-course-identity' };

async function main() {
  assert(
    [
      'red',
      'suite',
      'journal',
      'unreadable',
      'unknown',
      'occupied',
      'uuid',
      'ttl',
      'interrupted',
      'partial',
      'timeout',
      'web',
      'watch',
      'checks',
    ].includes(mode),
  );
  assert.equal(process.platform, 'linux');
  assert.equal(process.cwd(), '/api');
  assert(!fs.existsSync('config/.env'));
  assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
  const file = '/run/domdata-lab.json';
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !(stat.mode & 0o077));
  const {
    host: nodeName,
    user,
    password,
  } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(/^ddlab-[a-f0-9]{24}$/.test(nodeName) && user === nodeName.slice(2));
  assert(typeof password === 'string' && password.length >= 32);
  const host = mode === 'timeout' ? nodeName + ':27018' : nodeName;
  const target = mode === 'timeout' ? 'mongodb://127.0.0.1:27018' : address;
  const client = new mongo.MongoClient(target, {
    auth: { username: user, password },
    authSource: 'admin',
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
  });
  const dir = fs.mkdtempSync('/tmp/domdata-');
  await withCleanup(
    async () => {
      const admin = client.db('admin'),
        db = client.db(database);
      const hello = await admin.command({ hello: 1 });
      assert(
        hello.isWritablePrimary && !hello.setName && hello.msg !== 'isdbgrid',
      );
      assert.equal(
        (await admin.command({ hostInfo: 1 })).system.hostname,
        host,
      );
      assert.equal((await db.listCollections().toArray()).length, 0);
      const local = client
        .db('local')
        .collection('application_deletion_journal');
      const journalId = { _id: database };
      const neighbor = client.db('neighbor_test').collection('guard');
      const guard = { _id: secret() };
      await neighbor.insertOne(guard);
      if (mode === 'journal') await local.insertOne(journalId);
      const journalBefore = await local.findOne(journalId);
      const ttl = async () =>
        (await admin.command({ getParameter: 1, ttlMonitorEnabled: 1 }))
          .ttlMonitorEnabled;
      const setTtl = async (enabled) =>
        admin.command({ setParameter: 1, ttlMonitorEnabled: enabled });
      const original = await ttl();
      assert.equal(original, true);
      const checkJournal = async () => {
        assert(mode !== 'unknown', 'unknown history');
        if (mode === 'unreadable') throw Error('journal unreadable');
        assert(!(await local.findOne(journalId)), 'journal exists');
      };
      const catalog = async () =>
        Object.fromEntries(
          (await db.listCollections().toArray()).map((c) => [
            c.name,
            c.info.uuid.toString('hex'),
          ]),
        );
      const env = {
        PATH: process.env.PATH,
        HOME: dir,
        NODE_ENV: 'dev',
        PORT: '3111',
        WEBSOCKET_PORT: '3112',
        MONGO_URL: address,
        MONGO_DBNAME: database,
        MONGO_INITDB_ROOT_USERNAME: user,
        MONGO_INITDB_ROOT_PASSWORD: password,
        JWT_SECRET: secret(),
        BOT_CLIENT_NAME: 'lab-bot',
        BOT_CLIENT_PASSWORD: secret(),
        WEB_CLIENT_NAME: 'lab-web',
        WEB_CLIENT_PASSWORD: secret(),
        CORS_ORIGINS: 'http://localhost:3000-3999',
        PUBLIC_WEB_URL: 'http://127.0.0.1:3113',
        TELEGRAM_BOT_USERNAME: 'developmentbot',
        MEDIA_USAGE_WEB_ORIGINS: 'http://localhost:3113',
        MEDIA_USAGE_API_BASE_URLS: 'http://localhost:3111',
        MEDIA_READ_FALLBACK_DIR: dir,
        APPLICATION_MESSAGING_ENABLED: 'false',
        APPLICATION_ASSIGNMENTS_ENABLED: 'false',
      };
      const passwords = [secret(), secret()];
      let restoreTtl = false;
      await withCleanup(
        async () => {
          if (mode === 'occupied') await db.createCollection('existing');
          if (['journal', 'unknown', 'unreadable'].includes(mode)) {
            await assert.rejects(checkJournal, {
              message: {
                journal: 'journal exists',
                unknown: 'unknown history',
                unreadable: 'journal unreadable',
              }[mode],
            });
            assert.deepEqual(await catalog(), {});
            return;
          }
          await checkJournal();
          const empty = async () =>
            assert.equal(Object.keys(await catalog()).length, 0, 'occupied');
          if (mode === 'occupied') {
            await assert.rejects(empty, /occupied/);
            assert.deepEqual(Object.keys(await catalog()), ['existing']);
            return;
          }
          await empty();
          if (mode === 'suite' || mode === 'checks') {
            await run(env, {
              code: 'COURSE_SCHEMA_MISSING',
              phase: 'schema',
            });
            assert.deepEqual(await catalog(), {});
          }
          await db.createCollection('psychologists');
          const anchor = await catalog();
          const uuid = anchor.psychologists;
          const receipt = dir + '/receipt';
          const cli = (...args) => {
            const r = spawnSync(
              process.execPath,
              ['dist/psychologists/course-migration-cli.js', ...args],
              {
                encoding: 'utf8',
                timeout: 45000,
                env: {
                  PATH: env.PATH,
                  COURSE_MIGRATION_KEY: key,
                  COURSE_EXPECT_HOST: host,
                  COURSE_EXPECT_DB: database,
                  COURSE_PREPARE_DB: database,
                  COURSE_WRITER_LOCK_DIR: dir,
                  COURSE_MIGRATION_RELEASE: 'local-test',
                  COURSE_EXPECT_PROFILE_UUID:
                    mode === 'uuid' ? secret().slice(0, 32) : uuid,
                  COURSE_PREPARE_MONGO_URL:
                    target.replace(
                      '://',
                      '://' + user + ':' + encodeURIComponent(password) + '@',
                    ) + '/?authSource=admin&directConnection=true',
                },
              },
            );
            if (r.status !== 0)
              throw Error(
                'CLI ' +
                  args[0] +
                  ' ' +
                  (r.stderr.match(/^[A-Z_]+$/m)?.[0] || 'failed'),
              );
            return JSON.parse(r.stdout);
          };
          const key = secret();
          if (mode !== 'ttl') {
            restoreTtl = true;
            await setTtl(false);
          }
          const initialize = async () => {
            await checkJournal();
            assert.equal(await ttl(), false, 'TTL not fenced');
            assert.deepEqual(await catalog(), anchor);
            assert.equal(
              cli('init-fresh', receipt, '--confirm-empty-frozen').origin,
              'fresh-install',
            );
          };
          if (['uuid', 'ttl'].includes(mode)) {
            await assert.rejects(
              initialize,
              mode === 'uuid' ? /FRESH_TARGET/ : /TTL not fenced/,
            );
            assert.deepEqual(await catalog(), anchor);
            assert(!fs.existsSync(receipt));
            return;
          }
          await initialize();
          cli('ready', receipt);
          const binding = await catalog();
          assert.deepEqual(Object.keys(binding).sort(), [...domain].sort());
          await createCourseIndexes(db);
          if (mode === 'interrupted') {
            assert.equal(await readCourseVersion(db), null);
            assert.deepEqual(await catalog(), binding);
            assert.equal(await db.collection('users').countDocuments(), 0);
            return;
          }
          assert.equal(
            cli('finalize', receipt, '--confirm-frozen').published,
            true,
          );
          const version = await readCourseVersion(db);
          assert.equal(version.version, 1);
          if (mode === 'red') {
            const r = spawnSync(
              process.execPath,
              ['dist/main.js', '--course-local-development'],
              { env, encoding: 'utf8', timeout: 15000 },
            );
            assert(
              r.status === 1 && /^LOCAL_TARGET$/m.test(r.stderr),
              'expected baseline refusal',
            );
            console.log('baseline authenticated v1: LOCAL_TARGET');
            return;
          }
          await require('./fixtures/local-domdata-checks.cjs')({
            db,
            env,
            mode,
            dir,
            passwords,
            version,
            marker,
            binding,
            host,
          });
        },
        async () => {
          if (restoreTtl) await setTtl(original);
        },
        async () => assert.equal(await ttl(), original),
        async () =>
          assert.deepEqual(await local.findOne(journalId), journalBefore),
        async () =>
          assert.deepEqual(await neighbor.find({}).toArray(), [guard]),
      );
      console.log('TTL restored, journal and neighbor unchanged');
    },
    () => client.close(),
    () => fs.rmSync(dir, { recursive: true, force: true }),
  );
}

// Report each failure in order, without assertion operands, driver messages or secrets.
function report(error) {
  if (error instanceof AggregateError && error.errors.length) {
    for (const item of error.errors) report(item);
    return;
  }
  const frames =
    typeof error?.stack === 'string'
      ? error.stack
          .split('\n')
          .flatMap(
            (line) =>
              line.match(
                /\b(?:check-local-domdata|local-domdata-[a-z-]+)\.cjs:\d+:\d+\)?$/,
              )?.[0] ?? [],
          )
          .slice(0, 6)
      : [];
  const code = error instanceof Error ? error.code || error.name : 'NonError';
  console.error('FAIL', mode, code, ...frames);
}
main()
  .then(() => console.log('PASS', mode))
  .catch((error) => {
    process.exitCode = 1;
    report(error);
  });
