const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const {
  run,
  base,
  portOpen,
  request,
  withCleanup,
} = require('./local-domdata-process.cjs');
const { createLocalUsers } = require('./local-domdata-users.cjs');
const { UsersService } = require('../../dist/users/users.service');
const { User, userSchema } = require('../../dist/users/schemas/user.schema');
const { Role } = require('../../dist/roles/enums/roles.enum');
const {
  domain,
} = require('../../dist/psychologists/course-migration-snapshot');
const id = () => new mongoose.Types.ObjectId();

async function login(env, login, password) {
  const r = await request(base + '/auth/login/user', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      apiClient: {
        name: env.WEB_CLIENT_NAME,
        password: env.WEB_CLIENT_PASSWORD,
      },
      user: { login, password },
    }),
  });
  assert.equal(r.status, 200);
  const { auth_token } = await r.json();
  assert(auth_token);
  return { authorization: 'Bearer ' + auth_token };
}
async function history({ env, db, passwords }, users) {
  const service = new UsersService(users);
  const [owner, other] = await Promise.all(
    ['owner', 'other'].map((login, i) =>
      service.create({
        name: login,
        login,
        password: passwords[i],
        roles: [Role.Psychologist],
      }),
    ),
  );
  const customer = await db
    .collection('users')
    .findOne({ login: 'local-user' });
  const entry = id().toHexString(),
    profile = id(),
    requestId = id();
  const event = {
    action: 'archive',
    at: new Date().toISOString(),
    by: String(owner._id),
    comment: String(id()),
  };
  const old = {
    _id: id(),
    accepted: true,
    psychologist: profile,
    name: 'historical',
  };
  await db.collection('psychologists').insertMany([
    {
      _id: profile,
      user: owner._id,
      clients: [
        {
          clientEntryId: entry,
          user: customer._id,
          therapyRequest: requestId,
          descr: '',
        },
      ],
    },
    { _id: id(), user: other._id, clients: [] },
  ]);
  await db.collection('therapyrequests').insertMany([
    old,
    {
      _id: requestId,
      user: customer._id,
      psychologist: profile,
      clientEntryId: entry,
      accepted: true,
      courseRevision: 1,
      status: 'archived',
      history: [
        { ...event, at: new Date(event.at), inputVersion: 'synthetic' },
      ],
    },
  ]);
  return async () => {
    for (const [name, index, status] of [
      ['owner', 0, 200],
      ['other', 1, 404],
      ['local-user', 1, 403],
    ]) {
      const headers = await login(env, name, passwords[index]);
      const result = await request(
        base + '/psychologists/me/clients/' + entry,
        {
          headers,
        },
      );
      assert.equal(result.status, status);
      const body = await result.json();
      if (status === 200) {
        assert(!('caseCode' in body));
        assert.deepEqual(body.history, [event]);
      } else assert(!JSON.stringify(body).includes(event.comment));
    }
    assert.deepEqual(
      await db.collection('therapyrequests').findOne({ _id: old._id }),
      old,
    );
    assert.equal(await db.collection('therapyrequests').countDocuments(), 2);
  };
}
async function timeout(env) {
  // An isolated upstream on 27018 makes the production allowlist testable unchanged.
  require('ts-node/register/transpile-only');
  const {
    registrationTcpProxy,
  } = require('../../test/applications-inbox-tcp-proxy.ts');
  await run(env, { code: 'COURSE_SCHEMA_UNAVAILABLE', phase: 'network' });
  const proxy = await registrationTcpProxy(27018, 27017);
  await withCleanup(
    async () => {
      await Promise.all([
        proxy.arm(
          (c) =>
            c.find === 'schemaMigrations' &&
            c.filter?._id === 'therapy-course-identity',
          true,
        ),
        run(env, { code: 'COURSE_SCHEMA_UNAVAILABLE', phase: 'network' }),
      ]);
      await proxy.release();
    },
    () => proxy.close(),
    async () => assert(!(await portOpen(27017))),
  );
}

