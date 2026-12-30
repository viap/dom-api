# Dom-Bot API

A comprehensive NestJS-based REST API for a therapy/psychology platform that manages psychologists, therapy sessions, users, and real-time notifications. Built with TypeScript, MongoDB, and WebSocket support for modern therapy practice management.

## 🔧 Technology Stack

- **Framework**: NestJS (TypeScript)
- **Database**: MongoDB with Mongoose ODM
- **Authentication**: JWT tokens, Telegram integration, API clients
- **Real-time**: WebSocket (Socket.IO)
- **Validation**: Joi schemas + Mongoose schemas
- **Security**: NoSQL injection prevention, CORS, input sanitization
- **Testing**: Jest with unit, integration, and e2e tests

Use one prepared, authenticated local `domData` for daily development with `npm run start:dev` or `npm run start:debug`. Both commands check schema v1 and its four collections before loading Nest. No migration runs at startup. An isolated synthetic database is still supported. Production keeps its existing v1 and pre-cutover legacy checks. See [local development](docs/specs/local-development.md) and the [operator guide](docs/prepare-client-entries.md).

## ✨ Core Features

### 🧠 Psychology Practice Management

- **Psychologist Profiles**: Complete professional profiles with education, specializations, and session pricing
- **Client Management**: Secure client records and relationship management
- **Therapy Sessions**: Individual session tracking with statistics and analytics
- **Therapy Requests**: Request handling and approval workflow
- **Booking System**: Appointment scheduling and management

### 🔒 Security & Authentication

- **Multi-method Authentication**: JWT tokens, Telegram integration, API client authentication
- **Role-based Access Control**: User, Psychologist, Admin, Editor roles
- **NoSQL Injection Prevention**: Comprehensive input sanitization and validation
- **Request Validation**: Dual-schema validation (Joi + Mongoose)
- **CORS Protection**: Configurable cross-origin resource sharing

### 🔔 Real-time Features

- **WebSocket Gateway**: Real-time notifications and updates
- **Notification System**: Targeted messaging and event broadcasting
- **Live Session Updates**: Real-time therapy session status updates
- **Multi-client Support**: API client tracking and management

### 📊 Data Management

- **Dual Schema Architecture**: Request validation + database modeling
- **Data Sanitization**: Automatic input cleaning and security validation
- **Contact Management**: Social network integration and contact systems
- **Price Management**: Flexible pricing structures for sessions

## 🚀 Installation

### Prerequisites

- Node.js 22 (see `.nvmrc`)
- MongoDB (v4.4 or higher)
- npm or yarn

### Setup Steps

