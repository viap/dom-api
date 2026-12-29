// Browser and Next are dependencies of the isolated lab, not of the API.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('/tools/node_modules/playwright-core');
const {
  run,
  launch,
  base,
  until,
  stop,
  portOpen,
  request,
  withCleanup,
} = require('./local-domdata-process.cjs');
const { mongo } = require('mongoose');

module.exports = async ({ db, env, dir, passwords }) => {
  const origin = 'http://localhost:3113';
  const url = 'http://localhost:3111';
  const key = 'only-in-fallback.txt';
  const bytes = 'isolated media ' + new mongo.ObjectId().toHexString();
  fs.mkdirSync(dir + '/media');
  fs.writeFileSync(dir + '/media/' + key, bytes);
  assert(!fs.existsSync('uploads/media/' + key));
  const media = db.collection(require('mongoose').pluralize()('Media'));
  const id = new mongo.ObjectId();
  await media.insertOne({
    _id: id,
    isPublished: true,
    kind: 'document',
    storageKey: key,
    url: '/media/' + id + '/content',
    mimeType: 'text/plain',
  });
  await run(env, {
    business: async () => {
      for (const from of [origin, 'http://localhost:4000']) {
        const ping = await request(base + '/auth/ping', {
          headers: { Origin: from },
        });
        assert.equal(ping.status, 200);
        assert.equal(
          ping.headers.get('access-control-allow-origin'),
          from === origin ? origin : null,
        );
      }
      const response = await request(base + '/media/' + id + '/content');
      assert.equal(response.status, 200);
      assert.equal(await response.text(), bytes);
      assert(!fs.existsSync('uploads/media/' + key));
      // Use Next's bundled Geist Mono font while the network is disabled.
      const fonts = dir + '/fonts.cjs';
      fs.writeFileSync(
        fonts,
        'module.exports=new Proxy({}, {get:()=> \'/* latin */\\n@font-face { font-family: Geist Mono; font-style: normal; font-weight: 100 900; src: url(/web/node_modules/next/dist/next-devtools/server/font/geist-mono-latin.woff2) format("woff2"); }\'})',
      );
      const next = await launch(
        'node_modules/.bin/next',
        ['dev', '-p', '3113', '-H', '127.0.0.1'],
        {
          cwd: '/web',
          detached: true,
          stdio: 'ignore',
          env: {
            PATH: env.PATH,
            HOME: dir,
            NEXT_TELEMETRY_DISABLED: '1',
            NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fonts,
            NEXT_PUBLIC_API_URL: url,
            API_CLIENT_NAME: env.WEB_CLIENT_NAME,
            API_CLIENT_PASSWORD: env.WEB_CLIENT_PASSWORD,
          },
        },
      );
      let browser;
      await withCleanup(
        async () => {
          await until(() => portOpen(3113));
          browser = await chromium.launch({
            executablePath: '/usr/bin/chromium',
            args: ['--no-sandbox', '--disable-dev-shm-usage'],
          });
          const page = await browser.newPage();
          const unexpected = [];
          page.setDefaultTimeout(90000);
          page.on('response', (r) => {
            const p = new URL(r.url()).pathname;
            if (
              [
                '/ru/login',
                '/api/auth/login',
                '/users/me',
                '/ru/admin/dashboard',
              ].includes(p)
            )
              console.log('browser', p, r.status());
          });
          page.on('request', (r) => {
            const u = new URL(r.url());
            if (
              /^https?:$/.test(u.protocol) &&
              ![url, origin].includes(u.origin)
            )
              unexpected.push(u.protocol);
          });
          const loaded = await page.goto(origin + '/ru/login', {
            timeout: 90000,
            waitUntil: 'domcontentloaded',
          });
          assert(loaded.ok());
          await page.waitForLoadState('networkidle');
          await page.locator('input[name=login]').fill('local-admin');
          await page.locator('input[type=password]').fill(passwords[0]);
          const [auth, profile] = await Promise.all([
            page.waitForResponse(
              (r) =>
                r.url() === origin + '/api/auth/login' &&
                r.request().method() === 'POST',
            ),
            page.waitForResponse(
              (r) =>
                r.url() === url + '/users/me' && r.request().method() === 'GET',
            ),
            page.locator('button[type=submit]').click(),
          ]);
          assert(auth.ok());
          assert.equal(profile.status(), 200);
          assert.equal(
            (await profile.json())._id,
            String(
              (await db.collection('users').findOne({ login: 'local-admin' }))
                ._id,
            ),
          );
          await page.waitForURL(/\/ru\/admin(?:\/|$)/, { timeout: 90000 });
          await page
            .locator('main')
            .first()
            .waitFor({ state: 'visible', timeout: 45000 });
          assert.deepEqual(unexpected, []);
          console.log(
            'AC6 Web login, admin, profile, CORS and fallback media OK',
          );
        },
        () => browser?.close(),
        () => stop(next),
        async () => assert(!(await portOpen(3113))),
      );
    },
  });
};