async function failures({ env, db, version, marker }) {
  const deny = (code, change = {}, phase = 'input', args) =>
    run({ ...env, ...change }, { code, phase, args });
  for (const name of ['admin', 'local', 'config', ''])
    await deny('COURSE_SCHEMA_DATABASE', { MONGO_DBNAME: name }, 'input', [
      '--course-production',
      '--course-local-development',
    ]);
  await deny('COURSE_SCHEMA_DATABASE', { MONGO_URL: '' });
  await deny('COURSE_LAUNCH_MODE', { NODE_ENV: 'prod' });
  await deny('COURSE_LAUNCH_MODE', {}, 'input', ['--course-production']);
  await deny('LOCAL_TARGET', {}, 'input', []);
  for (const name of ['domdata', 'domData_test', 'domBot'])
    await deny('LOCAL_TARGET', { MONGO_DBNAME: name });
  for (const value of ['', '   ', undefined])
    for (const key of [
      'MONGO_INITDB_ROOT_USERNAME',
      'MONGO_INITDB_ROOT_PASSWORD',
    ])
      await deny('LOCAL_TARGET', { [key]: value });
  for (const uri of [
    'mongodb://production.invalid:27017',
    'mongodb://127.0.0.1:27018',
    'mongodb://localhost:27017/?directConnection=true',
    'mongodb://user@localhost:27017',
  ])
    await deny('LOCAL_TARGET', { MONGO_URL: uri });
  await deny(
    'COURSE_SCHEMA_UNAVAILABLE',
    { MONGO_INITDB_ROOT_PASSWORD: 'invalid-lab-password' },
    'network',
  );
  const versions = db.collection('schemaMigrations');
  const schema = (code) => deny('COURSE_SCHEMA_' + code, {}, 'schema');
  await versions.deleteOne(marker);
  await schema('MISSING');
  const user = id();
  await db.collection('users').insertOne({ _id: user });
  await db.collection('psychologists').insertOne({ user, clients: [] });
  await schema('MISSING');
  await db
    .collection('therapyrequests')
    .insertOne({ clientEntryId: String(id()) });
  await schema('MISSING');
  for (const [v, code] of [
    [2, 'UNSUPPORTED'],
    ['1', 'INVALID'],
  ]) {
    await versions.replaceOne(
      marker,
      { ...version, version: v },
      { upsert: true },
    );
    await schema(code);
  }
  await versions.replaceOne(marker, version);
  for (const name of domain) {
    await db.collection(name).rename('hidden');
    await schema('INCOMPLETE');
    await db.createCollection(name, { viewOn: 'hidden', pipeline: [] });
    await schema('INCOMPLETE');
    await db.dropCollection(name);
    await db.collection('hidden').rename(name);
  }
}
module.exports = async function checks(ctx) {
  const { mode, env, db, host, binding, passwords, version, marker } = ctx;
  if (mode === 'timeout') return timeout(env);
  if (mode === 'checks') return failures(ctx);
  const conn = mongoose.createConnection(env.MONGO_URL, {
    dbName: 'domData',
    user: env.MONGO_INITDB_ROOT_USERNAME,
    pass: env.MONGO_INITDB_ROOT_PASSWORD,
    authSource: 'admin',
    directConnection: true,
    autoCreate: false,
    autoIndex: false,
    serverSelectionTimeoutMS: 5000,
  });
  await withCleanup(
    async () => {
      await conn.asPromise();
      const create = (p) => createLocalUsers(conn, host, binding, p);
      const count = () => db.collection('users').countDocuments();
      for (const bad of ['', 'я'.repeat(37)]) {
        await assert.rejects(
          create([passwords[0], bad]),
          /Invalid local passwords/,
        );
        assert.equal(await count(), 0);
      }
      if (mode === 'partial') {
        const original = UsersService.prototype.create;
        UsersService.prototype.create = function (input) {
          if (input.roles.includes(Role.User)) throw Error('interrupted');
          return original.call(this, input);
        };
        try {
          await assert.rejects(create(passwords), /interrupted/);
        } finally {
          UsersService.prototype.create = original;
        }
        await assert.rejects(create(passwords), /Fresh target mismatch/);
        assert.equal(await count(), 1);
        return;
      }
      await create(passwords);
      await assert.rejects(create(passwords), /Fresh target mismatch/);
      assert.equal(await count(), 2);
      if (mode === 'web' || mode === 'suite')
        await require('./local-domdata-web.cjs')(ctx);
      if (mode === 'web') return;
      if (mode === 'suite') {
        for (const host of ['127.0.0.1', 'localhost'])
          for (const slash of ['', '/']) {
            await run(
              { ...env, MONGO_URL: 'mongodb://' + host + ':27017' + slash },
              {
                business: async () => {
                  for (const [i, name] of [
                    'local-admin',
                    'local-user',
                  ].entries()) {
                    const headers = await login(env, name, passwords[i]);
                    const me = await (
                      await request(base + '/users/me', { headers })
                    ).json();
                    assert.deepEqual(me.roles, [i ? Role.User : Role.Admin]);
                  }
                  assert.equal(await count(), 2);
                },
              },
            );
          }
        console.log('AC4 four exact URIs, AC7 login and restart OK');
      }
      const business = await history(ctx, conn.model(User.name, userSchema));
      const registry = db.collection('schemaMigrations');
      for (const watch of ['start:debug', 'start:dev'])
        for (const host of ['127.0.0.1', 'localhost']) {
          const corrupt = async () => {
            assert.deepEqual(await registry.findOne(marker), version);
            await registry.updateOne(marker, { $set: { version: 'invalid' } });
          };
          await run(
            { ...env, MONGO_URL: 'mongodb://' + host + ':27017' },
            { watch, business, corrupt },
          );
          assert.equal((await registry.findOne(marker)).version, 'invalid');
          await registry.replaceOne(marker, version);
          console.log(
            'AC1/2',
            watch,
            host,
            'restart, scoped history and refusal OK',
          );
        }
    },
    () => conn.close(),
  );
};
