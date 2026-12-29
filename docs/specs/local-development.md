# DOM API Local Development

## Local source of truth

- Backend app: `/Users/mr.blood/Projects/DOM/dom-api`
- Paired frontend app: `/Users/mr.blood/Projects/DOM/dom-web`
- Backend HTTP port: `3003`
- Backend WebSocket port: `3004`
- Primary env file: `config/.env`

## Daily startup

Use Node 22 and install dependencies with `rtk npm ci`. Only copy `config/.env.example` if `config/.env` does not exist. Keep the local JWT secret, API client credentials and media settings. Match Web's `API_CLIENT_NAME` and `API_CLIENT_PASSWORD` with the API's `WEB_CLIENT_NAME` and `WEB_CLIENT_PASSWORD`. Never copy deployed secrets.

1. Verify the owner of port 27017 against the local container ID and its port mapping. Check the listener on the host as well. An SSH tunnel or forward to another server can look local. Stop if the port is forwarded or the target is uncertain. The API itself does not depend on Docker.
2. Use the existing authenticated standalone with a prepared schema v1. Set the two empty fields below to the actual local admin credentials. Quote passwords with leading or trailing spaces in the env file. Leave the URI free of credentials, database path, query options and other hosts.

```env
NODE_ENV=dev
PORT=3003
WEBSOCKET_PORT=3004
CORS_ORIGINS=http://localhost:3000-3999
PUBLIC_WEB_URL=http://127.0.0.1:3006
MONGO_URL=mongodb://127.0.0.1:27017
MONGO_DBNAME=domData
MONGO_INITDB_ROOT_USERNAME=
MONGO_INITDB_ROOT_PASSWORD=
```

3. Stop the previous API before switching branches. Check queues, background jobs, deletion journal binding and possible remote archive actions before starting. Keep the real bot disconnected. Leave messaging policy alone. Workers can update queues even without a browser. Separate HTTP ports do not isolate database work. Use one compatible API for several frontends or separate data for a second API.
4. Run **one** of `rtk npm run start:dev` or `rtk npm run start:debug` from the API checkout. Check for `200` and `pong` at `http://localhost:3003/auth/ping`. Debug uses a POSIX shell to replace the launch shell with Node so Nest waits for the inspector port to be released on reload.
5. Preview can override ports and use the numeric loopback URI while inheriting the local DB name and credentials. In dev, `MEDIA_READ_FALLBACK_DIR` can supply the main checkout's files when a preview lacks them. Use a matching allowed Web origin.

The exact hosts `127.0.0.1` and `localhost` on port 27017, with or without a final slash, all select a direct IPv4 connection with `authSource=admin`. Both scripts pass `--course-local-development`. The compiled equivalent is `node dist/main.js --course-local-development` with the same environment. Plain `npm start` in dev rejects `domData`. A reload checks the target again. Preflight reads the version and collection catalog without scanning course documents, applying migrations or creating collections. Nest still opens both connections and checks registration indexes. Normal model initialization and background work can write after preflight. Production retains its own schema checks and permitted legacy path.

### Optional synthetic database

For disposable synthetic data only, run a separate unauthenticated standalone, for example `docker run -d --name dom-course-dev -p 127.0.0.1:27028:27017 mongo:7`. Set `MONGO_URL=mongodb://127.0.0.1:27028`, use `MONGO_DBNAME=dom_course_dev` (optionally add an underscore and 24 lowercase hex digits) and unset both MongoDB credentials. Empty startup is allowed. A populated database must pass all course invariants, including checks for missing IDs and unattested historical cases. The same synthetic rules apply without the explicit flag in dev.

### Web and messaging settings

- `CORS_ORIGINS` accepts comma-separated exact origins. Only `NODE_ENV=dev` expands `http://localhost:3000-3999` to include HTTP on `localhost` for ports 3000 through 3999 inclusive.
- `PUBLIC_WEB_URL` is required and must contain only a Telegram-compatible site HTTP(S) origin. It supplies the linked site address and administrator application deep link. The synthetic local example uses numeric loopback. Production uses `https://psydom.org`.
- `TELEGRAM_BOT_USERNAME` must match the username returned by Telegram for the `TOKEN` configured in `/Users/mr.blood/Projects/DOM/dom-bot/config/.env`, without the leading `@`. The API uses it to build public application-link deep links.
- `APPLICATION_MESSAGING_ENABLED` defaults to `false`. Set it to `true` only when testing the Stage 5 application-scoped bot queue and exact-reply flow with the matching `dom-bot`; keep it off until real Telegram acceptance is complete.
- `APPLICATION_ASSIGNMENTS_ENABLED` defaults to `false`. Set it to `true` when testing coordinator changes and website handoff with the assignment indexes and matching Bot and Web. The production workflow writes the identically named GitHub environment variable into `config/.env`.
- For a same-machine Telegram Desktop check, add `http://127.0.0.1:3006` to `CORS_ORIGINS` and sign in on that origin.
- `CORS_ORIGINS` values must not include paths (e.g. `/ru/login`) or trailing slashes. A trailing slash on `PUBLIC_WEB_URL` is accepted and normalized.
- Multi-origin example: `CORS_ORIGINS=http://localhost:3000-3999,https://dom.example.com`
- Empty/missing `CORS_ORIGINS` falls back to `http://localhost:3006`.
- Keep real production/staging secrets out of local env files.

