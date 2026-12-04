// Disposable MongoDB instances for the compiled recovery CLI rehearsal.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { mongo } = require('mongoose');

const dist = path.resolve(
  process.env.COURSE_RECOVERY_TEST_DIST || path.join(__dirname, '../../dist'),
);
const cli = path.join(dist, 'psychologists/course-migration-cli.js');
const dockerGate =
  process.env.COURSE_RECOVERY_DOCKER === '1'
    ? false
    : 'Docker recovery gate omitted (run with COURSE_RECOVERY_DOCKER=1)';
const domain = ['psychologists', 'therapyrequests', 'therapysessions', 'users'];
const sha = (file) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function bind(instance, base) {
  const info = await instance.db.listCollections().toArray();
  const uuids = domain.map((n) =>
    info.find((c) => c.name === n).info.uuid.toString('hex'),
  );
  return {
    ...base,
    COURSE_EXPECT_DB: instance.db.databaseName,
    COURSE_PREPARE_DB: instance.db.databaseName,
    COURSE_EXPECT_HOST: instance.host,
    COURSE_EXPECT_PROFILE_UUID: uuids[0],
    COURSE_EXPECT_DOMAIN_UUIDS: uuids.join(','),
    COURSE_PREPARE_MONGO_URL: instance.readerTls,
  };
}
function signed(file, key) {
  const { data, mac } = JSON.parse(fs.readFileSync(file));
  assert.equal(mac, createHmac('sha256', key).update(data).digest('hex'));
  return JSON.parse(data);
}
function rebindEnv(dir, ca, receiptSha256, env, instance, changes = {}) {
  const approval = {
    kind: 'course-rebind-host-v1',
    continuityRecord: 'fixture/volume-attachment',
    receiptSha256,
    host: env.COURSE_EXPECT_HOST,
    database: env.COURSE_EXPECT_DB,
    endpoint: instance.endpoint,
    caSha256: sha(ca),
    ...changes,
  };
  const contents = JSON.stringify(approval);
  const pin = createHash('sha256').update(contents).digest('hex');
  const approvalFile = path.join(dir, pin + '.json');
  fs.writeFileSync(approvalFile, contents);
  return {
    ...env,
    COURSE_REBIND_APPROVAL_FILE: approvalFile,
    COURSE_REBIND_APPROVAL_SHA256: pin,
    COURSE_PREPARE_MONGO_URL: instance.readerUri,
  };
}

// Node runtime warnings go to TAP diagnostics; CLI stderr remains independently assertable.
function fixtureDirectory(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const warnings = path.join(dir, 'node-warnings.log');
  t.after(() => {
    try {
      if (fs.existsSync(warnings))
        t.diagnostic(fs.readFileSync(warnings, 'utf8').trim());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, warnings };
}

function docker(...args) {
  return execFileSync('docker', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
}

function createCa(dir, prefix, name) {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '2',
      '-keyout',
      prefix + '.key',
      '-out',
      prefix + '.pem',
      '-subj',
      '/CN=' + name,
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ],
    { cwd: dir, stdio: 'pipe' },
  );
  return path.join(dir, prefix + '.pem');
}

function createLab(dir) {
  const certs = path.join(dir, 'certs');
  fs.mkdirSync(certs);
  const openssl = (...args) =>
    execFileSync('openssl', args, { cwd: certs, stdio: 'pipe' });
  const ca = createCa(certs, 'ca', 'Course fixture CA');
  openssl(
    'req',
    '-nodes',
    '-newkey',
    'rsa:2048',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
    '-subj',
    '/CN=course-loopback',
  );
  fs.writeFileSync(
    path.join(certs, 'ext'),
    'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n',
  );
  openssl(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    '2',
    '-out',
    'server.crt',
    '-extfile',
    'ext',
  );
  fs.writeFileSync(
    path.join(certs, 'server.pem'),
    Buffer.concat(
      ['server.crt', 'server.key'].map((n) =>
        fs.readFileSync(path.join(certs, n)),
      ),
    ),
  );
  const password = randomBytes(20).toString('hex');
  const dbName = 'course_recovery_test';
  const containers = [],
    clients = [];
  const credentials = (user, host) =>
    'mongodb://' + user + ':' + password + '@' + host;
  async function start(label, previous) {
    const host = 'course-' + label;
    const container = docker(
      'create',
      '--hostname',
      host,
      '-p',
      '127.0.0.1::27017',
      ...(previous ? ['--volumes-from', previous.container] : []),
      'mongo:7.0',
      'mongod',
      '--auth',
      '--bind_ip_all',
      '--tlsMode',
      'allowTLS',
      '--tlsCertificateKeyFile',
      '/tmp/server.pem',
      '--tlsCAFile',
      '/tmp/ca.pem',
      '--tlsAllowConnectionsWithoutCertificates',
      '--setParameter',
      'ttlMonitorEnabled=false',
      '--setParameter',
      'ttlMonitorSleepSecs=1',
    )
      .toString()
      .trim();
    containers.push(container);
    for (const f of ['server.pem', 'ca.pem'])
      docker('cp', path.join(certs, f), container + ':/tmp/' + f);
    docker('start', container);
    const endpoint = docker('port', container, '27017/tcp').toString().trim();
    assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
    const probe = new mongo.MongoClient('mongodb://' + endpoint, {
      serverSelectionTimeoutMS: 20000,
    });
    try {
      await probe.connect();
    } finally {
      await probe.close();
    }
    const adminUri = credentials('manager', endpoint);
    const readerUri = credentials('auditor', endpoint);
    const tls =
      '?tls=true&tlsCAFile=' + encodeURIComponent(ca) + '&authSource=admin';
    if (!previous) {
      // First admin is provisioned through the container-local localhost exception.
      execFileSync(
        'docker',
        ['exec', '-i', container, 'mongosh', '--quiet', 'admin'],
        {
          input:
            'db.createUser(' +
            JSON.stringify({
              user: 'manager',
              pwd: password,
              roles: ['root'],
            }) +
            ')\n',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 20000,
        },
      );
    }
    const client = await mongo.MongoClient.connect(adminUri + '/' + tls);
    clients.push(client);
    if (!previous)
      await client.db('admin').command({
        createUser: 'auditor',
        pwd: password,
        roles: [
          { role: 'read', db: dbName },
          { role: 'read', db: dbName + '_fresh' },
          { role: 'clusterMonitor', db: 'admin' },
        ],
      });
    const config = path.join(dir, label + '-tools.yml');
    fs.writeFileSync(
      config,
      'uri: ' +
        JSON.stringify(
          credentials('manager', '127.0.0.1:27017') + '/?authSource=admin',
        ) +
        '\n',
      { mode: 0o600 },
    );
    docker('cp', config, container + ':/tmp/tools.yml');
    return {
      client,
      container,
      host,
      endpoint,
      adminUri: adminUri + '/' + tls,
      readerUri,
      readerTls: readerUri + '/' + tls,
      db: client.db(dbName),
    };
  }
  return {
    ca,
    dbName,
    start,
    async close() {
      try {
        await Promise.all(clients.map((c) => c.close()));
      } finally {
        for (const id of containers.reverse()) docker('rm', '-fv', id);
      }
    },
  };
}

async function waitForExpiry(db) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (!(await db.collection('ttl_sessions').countDocuments())) return;
    await delay(200);
  }
  assert.fail('MongoDB TTL monitor did not expire the fixture');
}
module.exports = {
  bind,
  cli,
  createCa,
  createLab,
  dist,
  docker,
  dockerGate,
  domain,
  fixtureDirectory,
  rebindEnv,
  sha,
  signed,
  waitForExpiry,
};
