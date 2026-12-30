const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');

const WebSocket = require('ws');
const flag = '--course-local-development';
const base = 'http://127.0.0.1:3111';

// Always attempt every teardown step. Preserve the original failure first.
async function withCleanup(work, ...steps) {
  const failures = [];
  let result;
  try {
    result = await work();
  } catch (error) {
    failures.push(error);
  }
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 1) throw new AggregateError(failures);
  if (failures.length) throw failures[0];
  return result;
}

function request(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
}

async function until(test, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await test();
    if (result) return result;
    await pause(150);
  }
  throw Error('condition timed out');
}
function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
}
function alive(pid) {
  return signalProcess(pid, 0);
}
async function launch(...args) {
  const child = spawn(...args);
  // events.once rejects on a failed spawn before any polling or group cleanup.
  await once(child, 'spawn');
  return child;
}
async function stop(child) {
  if (child.pid === undefined) return;
  assert(Number.isSafeInteger(child.pid) && child.pid > 1);
  const group = -child.pid;
  if (!signalProcess(group, 'SIGTERM')) return;
  const deadline = Date.now() + 5000;
  while (alive(group)) {
    if (Date.now() >= deadline) {
      if (signalProcess(group, 'SIGKILL'))
        await until(() => !alive(group), 5000);
      return;
    }
    await pause(150);
  }
}
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('error', () => resolve(false));
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
  });
}
async function checkReady(env) {
  const ping = await fetch(base + '/auth/ping', {
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(ping.status, 200);
  assert.equal(await ping.text(), 'pong');
  const auth = { name: env.BOT_CLIENT_NAME, password: env.BOT_CLIENT_PASSWORD };
  const ws = new WebSocket(
    'ws://127.0.0.1:' +
      env.WEBSOCKET_PORT +
      '/socket.io/?EIO=4&transport=websocket',
    {
      headers: { authorization: 'ApiClient ' + JSON.stringify(auth) },
    },
  );
  let timer;
  await withCleanup(
    () =>
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('WS timeout')), 5000);
        ws.once('error', reject);
        ws.on('message', (data) => {
          const frame = data.toString();
          if (frame.startsWith('0')) ws.send('40');
          if (frame.startsWith('42["inited",')) {
            resolve();
          }
        });
      }),
    () => clearTimeout(timer),
    () => ws.terminate(),
  );
}
function verify(events, phase) {
  const seen = (event) => events.includes(event);
  const listens = events.filter((e) => e.startsWith('listen:'));
  assert(!seen('dns') && !seen('forbidden-read'));
  if (phase === 'input') {
    assert(!seen('socket') && !events.some((e) => e.includes('connect:')));
  } else {
    assert(seen('pre:connect:true') && seen('closed'));
    for (const cmd of events.filter((e) => e.startsWith('cmd:')))
      assert(
        [
          'cmd:hello',
          'cmd:find',
          'cmd:listCollections',
          'cmd:getMore',
          'cmd:killCursors',
          'cmd:endSessions',
        ].includes(cmd),
      );
  }
  if (phase === 'ready') {
    assert(
      seen('socket') &&
        seen('cmd:hello') &&
        seen('cmd:find') &&
        seen('cmd:listCollections'),
    );
    assert(events.indexOf('nest') > events.indexOf('closed'));
    assert.equal(events.filter((e) => e === 'nest:connect:true').length, 2);
    assert.equal(events.filter((e) => e === 'nest:domData').length, 2);
    assert(seen('pre:domData'));
    assert(seen('listen:3111') && seen('listen:3112'));
  } else {
    assert(!seen('nest') && !listens.length && seen('exit:1'));
  }
}
async function run(
  env,
  { args = [flag], watch, code, phase = 'input', business, corrupt } = {},
) {
  const trace = env.HOME + '/trace';
  fs.writeFileSync(trace, '');
  const read = () =>
    fs
      .readFileSync(trace, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const events = (pid) =>
    read()
      .filter(([p]) => p === pid)
      .map(([, e]) => e);
  const ports = [3111, 3112, 9229];
  for (const p of ports) assert(!(await portOpen(p)));
  const source = 'src/main.ts';
  const before = watch && fs.readFileSync(source);
  const child = await launch(
    watch ? 'npm' : process.execPath,
    watch ? ['run', watch] : ['dist/main.js', ...args],
    {
      env: {
        ...env,
        NODE_OPTIONS:
          '--require=' + require.resolve('./local-domdata-observer.cjs'),
      },
      detached: true,
      stdio: watch
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let logs = '',
    ready = false;
  const output = (b) => {
    logs += b.toString();
  };
  child.stdout.on('data', output);
  child.stderr.on('data', output);
  child.on('message', (m) => {
    if (m === 'ready') ready = true;
  });
  const checkSecrets = () => {
    for (const key of [
      'MONGO_INITDB_ROOT_USERNAME',
      'MONGO_INITDB_ROOT_PASSWORD',
      'JWT_SECRET',
      'BOT_CLIENT_PASSWORD',
      'WEB_CLIENT_PASSWORD',
    ]) {
      const value = env[key]?.trim();
      if (value) assert(!logs.includes(value));
    }
  };
  const generation = async (previous, denial) => {
    const pid = await until(() => {
      const p = read()
        .filter(([, e]) => e.startsWith('start:'))
        .at(-1)?.[0];
      return p !== previous && p;
    });
    if (previous) await until(() => !alive(previous));
    if (denial) {
      await until(() => events(pid).includes('exit:1'));
      await until(() => logs.includes(denial));
      assert(!ready);
      if (!watch) {
        await until(() => child.exitCode !== null);
        assert.equal(child.exitCode, 1);
      }
      assert.equal(
        logs.includes('docs/specs/local-development.md#local-domdata-recovery'),
        [
          'COURSE_SCHEMA_INVALID',
          'COURSE_SCHEMA_MISSING',
          'COURSE_SCHEMA_UNSUPPORTED',
          'COURSE_SCHEMA_INCOMPLETE',
        ].includes(denial),
      );
      verify(events(pid), previous ? 'schema' : phase);
      for (const port of ports.slice(0, 2)) assert(!(await portOpen(port)));
    } else {
      await until(async () => {
        if (!alive(pid)) throw Error('premature exit');
        return (
          (watch || ready) &&
          events(pid).includes('listen:3111') &&
          (await portOpen(3111))
        );
      });
      verify(events(pid), 'ready');
      await checkReady(env);
      if (watch === 'start:debug') {
        assert(events(pid).includes('debug'));
        assert(
          (await (await request('http://127.0.0.1:9229/json/list')).json())
            .length,
        );
      }
      if (business) await business();
    }
    checkSecrets();
    return pid;
  };
  await withCleanup(
    async () => {
      let pid = await generation(null, code);
      if (watch) {
        assert.notEqual(pid, child.pid);
        logs = '';
        fs.appendFileSync(source, '\n// lab reload 1\n');
        pid = await generation(pid);
        await corrupt();
        logs = '';
        fs.appendFileSync(source, '\n// lab reload 2\n');
        await generation(pid, 'COURSE_SCHEMA_INVALID');
      }
    },
    () => stop(child),
    () => {
      if (before) fs.writeFileSync(source, before);
    },
    ...ports.map((port) => async () => assert(!(await portOpen(port)))),
  ).catch((error) => {
    let recent;
    try {
      recent = read()
        .filter(([, e]) => e !== 'socket')
        .slice(-24);
    } catch (traceError) {
      throw new AggregateError([error, traceError]);
    }
    console.error(
      'probe failed',
      watch || code || 'direct',
      recent,
      logs.match(
        /^(?:LOCAL_TARGET|COURSE_[A-Z_]+|Starting inspector[^\n]+)$/gm,
      ),
    );
    throw error;
  });
}
module.exports = {
  launch,
  run,
  base,
  until,
  stop,
  portOpen,
  request,
  withCleanup,
};
