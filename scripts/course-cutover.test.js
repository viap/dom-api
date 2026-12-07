const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');

test('ordinary deployment runs the API without migration settings', () => {
  const workflow = readFileSync(
    join(root, '.github/workflows/deployment.yml'),
    'utf8',
  );
  assert.match(workflow, /push:\s+branches:\s+- master/);
  assert.match(workflow, /npm run test:scripts/);
  assert.match(workflow, /bash scripts\/deploy\/post_sync_start\.sh/);
  assert.doesNotMatch(workflow, /COURSE_|course-cutover|DEPLOY_REVISION/);

  for (const script of ['post_sync_start.sh', 'manual_restart.sh']) {
    const source = readFileSync(join(root, 'scripts/deploy', script), 'utf8');
    assert.doesNotMatch(source, /COURSE_|course-cutover|DEPLOY_REVISION/);
  }
});

test('deployment rollback refuses to restore an incompatible API directory', () => {
  const result = spawnSync('bash', [join(root, 'scripts/deploy/rollback.sh')], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Old-binary rollback is disabled/);

  const workflow = readFileSync(
    join(root, '.github/workflows/deployment.yml'),
    'utf8',
  );
  assert.doesNotMatch(workflow, /gh workflow run deployment\.yml/);
  const rollback = workflow.slice(workflow.indexOf('\n  rollback:\n'));
  assert.match(rollback, /needs\.deploy\.result == 'failure'/);
  assert.doesNotMatch(rollback, /ssh-action|REMOTE_TARGET|rollback\.sh/);
  const command = rollback.match(/\n        run: \|\n([\s\S]+)$/)[1];
  const failure = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Automatic binary rollback disabled/);
});
