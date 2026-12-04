const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');

test('remote preflight rejects missing, foreign and symlinked interlocks before installation changes', () => {
  const yml = fs.readFileSync(
    path.join(root, '.github/workflows/deployment.yml'),
    'utf8',
  );
  const start = yml.indexOf('            marker=');
  assert.ok(start > yml.indexOf('Remote | Preflight and backup'));
  const mkdir = yml.indexOf('mkdir -p "$REMOTE_TARGET"');
  assert.ok(start < mkdir && mkdir < yml.indexOf('Deploy to server'));
  const gate = yml.slice(start, yml.indexOf('\n', mkdir));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-preflight-'));
  try {
    const target = path.join(dir, 'release'),
      marker = target + '.course-cutover';
    const preflight = yml.slice(start, yml.indexOf('\n          host:', start));
    const check = (script = gate) =>
      spawnSync('bash', ['-ec', script], {
        env: {
          PATH: process.env.PATH,
          REMOTE_TARGET: target,
          REMOTE_UPLOADS_PATH: path.join(dir, 'media'),
        },
        encoding: 'utf8',
      }).status;
    for (const variant of ['missing', 'foreign', 'link']) {
      if (variant === 'foreign')
        fs.writeFileSync(marker, 'course-schema-v1 /another/app\n');
      if (variant === 'link') {
        fs.unlinkSync(marker);
        fs.writeFileSync(
          path.join(dir, 'other'),
          'course-schema-v1 ' + target + '\n',
        );
        fs.symlinkSync(path.join(dir, 'other'), marker);
      }
      assert.equal(check(preflight), 1);
      assert.equal(fs.existsSync(target), false);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'installed'), 'previous release');
      const listing = fs.readdirSync(dir).sort();
      assert.equal(check(preflight), 1);
      assert.deepEqual(fs.readdirSync(dir).sort(), listing);
      assert.deepEqual(fs.readdirSync(target), ['installed']);
      assert.equal(
        fs.readFileSync(path.join(target, 'installed'), 'utf8'),
        'previous release',
      );
      fs.unlinkSync(path.join(target, 'installed'));
      fs.rmdirSync(target);
    }
    fs.unlinkSync(marker);
    fs.writeFileSync(marker, 'course-schema-v1 ' + target + '\n');
    assert.equal(check(), 0);
    assert.ok(fs.statSync(target).isDirectory());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('course-cutover failure never executes a remote binary rollback', () => {
  const workflow = fs.readFileSync(
    path.join(root, '.github/workflows/deployment.yml'),
    'utf8',
  );
  const job = workflow.slice(workflow.indexOf('\n  rollback:'));
  assert.match(job, /Automatic binary rollback disabled/);
  assert.match(job, /exit 1/);
  assert.doesNotMatch(job, /ssh-action|scripts\/deploy\/rollback|pm2/);
  const script = spawnSync(
    'bash',
    [path.join(root, 'scripts/deploy/rollback.sh')],
    { encoding: 'utf8', env: { PATH: process.env.PATH } },
  );
  assert.equal(script.status, 1);
  assert.match(script.stderr, /Old-binary rollback is disabled/);
});

test('both deployment and manual restart require the external cutover interlock before PM2 or install', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dom-cutover-')),
    target = path.join(dir, 'release');
  try {
    fs.mkdirSync(path.join(target, 'config'), { recursive: true });
    fs.mkdirSync(path.join(target, 'scripts/deploy'), { recursive: true });
    for (const file of ['manual_restart.sh', 'post_sync_start.sh', 'lib.sh'])
      fs.copyFileSync(
        path.join(root, 'scripts/deploy', file),
        path.join(target, 'scripts/deploy', file),
      );
    fs.copyFileSync(path.join(root, '.nvmrc'), path.join(target, '.nvmrc'));
    const names =
      'PORT WEBSOCKET_PORT CORS_ORIGINS PUBLIC_WEB_URL TELEGRAM_BOT_USERNAME APPLICATION_MESSAGING_ENABLED JWT_SECRET BOT_CLIENT_NAME BOT_CLIENT_PASSWORD WEB_CLIENT_NAME WEB_CLIENT_PASSWORD MONGO_URL MONGO_DBNAME MONGO_INITDB_ROOT_USERNAME MONGO_INITDB_ROOT_PASSWORD'.split(
        ' ',
      );
    const env = {
      PATH: process.env.PATH,
      NVM_DIR: path.join(dir, 'no-nvm'),
      REMOTE_TARGET: target,
      REMOTE_UPLOADS_PATH: path.join(dir, 'uploads'),
      ...Object.fromEntries(names.map((k) => [k, 'synthetic'])),
    };
    fs.writeFileSync(path.join(target, 'config/.env'), '# synthetic fixture\n');
    for (const s of ['manual_restart.sh', 'post_sync_start.sh']) {
      const child = spawnSync(
        'bash',
        [path.join(target, 'scripts/deploy', s)],
        { env, encoding: 'utf8' },
      );
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Course cutover interlock missing/);
      assert.ok(!fs.existsSync(env.REMOTE_UPLOADS_PATH));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