1. **Clone the repository**

   ```bash
   git clone <repository-url>
   cd dom-api
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Environment Configuration**

   For a new checkout, copy the example once. Set the local JWT secret (at least 32 characters), API client credentials and local MongoDB credentials. Preserve existing local settings.

   ```sh
   cp -n config/.env.example config/.env
   ```

   `CORS_ORIGINS` accepts a comma-separated list of exact origins. With `NODE_ENV=dev`, the optional entry `http://localhost:3000-3999` allows HTTP on `localhost` for ports 3000 through 3999 inclusive. Empty/omitted values default to `http://localhost:3006`.

   `PUBLIC_WEB_URL` is the required site origin used for both the linked site address and administrator application deep link in notifications. It must be an absolute HTTP(S) origin without credentials, path, query, or fragment and with a Telegram-compatible hostname. The example uses `http://127.0.0.1:3006` for local synthetic data. Production uses `https://psydom.org`.

   For a same-machine Telegram Desktop check, include `http://127.0.0.1:3006` in `CORS_ORIGINS` when opening the web app there.

   Website application notifications use the existing `MESSAGE` notification type. After a successful application save, the API resolves the form type's responsible-user route and synchronously awaits one best-effort notification creation attempt. A configured non-empty route uses explicit current Admin/Editor recipients whose DOM accounts own a trusted `User.telegramId`; a missing, empty, or ineffective route falls back to all current linked Admin accounts. If no linked Admin fallback exists, notification creation is skipped rather than passing `recipients: []`, and the saved application remains successful. The stored message contains two UTF-16 `text_link` entities: the site address and `Открыть заявку`, whose URL is `${PUBLIC_WEB_URL}/ru/admin/applications?applicationId=<id>`. Notification preparation or creation failures are logged safely and do not change the successful application response.

   Routing is readable by Admins and Editors through `GET /application-notification-routes` and `GET /application-notification-routes/eligible-users`; only Admins may call `PUT /application-notification-routes/:formType`. PUT replaces the complete list using `{ expectedRevision, responsibleUserIds }`; revision `0` represents no stored row, the first write creates revision `1`, and each successful later write increments once. A stale update or competing first write returns `409` with code `application_notification_route_conflict` and the current DTO. Eligible-user and route responses expose IDs, names, roles, and derived linkage/assignability booleans, never the raw `User.telegramId`. A linked identity means the same DOM account owns a trusted Telegram login identity; it does not prove an active private session or successful delivery. Deleted, demoted, or unlinked stored references remain diagnostic until an Admin removes them. The service never queries bot session storage or merges, promotes, or reassigns Telegram identities/accounts automatically.

   Each created Notification snapshots only its resolved non-empty recipient IDs, so later route edits or a routing rollback do not retarget pending records. Configured resolution logs the committed route revision with the Application ID and form type, but does not persist that revision on the Application or Notification. Applicant-reply notifications resolve the same form-type route again when each reply arrives, so they use the current configured recipients or linked-Admin fallback; an unavailable audience skips notification creation without affecting the stored reply. The bot's independent transport invariant admits notification candidates only from canonical private Telegram sessions whose user and chat IDs are equal; groups, channels, and malformed sessions are filtered before eligibility lookup or receipt claim. Delivery remains best effort: failures can lose a message and transport uncertainty plus the existing plain-text retry can duplicate it. Receipt state is not an exactly-once or at-most-once delivery guarantee, and no operational delivery-verification state is persisted by routing.

