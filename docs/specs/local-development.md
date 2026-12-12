# DOM API Local Development

## Local source of truth

- Backend app: `/Users/mr.blood/Projects/DOM/dom-api`
- Paired frontend app: `/Users/mr.blood/Projects/DOM/dom-web`
- Backend HTTP port: `3003`
- Backend WebSocket port: `3004`
- Primary env file: `config/.env`

## Recommended backend env baseline

Copy `config/.env.example` to `config/.env` in the API checkout. Use local-only JWT and API client secrets.

Baseline local values:

```env
NODE_ENV=dev
PORT=3003
WEBSOCKET_PORT=3004
CORS_ORIGINS=http://localhost:3000-3999
PUBLIC_WEB_URL=http://127.0.0.1:3006
TELEGRAM_BOT_USERNAME=PsyDom_Tbilisi_Test_bot

JWT_SECRET=your-strong-jwt-secret-key-min-32-chars-abcdef123456789
BOT_CLIENT_NAME=domBot
BOT_CLIENT_PASSWORD=Knock-Knock-Bot
WEB_CLIENT_NAME=domWeb
WEB_CLIENT_PASSWORD=Knock-Knock-Web

MONGO_URL=mongodb://127.0.0.1:27028
MONGO_DBNAME=dom_course_dev
```

Notes:

- `CORS_ORIGINS` accepts comma-separated exact origins. Only `NODE_ENV=dev` expands `http://localhost:3000-3999` to include HTTP on `localhost` for ports 3000 through 3999 inclusive.
- `PUBLIC_WEB_URL` is required and must contain only a Telegram-compatible site HTTP(S) origin. It supplies the linked site address and administrator application deep link. The synthetic local example uses numeric loopback. Production uses `https://psydom.org`.
- `TELEGRAM_BOT_USERNAME` must match the username returned by Telegram for the `TOKEN` configured in `/Users/mr.blood/Projects/DOM/dom-bot/config/.env`, without the leading `@`. The API uses it to build public application-link deep links.
- `APPLICATION_MESSAGING_ENABLED` defaults to `false`. Set it to `true` only when testing the Stage 5 application-scoped bot queue and exact-reply flow with the matching `dom-bot`; keep it off until real Telegram acceptance is complete.
- `APPLICATION_ASSIGNMENTS_ENABLED` defaults to `false`. Set it to `true` when testing coordinator changes and website handoff with the assignment indexes and matching Bot and Web. The production workflow writes the identically named GitHub environment variable into `config/.env`.
- For a same-machine Telegram Desktop check, add `http://127.0.0.1:3006` to `CORS_ORIGINS` and sign in on that origin.
- `CORS_ORIGINS` values must not include paths (e.g. `/ru/login`) or trailing slashes. A trailing slash on `PUBLIC_WEB_URL` is accepted and normalized.
- Multi-origin example: `CORS_ORIGINS=http://localhost:3000-3999,https://dom.example.com`
- Empty/missing `CORS_ORIGINS` falls back to `http://localhost:3006`.
- The local launch requires an unauthenticated standalone at `mongodb://127.0.0.1:<port>`. Leave both `MONGO_INITDB_ROOT_*` variables unset. Use `dom_course_dev` or `dom_course_dev_` followed by 24 lowercase hex digits. Use synthetic data only.
- Keep real production/staging secrets out of local env files.

## Startup steps

1. In `/Users/mr.blood/Projects/DOM/dom-api`, install dependencies with `npm install`.
2. Start the dedicated standalone once with `docker run -d --name dom-course-dev -p 127.0.0.1:27028:27017 mongo:7`. On later runs use `docker start dom-course-dev` if it has stopped.
3. Start the API with `npm run start:dev`.
4. Verify health endpoint at `http://localhost:3003/auth/ping`.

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

Use an explicitly named disposable test database on loopback. Mongo-backed tests can drop it. The production entry point checks the compatible schema version in MongoDB. The [migration runbook](../prepare-client-entries.md) explains how the operator publishes that version.

## Common local pitfalls and quick checks

- API not reachable:
  - confirm `PORT` and startup logs
  - hit `GET /auth/ping`
- Mongo connection errors:
  - verify local Mongo process
  - verify the numeric loopback URI, dedicated database name and absence of Mongo credentials
- CORS issues from frontend:
  - confirm `CORS_ORIGINS` includes the frontend origin or the matching localhost range
  - if deployed frontend uses IP/domain origin, include that exact origin with scheme and port
- Missing uploaded media in local verification:
  - ensure clients use media endpoints (`/media/:id/content`, `/media/:id/thumbnail`), not raw `/uploads/...` paths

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
