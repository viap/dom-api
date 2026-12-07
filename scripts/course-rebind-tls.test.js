const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {
  bind,
  cli,
  createCa,
  createLab,
  docker,
  dockerGate,
  fixtureDirectory,
  rebindEnv,
  sha,
  signed,
} = require('./fixtures/course-recovery-standalone');

test(
  'rebind TLS authenticates the approved endpoint',
  { skip: dockerGate },
  async (t) => {
    const { dir, warnings } = fixtureDirectory(t, 'course-rebind-tls-');
    const lab = createLab(dir);
    t.after(() => lab.close());
    const key = randomBytes(32).toString('hex');
    const source = await lab.start('tls-source');
    const anchor = 'psychologists';
    await source.db.createCollection(anchor);
    const catalog = await source.db.listCollections({ name: anchor }).next();
    const old = path.join(dir, 'original');
    const base = {
      PATH: process.env.PATH,
      COURSE_MIGRATION_KEY: key,
      NODE_REDIRECT_WARNINGS: warnings,
    };
    const init = spawnSync(
      process.execPath,
      [cli, 'init-fresh', old, '--confirm-empty-frozen'],
      {
        env: {
          ...base,
          COURSE_EXPECT_HOST: source.host,
          COURSE_EXPECT_DB: lab.dbName,
          COURSE_PREPARE_DB: lab.dbName,
          COURSE_EXPECT_PROFILE_UUID: catalog.info.uuid.toString('hex'),
          COURSE_PREPARE_MONGO_URL: source.adminUri,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(init.status, 0, init.stderr);
    await source.client.close();
    docker('stop', source.container);
    const peer = await lab.start('tls-target', source);
    const target = await bind(peer, base);
    const untrusted = createCa(dir, 'untrusted', 'Independent fixture CA');
    const traceFile = path.join(dir, 'tls-trace');
    const probe = path.join(
      __dirname,
      'fixtures/course-rebind-tls-observer.js',
    );

    async function attempt({
      endpoint = peer.endpoint,
      ca = lab.ca,
      approval = {},
      overrides = {},
    } = {}) {
      fs.writeFileSync(traceFile, '');
      const output = path.join(dir, randomBytes(12).toString('hex'));
      const env = {
        ...rebindEnv(dir, ca, sha(old), target, peer, {
          endpoint,
          ...approval,
        }),
        COURSE_PREPARE_MONGO_URL: peer.readerUri.replace(
          peer.endpoint,
          endpoint,
        ),
        COURSE_REBIND_CA_FILE: ca,
        COURSE_TEST_TLS_TRACE: traceFile,
        ...overrides,
      };
      const result = await new Promise((resolve, reject) =>
        execFile(
          process.execPath,
          [
            '--dns-result-order=ipv4first',
            '-r',
            probe,
            cli,
            'rebind-host',
            old,
            output,
            '--confirm-frozen',
          ],
          { env, cwd: dir, timeout: 20000 },
          (error, stdout, stderr) => {
            if (error && (error.killed || error.code !== 1))
              return reject(error);
            resolve({ status: error ? 1 : 0, stdout, stderr: stderr.trim() });
          },
        ),
      );
      const trace = fs
        .readFileSync(traceFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(JSON.parse);
      assert.equal(fs.existsSync(output), result.status === 0);
      return { ...result, trace, output };
    }
    function rejected(r, code) {
      assert.equal(r.status, 1, r.stdout);
      assert.equal(r.stderr, code);
    }
    function socketFailure(r, allowed) {
      rejected(r, 'REBIND_ENDPOINT_UNVERIFIED');
      const errors = r.trace.filter((e) => e.event === 'socket-error');
      assert.ok(errors.length > 0, JSON.stringify(r.trace));
      for (const e of errors)
        assert.ok(allowed.includes(e.code), JSON.stringify(e));
      assert.ok(!r.trace.some((e) => e.event === 'handshake'));
      t.diagnostic(
        'Observed socket error: ' +
          [...new Set(errors.map((e) => e.code))].join(', '),
      );
    }
    await t.test(
      'valid CA and hostname complete TLS, authentication and receipt issuance',
      async () => {
        const r = await attempt();
        assert.equal(r.status, 0, r.stderr);
        assert.ok(
          r.trace.some((e) => e.event === 'handshake' && e.authorized === true),
        );
        const prior = signed(old, key);
        delete prior.verifiedContent;
        assert.deepEqual(signed(r.output, key), {
          ...prior,
          target: { ...prior.target, deployment: peer.host },
        });
      },
    );
    await t.test(
      'reachable peer presents a certificate without the approved DNS name',
      async () => {
        // Same IPv4 listener and CA; its sole SAN is IP:127.0.0.1.
        socketFailure(
          await attempt({
            endpoint: peer.endpoint.replace('127.0.0.1', 'localhost'),
          }),
          ['ERR_TLS_CERT_ALTNAME_INVALID'],
        );
      },
    );
    await t.test(
      'approved CA does not trust the issuer of the matching leaf',
      async () => {
        socketFailure(await attempt({ ca: untrusted }), [
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
          'SELF_SIGNED_CERT_IN_CHAIN',
        ]);
      },
    );
    await t.test(
      'incorrect approval digest, CA pin or missing custody record fails before TLS',
      async () => {
        for (const input of [
          { overrides: { COURSE_REBIND_APPROVAL_SHA256: '0'.repeat(64) } },
          { overrides: { COURSE_REBIND_CA_FILE: untrusted } },
          { approval: { continuityRecord: '' } },
        ]) {
          const r = await attempt(input);
          rejected(r, 'REBIND_APPROVAL');
          assert.deepEqual(r.trace, []);
        }
      },
    );
    await t.test(
      'a valid approval for a different receipt fails after authenticated TLS',
      async () => {
        const r = await attempt({
          approval: { receiptSha256: '0'.repeat(64) },
        });
        rejected(r, 'REBIND_PROVENANCE');
        assert.ok(
          r.trace.some((e) => e.event === 'handshake' && e.authorized === true),
        );
      },
    );
    await t.test(
      'MongoDB authentication failure follows an authorized TLS handshake',
      async () => {
        const uri = new URL(peer.readerUri);
        uri.password = 'wrong-fixture-password';
        const r = await attempt({
          overrides: { COURSE_PREPARE_MONGO_URL: uri.toString() },
        });
        rejected(r, 'REBIND_ENDPOINT_UNVERIFIED');
        assert.ok(
          r.trace.some((e) => e.event === 'handshake' && e.authorized === true),
        );
        assert.ok(
          r.trace.some(
            (e) =>
              e.event === 'driver-error' &&
              e.name === 'MongoServerError' &&
              e.code === 18,
          ),
          JSON.stringify(r.trace),
        );
      },
    );
    await t.test(
      'a silent listener times out and a closed port refuses the connection',
      async () => {
        const sockets = new Set();
        const server = require('node:net').createServer((socket) => {
          sockets.add(socket);
          socket.on('error', () => {});
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const endpoint = '127.0.0.1:' + server.address().port;
        try {
          const r = await attempt({ endpoint });
          rejected(r, 'REBIND_ENDPOINT_UNVERIFIED');
          assert.ok(sockets.size > 0);
          assert.ok(
            r.trace.some(
              (e) =>
                e.event === 'driver-error' &&
                e.name === 'MongoServerSelectionError' &&
                e.selectionTimeout,
            ),
            JSON.stringify(r.trace),
          );
          assert.ok(
            !r.trace.some(
              (e) => e.event === 'handshake' || e.event === 'socket-error',
            ),
          );
        } finally {
          for (const socket of sockets) socket.destroy();
          await new Promise((resolve) => server.close(resolve));
        }
        socketFailure(await attempt({ endpoint }), ['ECONNREFUSED']);
      },
    );
  },
);