4. **Database Setup**

   Confirm that the local MongoDB container owns loopback port 27017 and that no tunnel forwards it. Use `NODE_ENV=dev`, `MONGO_URL=mongodb://127.0.0.1:27017` (or `mongodb://localhost:27017`), `MONGO_DBNAME=domData`, and the local `MONGO_INITDB_ROOT_USERNAME` and `MONGO_INITDB_ROOT_PASSWORD`. Stop any other API using this database. For an empty or incomplete database see [local recovery](docs/specs/local-development.md#local-domdata-recovery).

   For isolated synthetic data use an unauthenticated standalone on a separate numeric loopback port with `dom_course_dev` and both MongoDB credentials unset. Tests that drop databases require a separate disposable `MONGO_TEST_URL`. Never point them at the development database.

5. **Start the application**
   ```bash
   npm run start:dev
   ```

## 🛠️ Development Commands

```bash
# Development
npm run start:dev          # Watch the configured local database
npm run start:debug        # Start with debug mode

# Building
npm run build             # Build the application
npm run start:prod        # Run production build

# Testing
npm run test              # Run unit tests
npm run test:watch        # Run tests in watch mode
npm run test:e2e          # Run end-to-end tests
npm run test:cov          # Run tests with coverage

# Code Quality
npm run lint              # Run ESLint with auto-fix
npm run format            # Format code with Prettier
```

## 🏗️ Architecture

### Module Structure

```
src/
├── auth/                 # JWT & Telegram authentication
├── users/                # User management and profiles
├── psychologists/        # Psychologist profiles and clients
├── therapy-sessions/     # Individual session management
├── therapy-requests/     # Request handling workflow
├── notifications/        # Notification system
├── ws/                   # WebSocket gateway
├── api-clients/          # API client management
├── roles/                # Role-based access control
├── booking-system/       # Appointment scheduling
├── common/               # Shared utilities and schemas
└── joi/                  # Validation pipeline
```

### Core Design Patterns

- **Dual Schema Validation**: Joi schemas for request validation + Mongoose schemas for database modeling
- **Role-based Guards**: Decorators and guards for authorization (`@Roles`, `@IsMyData`)
- **Middleware Pipeline**: Global sanitization and authentication middleware
- **Service Layer Architecture**: Business logic separation with dependency injection

## 🔒 Security Implementation

### NoSQL Injection Prevention

The API implements comprehensive protection against NoSQL injection attacks:

- **Global Sanitization Middleware**: Automatic cleaning of all incoming requests
- **Enhanced Validation Pipeline**: Joi validation with built-in sanitization
- **Service-level Protection**: ObjectId validation and query parameter sanitization
- **Attack Vector Coverage**: Protection against `$where`, `$regex`, `$ne`, and other MongoDB operators

### Authentication Methods

1. **JWT Tokens**: Standard bearer token authentication with 1-day expiration
2. **Telegram Integration**: OAuth-style authentication via Telegram
3. **API Clients**: Name/password authentication for external services

### Authorization

- **Role Hierarchy**: User (default) → Psychologist → Editor → Admin
- **Resource Ownership**: `@IsMyData` and `@IsMyTherapySession` decorators
- **Route Protection**: Global AuthGuard and RolesGuard applied to all endpoints

## 🌐 API Overview

### Authentication Endpoints

- `POST /auth/login/telegram` - Authenticate via Telegram
- `POST /auth/login/user` - Standard user authentication

### Core Resources

- `GET /menus/public/page/:pageId` - Returns the active public menu resolved for a specific page (used by frontend page-level secondary navigation). Only items with resolvable public URLs are usable for rendering.

- `GET /psychologists` - List all psychologists
- `GET /psychologists/me` - Get current psychologist profile
- `POST /psychologists/me/add-new-client` - Add new client
- `GET /therapy-sessions/me` - Get my therapy sessions
- `POST /therapy-requests` - Create therapy request

### Media

- Public `GET /media` supports `limit`, `offset`, `kind`, `search`, and `folder`, but still returns published media only.
- Admin `GET /media/admin/folders` returns unique non-empty media folders sorted alphabetically.
- `POST /media/upload` uploads a local image and creates a Media record for it.
- `POST /media/upload` also creates one thumbnail (`maxWidth=320`, preserve aspect ratio, no upscale) under `uploads/thumbnails/<year>/<month>/<filename>`.
- GIF uploads preserve animation by copying the original GIF as thumbnail.
- `POST /media` creates an external media record only. The `url` must be an absolute `http` or `https` URL.
- `GET /media/:id/content` is the only public delivery path for uploaded Media files.
- `GET /media/:id/thumbnail` returns the generated thumbnail for uploaded Media files.
- Missing uploaded content/thumbnail files resolve to `404` at stream time.
- Uploaded media visibility is controlled by `isPublished`. Unpublished uploaded assets are not reachable by raw filesystem URL or by the content endpoint.
- For uploaded files, `storageKey`, `url`, `mimeType`, `sizeBytes`, `width`, and `height` are system-managed fields. Admin updates are limited to `title`, `alt`, `folder`, and `isPublished`.
- Frontend and admin clients must render uploaded assets from the returned `url` field and must not construct Media URLs from `storageKey`.
- Frontend apps may proxy uploaded media delivery through their own origin, but the stored `url` field remains the canonical asset reference.
- `/uploads/media/...` is not a supported public API path and must not be used in clients, fixtures, or docs.
- `/uploads/thumbnails/...` is not a supported public API path and must not be used in clients, fixtures, or docs.

### Persistent Upload Storage (Deployment)

- Production deployment requires GitHub Actions secret `REMOTE_UPLOADS_PATH` (absolute path on the server, example: `/var/lib/dom-api/uploads`).
- Deployment must maintain the invariant: `${REMOTE_TARGET}/uploads -> ${REMOTE_UPLOADS_PATH}` (symlink).
- Deployment scripts create `REMOTE_UPLOADS_PATH` (and `media`/`thumbnails` subdirectories) automatically when missing.
- If `${REMOTE_TARGET}/uploads` exists as a real non-empty directory, deployment fails and requires manual cleanup/move before re-run (no migration/backfill in workflow).
- No migration/backfill is performed by the deployment workflow.
- The server nginx config (not in this repo) must set `client_max_body_size` above the upload limit (currently `11m` for the 10 MB limit in `media.controller.ts` and `MAX_UPLOAD_SIZE_BYTES` in dom-web). nginx's default `1m` rejects larger uploads with 413 and no CORS headers, so the browser reports "Network Error". Raise all three values together.
- Clients must still use media API endpoints (`/media/:id/content`, `/media/:id/thumbnail`) and must not use raw `/uploads/...` URLs.

### Deployment Workflow Requirements

- Set both required media settings in **Settings → Environments → prod → Environment variables** in `dom-api`. The workflow reads them from `vars` when creating `config/.env` and starting the API on the server.
  - `MEDIA_USAGE_WEB_ORIGINS` — comma-separated HTTP(S) origins serving this media library on the Web. Include the port when non-default and omit paths.
  - `MEDIA_USAGE_API_BASE_URLS` — comma-separated public HTTP(S) API bases for the same library, including any path prefix. Set this to `none` if there is no public API address. Do not leave it empty.
- Required GitHub Actions secrets:
  - `PORT`, `WEBSOCKET_PORT`, `CORS_ORIGINS`, `PUBLIC_WEB_URL`
  - `JWT_SECRET`
  - `BOT_CLIENT_NAME`, `BOT_CLIENT_PASSWORD`
  - `WEB_CLIENT_NAME`, `WEB_CLIENT_PASSWORD`
  - `MONGO_URL`, `MONGO_DBNAME`, `MONGO_INITDB_ROOT_USERNAME`, `MONGO_INITDB_ROOT_PASSWORD`
  - `REMOTE_HOST`, `REMOTE_USER`, `SSH_PRIVATE_KEY`, `REMOTE_TARGET`, `REMOTE_UPLOADS_PATH`
- Merge the production PR into `master` to run **Deployment** (`.github/workflows/deployment.yml`). It runs CI, builds and synchronizes the commit, starts the API via PM2 and checks readiness.
- The new API supports the existing database before migration. Run the [one-time migration](docs/prepare-client-entries.md) manually from the installed release during maintenance, then restart the same API to select the completed schema.
- Health check uses retries (up to 12 attempts with 5-second intervals) against `GET /auth/ping`.
- Deploy validates `CORS_ORIGINS` and checks each configured origin with `OPTIONS` and `POST /auth/login/user`.
- Deploy runs auth branch smoke checks and verifies structured reasons:
  - valid API client + bad user => `invalid_user_credentials`
  - invalid API client => `invalid_api_client`
- The rollback script refuses to restore a binary from a deployment-directory backup. If deployment fails after synchronization, keep writers fenced and follow the [recovery runbook](docs/course-migration-recovery.md#recovery-boundaries).
- Deployment shell behavior is centralized in reusable scripts under `scripts/deploy/*`:
  - `scripts/deploy/lib.sh`
  - `scripts/deploy/post_sync_start.sh`
- `CORS_ORIGINS` must be comma-separated exact origins only (`scheme://host:port`), for example:
  - `http://207.154.221.110:3006,https://dom.example.com`
  - Do not include paths (like `/ru/login`) or trailing slashes.
- `PUBLIC_WEB_URL` must be the HTTPS origin of the deployed site (`https://psydom.org` in production). It is used for both notification links; configure the matching origin independently in staging environments.
- Telegram does not render `localhost` notification links. Use `https://psydom.org` for the standard local smoke check; use numeric loopback only for the temporary same-machine Telegram Desktop flow documented above.

### CORS Runtime Verification (Operator Runbook)

After deploy, verify CORS headers from any terminal:

```bash
API_URL="http://138.68.101.214:3003"
ORIGIN="http://207.154.221.110:3006"

# 1) Preflight should include:
#    Access-Control-Allow-Origin: ${ORIGIN}
curl -i -X OPTIONS "${API_URL}/auth/login/user" \
  -H "Origin: ${ORIGIN}" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type,authorization"

# 2) POST should also include Access-Control-Allow-Origin, even if status is 401
curl -i -X POST "${API_URL}/auth/login/user" \
  -H "Origin: ${ORIGIN}" \
  -H "Content-Type: application/json" \
  --data '{"apiClient":{"name":"probe","password":"probe"},"user":{"login":"probe","password":"probe"}}'
```

### Auth Operations

- Required auth env vars validated at startup: `JWT_SECRET`, `BOT_CLIENT_NAME`, `BOT_CLIENT_PASSWORD`, `WEB_CLIENT_NAME`, `WEB_CLIENT_PASSWORD`.
- Source IP lockout keying relies on Express `request.ip` with `trust proxy = 1` (single trusted proxy hop).
- Login normalization policy: `user.login` is normalized with `trim` + `lowercase` before credential lookup.
- Telegram lockout key uses normalized `telegram.id`; user lockout key uses normalized `user.login`.
- Login lockout policy: `5` failed attempts within `15` minutes => lockout for `15` minutes (keyed by source IP + normalized identity).
- Lockout semantics: the 5th failed credential is recorded and activates lockout; the 6th and later attempts are blocked.
- External login failures remain generic `401 Unauthorized` unless request is currently locked, in which case API returns `429 Too Many Requests` with `Retry-After` and `retryAfterSeconds`.
- `dom-web` BFF auth routes strictly allowlist request fields and return `400` for unknown keys.
- Internal logs classify failures with reason codes (`invalid_api_client`, `invalid_user_credentials`) for incident triage only.

Quick auth triage commands (`401` and lockout `429`):

```bash
API_URL="http://138.68.101.214:3003"

# 1) Service liveness
curl -i "${API_URL}/auth/ping"

# 2) Probe: valid apiClient + bad user credentials
curl -i -X POST "${API_URL}/auth/login/user" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: triage-valid-client-bad-user" \
  --data '{"apiClient":{"name":"domWeb","password":"<WEB_CLIENT_PASSWORD>"},"user":{"login":"__probe__","password":"__probe__"}}'

# 3) Probe: invalid apiClient
curl -i -X POST "${API_URL}/auth/login/user" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: triage-invalid-client" \
  --data '{"apiClient":{"name":"domWeb","password":"__bad__"},"user":{"login":"__probe__","password":"__probe__"}}'

# 4) Inspect structured auth failure reasons (on server)
pm2 logs domApi --lines 200 --nostream | grep "auth.login.failure"
```

One-time credential integrity audit:

```bash
# exits with code 2 when users with invalid/missing password hashes are found
npm run audit:auth-passwords
```

### Real-time WebSocket Events

- `auth-by-token` - Authenticate WebSocket connection
- `notifications/get-my` - Get user notifications
- `notifications/get-all` - Get all active notifications (API clients)
- `notifications/get-all-batch` - Get all active notifications as ACK payload (API clients)
- `notifications/add-received` - Mark notification as received

## 🧪 Testing

The project uses Jest for comprehensive testing:

- **Unit Tests**: Service and utility function testing
- **Integration Tests**: Module interaction testing
- **E2E Tests**: Full application workflow testing
- **Security Tests**: NoSQL injection prevention validation

Run with coverage to ensure code quality:

```bash
npm run test:cov
```

## 📋 Development Guidelines

### Code Conventions

- Follow existing patterns for new modules
- Use dual-schema approach (Joi + Mongoose) for validation
- Implement proper error handling and logging
- Add comprehensive tests for new features

### Security Best Practices

- Never bypass input validation or sanitization
- Validate all ObjectIds using `validateObjectId()`
- Use `safeFindParams()` for dynamic database queries
- Test security measures with attack vector simulations

### Module Creation

- Follow NestJS module structure
- Include proper decorators and guards
- Implement service-controller separation
- Add Joi validation schemas for all DTOs

## 📚 Related Docs

- [Docs index](./docs/README.md)
- [Working context](./docs/working-context.md)
- [Local development](./docs/specs/local-development.md)

## 📄 License

This project is private and unlicensed.

## 🤝 Contributing

1. Follow the existing code style and patterns
2. Add tests for new features
3. Ensure security measures are maintained
4. Update documentation as needed

---

Built with ❤️ using NestJS and TypeScript