## Common development commands

```bash
# Run backend in watch mode
npm run start:dev

# Build the compiled API
npm run build

# Quality checks
npm run lint
npm run test
npm run test:e2e
npm run test:cov

# Mongo-backed e2e on the dedicated standalone
MONGO_TEST_URL='mongodb://127.0.0.1:27028/dom_recurring_event_race_test' npm run test:e2e
```

Never use `domData` for a test target. Set `MONGO_TEST_URL` to a separate, explicitly named disposable database on a dedicated loopback standalone. Mongo-backed tests can drop it. The production entry point checks the compatible schema version in MongoDB. The [migration runbook](../prepare-client-entries.md) explains how the operator publishes that version.

## Common local pitfalls and quick checks

- API not reachable:
  - confirm `PORT` and startup logs
  - hit `GET /auth/ping`
- For MongoDB errors see [startup diagnostics](#startup-diagnostics).
- CORS issues from frontend:
  - confirm `CORS_ORIGINS` includes the frontend origin or the matching localhost range
  - if deployed frontend uses IP/domain origin, include that exact origin with scheme and port
- Missing uploaded media in local verification:
  - ensure clients use media endpoints (`/media/:id/content`, `/media/:id/thumbnail`), not raw `/uploads/...` paths

## Startup diagnostics

- `COURSE_SCHEMA_DATABASE` means the URI or DB name is missing or the name is reserved (`admin`, `local`, `config`). Check these first.
- `COURSE_LAUNCH_MODE` means conflicting flags or an incompatible `NODE_ENV`.
- `LOCAL_TARGET` means the selected local mode rejected the target. For `domData` check the explicit flag, exact DB name, exact URI, both nonblank credentials and a writable standalone. For synthetic data check numeric loopback, name and absence of credentials.
- `COURSE_SCHEMA_UNAVAILABLE` means connection, authentication or read failure. Check the local listener and credentials privately. A timeout is not evidence of an empty database.
- `COURSE_SCHEMA_MISSING`, `COURSE_SCHEMA_INVALID`, `COURSE_SCHEMA_UNSUPPORTED` and `COURSE_SCHEMA_INCOMPLETE` on local `domData` mean absent marker, malformed marker, unsupported version or missing collection (including a view in its place), respectively. Follow [local recovery](#local-domdata-recovery). The watcher or inspector may remain active when the API child fails. Verify HTTP and WS separately.
- After preflight, failures to connect, ping, initialize required models or verify registration indexes still block readiness. Diagnose the failing prerequisite before restarting.

## Local domData recovery

**Existing data or uncertain state.** Stop. Preserve the database, original build and operation records. Check schema history and reconcile any unfinished operation with the [migration guide](../prepare-client-entries.md). A compatible release can use a completed v1 directly. Changing the compiled schema checker changes `toolVersion`. Use the original build and evidence for an in-progress operation. If writes never started, make a new plan with the new build. Never edit the marker, bypass checks, switch databases silently or restore over later writes.

**Only for an independently authorized, already empty installation.** Skip this entire procedure for daily use. It provides no deletion command.

1. Block external access. Stop writers, jobs and automatic restarts. Verify container identity, local mapping, `hostInfo` hostname, DB name `domData`, zero namespaces (including views), neighboring DB state and the original `ttlMonitorEnabled`. Confirm through independent records including the remote side that the [deletion journal](../application-deletion-journal.md) was never enabled for this installation. In a read-only authenticated shell on that instance require `db.getSiblingDB("local").application_deletion_journal.findOne({_id:"domData"})` to return null. An empty target alone proves nothing. A past binding, unknown history, insufficient access or mismatch stops the procedure before the first write or API start. Leave `local`, `domBot`, shared volumes and remote archives untouched.
2. TTL affects the entire server. On a shared instance agree on the impact, window and restoration procedure for all databases first. Use one verified build and the [private operator environment](../course-migration-recovery.md#operator-connection-for-recovery-and-fresh-installations). Follow [empty installation](../course-migration-recovery.md#new-production-installation) to create only a standard empty `psychologists` anchor under the writer fence. Independently verify its UUID, target and hostname. Apply the [TTL fence](../course-migration-recovery.md#destination-ttl-fence). Immediately before initialization reconfirm the target, journal, sole empty anchor with only its primary index, UUID and `ttlMonitorEnabled:false`. The operator must check the journal and TTL even when the CLI accepts the target.
3. Keep both fences. Use the private `cli` helper and protected paths from that runbook. Run `cli init-fresh "$READY_RECEIPT" --confirm-empty-frozen` without `--operator`, then `cli ready "$READY_RECEIPT"`. Record and independently verify the four UUIDs. Create and verify [all four course indexes](../prepare-client-entries.md#4-verify-indexes-start-and-reopen), then run `cli finalize "$READY_RECEIPT" --confirm-frozen` and reread v1. Never publish by hand. Supply the signing key only to the operation processes through a private file. Retain the original key and signed receipt in protected storage outside the app for later verification and recovery. Ordinary startup uses neither.
4. While writers remain fenced, recheck the deployment and absence of journal history. Prepare a private, independently checked `$OPS/verified.json` with `host` and a `binding` object mapping `psychologists`, `therapyrequests`, `therapysessions` and `users` to their 32 lowercase hex UUIDs from this operation. Never derive the expected record from an unchecked live connection. Use the following Bash example once, from the API checkout with a private local `config/.env` and tracing off.

```bash
(
  set -eu
  set +x
  IFS= read -rs -p 'New local admin password: ' first
  echo
  IFS= read -rs -p 'New local user password: ' second
  echo
  printf '%s\0%s' "$first" "$second" | env -i PATH="$PATH" \
    node --env-file=config/.env - "$OPS/verified.json" 3<&0 <<'NODE'
const fs = require('node:fs')
const mongoose = require('mongoose')
const { createLocalUsers } = require('./scripts/fixtures/local-domdata-users.cjs')
async function provision() {
  const { host, binding } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  const env = process.env
  const user = env.MONGO_INITDB_ROOT_USERNAME
  const pass = env.MONGO_INITDB_ROOT_PASSWORD
  if (env.NODE_ENV !== 'dev' || env.MONGO_DBNAME !== 'domData' ||
      env.MONGO_URL !== 'mongodb://127.0.0.1:27017' || !user?.trim() || !pass?.trim())
    throw Error('Check local settings')
  const conn = mongoose.createConnection(env.MONGO_URL, {
    user, pass, dbName: 'domData', authSource: 'admin', directConnection: true,
    serverSelectionTimeoutMS: 5000, autoCreate: false, autoIndex: false
  })
  try {
    await conn.asPromise()
    await createLocalUsers(conn, host, binding, fs.readFileSync(3, 'utf8').split('\0'))
  } finally {
    await conn.close()
  }
}
provision().catch(() => {
  console.error('Stop and reconcile the installation before proceeding')
  process.exitCode = 1
})
NODE
)
```

The [helper](../../scripts/fixtures/local-domdata-users.cjs) checks the target, journal, TTL, version, UUIDs and empty users collection before registering the connection's User model. It validates **both** nonempty passwords (at most 72 UTF-8 bytes each) before the first insert. It calls `UsersService.create` separately for `local-admin` with `Role.Admin` and `local-user` with `Role.User`, without Telegram or AppModule. The service hashes the original passwords. Keep them out of command arguments, history, logs, source control and reports.

5. Verify exactly those two accounts and roles. Keep external access closed and allow only controlled startup and login checks. Confirm both logins, permissions and a restart without adding users. Restore the original TTL mode, read it back and verify the neighboring database before reopening.
6. On interruption or mismatch stop further writes, keep access closed, preserve evidence and created objects, and reconcile the outcome. Arrange and verify the agreed TTL restoration even on failure. Unconfirmed restoration blocks completion. Never repeat initialization, resume partial account creation, overwrite a user or grant privileges automatically.

## Isolated startup acceptance

`scripts/check-local-domdata.cjs` is an explicit destructive **test** for a disposable Linux lab. It is outside the ordinary test glob. Never run it in a developer checkout, with port publishing, a host network, bind mounts, a Docker socket, an existing database, a dump, or developer env files. Do not pass a test URI. An external operator owns container creation and cleanup.

1. Stage Linux Node 22, `rtk`, `procps` with `ps --ppid` (Nest CLI uses `tree-kill` on Linux watch restarts), Chromium at `/usr/bin/chromium`, and `playwright-core@1.56.1` under `/tools/node_modules`. Stage clean source copies of the API candidate at `/api` and paired Web at `/web`. Exclude local files, build output, uploads and host dependencies. Install each lockfile with `rtk npm ci` before removing internet access. The browser test supplies an offline font from the installed Next package. Use `rtk npm run build` in the isolated API copy.
2. For **each** mode allocate a fresh MongoDB standalone (tested on 8.0.40) with `--network none`, private tmpfs at both `/data/db` and `/data/configdb`, hostname `ddlab-<token>` for a fresh 24-character lowercase hex token, and `mongod --bind_ip 127.0.0.1 --auth --port 27017`. Only for `timeout` use port 27018. The test proxy owns 27017 in that case. Launch the API/Web/browser runner with `--init --network container:<full-mongo-id>`. Use a unique run label on both. Before writes check full IDs, image IDs, labels, storage ownership, network modes, no port bindings and only `lo` visible inside the runner.
3. Through the localhost exception on this new instance create a temporary admin-database root account named `lab-<token>`. Use a fresh random password with 44 hex digits and one significant space on each side. Supply it over private stdin. Write a mode-0600 regular file `/run/domdata-lab.json` in the runner containing the three strings `host` (container hostname without port), `user` and `password`. Never print them. Start with the TTL monitor enabled.
4. From `/api` run `rtk proxy node scripts/check-local-domdata.cjs` for the normal suite (direct starts, browser, watch, debug, history, permissions and reloads). On separate new instances run the same command with one argument each from `checks`, `timeout`, `occupied`, `journal`, `unknown`, `unreadable`, `uuid`, `ttl`, `interrupted`, `partial`. Unknown history and unreadable journal are controlled operator refusals. A successful run needs the expected `PASS` for every mode. `red` is reserved for a pre-change build with the harness copied in.
5. Always stop the process tree and check port release. Inspect ownership again, remove only the run's own containers and temporary storage by verified ID, and confirm removal. Treat failed cleanup as a failure. Use a different unauthenticated isolated instance for sequential Jest, script and e2e regression with separate disposable database names.

## Production Auth Triage Checklist (`401`/`429`)

1. Verify API health:
   - `curl -i http://<api-host>:3003/auth/ping`
   - expected: `200` + `pong`
2. Verify startup auth env validation passed:
   - ensure `JWT_SECRET`, `BOT_CLIENT_*`, `WEB_CLIENT_*` are present on process env
3. Verify trusted-proxy IP resolution assumptions:
   - API must be behind one trusted reverse proxy hop (`trust proxy = 1`)
   - direct public access to API should be blocked so clients cannot bypass proxy IP resolution
4. Run two probes with distinct `X-Request-Id`:
   - valid `apiClient` + bad user password
   - invalid `apiClient`
5. Inspect structured logs:
   - `pm2 logs domApi --lines 200 --nostream | grep auth.login.failure`
   - expected reasons: `invalid_user_credentials` and `invalid_api_client`
6. Check lockout:
   - the 5th bad attempt records lockout for same IP+login in a 15-minute window
   - the 6th and later attempts are blocked for 15 minutes

Expected outcomes:

- External client receives generic `401 Unauthorized` for invalid credentials/client.
- During lockout, external client receives `429 Too Many Requests` with `Retry-After` header and `retryAfterSeconds` in response body.
- Internal logs include request correlation id, reason, source IP, login fingerprint, and lockout marker.

## Post-Deploy Auth Smoke Tests

Run after each deployment/restart:

```bash
PORT=3003

# Health check
curl -sS "http://localhost:${PORT}/auth/ping"

# Probe valid apiClient + bad user creds
curl -sS -o /dev/null -w "%{http_code}\n" -X POST "http://localhost:${PORT}/auth/login/user" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-valid-client-bad-user" \
  --data '{"apiClient":{"name":"domWeb","password":"<WEB_CLIENT_PASSWORD>"},"user":{"login":"__probe__","password":"__probe__"}}'

# Probe invalid apiClient
curl -sS -o /dev/null -w "%{http_code}\n" -X POST "http://localhost:${PORT}/auth/login/user" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-invalid-client" \
  --data '{"apiClient":{"name":"domWeb","password":"__bad__"},"user":{"login":"__probe__","password":"__probe__"}}'

# Probe Telegram auth lockout branch shape (repeat to trigger lockout)
curl -i -X POST "http://localhost:${PORT}/auth/login/telegram" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-telegram-lockout" \
  --data '{"apiClient":{"name":"domWeb","password":"__bad__"},"telegram":{"id":"__probe_telegram__","username":"probe"}}'

# Expect lockout response body shape:
# { "message": "Too many failed attempts", "retryAfterSeconds": <seconds> }
# and Retry-After header in matching seconds.

# Verify internal classification logs
pm2 logs domApi --lines 200 --nostream | grep auth.login.failure
```

BFF request-shape enforcement check (`dom-web`):

```bash
WEB_URL="http://localhost:3006"

# Unknown field must be rejected by BFF with 400
curl -i -X POST "${WEB_URL}/api/auth/login" \
  -H "Content-Type: application/json" \
  --data '{"login":"probe","password":"probe","extra":"blocked"}'
```
