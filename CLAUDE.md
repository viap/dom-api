# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a NestJS-based REST API for a therapy/psychology practice management platform. The application manages psychologists, therapy sessions, therapy requests, users, bookings, and notifications — with WebSocket support for real-time communication.

## Development Commands

```bash
# Development
npm run start:dev          # Start in watch mode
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

## Architecture

### Core Framework
- **NestJS**: TypeScript-based Node.js framework with decorators and dependency injection
- **MongoDB**: Database with Mongoose ODM
- **JWT Authentication**: Token-based auth with role-based access control
- **WebSocket Gateway**: Real-time notifications via Socket.IO

### TypeScript Path Alias

`tsconfig.json` maps `@/*` → `src/*`. Always use this alias for cross-directory imports:

```typescript
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { Role } from '@/roles/enums/roles.enum';
```

Never write deep relative imports like `../../../../common/utils/mongo-sanitizer`.

### Authentication & Authorization

- Working JWTs use `purpose=admin-role` and `sub`, without `userId`. AuthGuard revalidates the real Web Admin and projects one role. Never save the clone. Keep original expiry and mode outside refreshable claims.
- Opt in each admin UI handler with `@AdminRoleAccess()` and require both Admin and selected role in effective `@Roles`. Without `@Roles`, declare explicit allowed roles in the marker. Update the access matrix and test both ordinary and restricted calls.

Password writes use a single conditional MongoDB update over the verified credential state. Preserve the signed authentication method and original credential version through refresh. Keep hashes, rotation flags and credential versions out of user DTOs.
- Global AuthGuard and RolesGuard applied to all routes
- JWT tokens with 1-day expiration
- Telegram-based authentication supported
- API client authentication with name/password
- Role-based access control (User role default)

### Roles Enum

All roles are defined in `src/roles/enums/roles.enum.ts`:

```typescript
export enum Role {
  User            = 'user',
  Admin           = 'admin',
  Editor          = 'editor',
  Psychologist    = 'psychologist',
  Accountant      = 'accountant',
  Tenant          = 'tenant',
  CommunityMember = 'community_member',
}
```

Default role for new users is `Role.User`.

### Database Schema Architecture

- Every writer of `Psychologist.clients` must use raw entry identity and the
  `CourseOpening` generation/operation fence for that psychologist and user.
  Single-document manual admission checks the generation and increments it in
  the write. Multi-document opening commands persist their intent, resume the
  same IDs and release only their own fence. Historical preparation uses
  array snapshot CAS. See `docs/prepare-client-entries.md`.

- Therapy-request assignment writers share `therapy-request-assignment` and `TherapyRequestClock`; keep assignment and course revisions independent, preserve the original creator, and classify raw forward/reverse source links before choosing an ordinary or linked write. BOT decisions retain their original selection through CAS; continuation authorizes only its captured acceptance operation.
- `therapy-reminders-v1` uses independent stage grants and durable result history. Linked grants retain the Application delivery fence and lifecycle reconciliation; `unknown` never permits an automatic resend. The reminder import CLI calculates without writes or workers and applies only through the same fenced transitions. See `docs/therapy-request-reminders.md`.
- BOT linked management uses the D7 source reservation and captured assignment/course/handoff selection. Only Admin or the original Editor author may manage pending pairs; BOT deletion is Admin-only. Manual archive markers retain real actors and operation IDs, separately from system markers. Return-author duties survive reminder resets and use recipient-only MESSAGE receipts; exclude only that saved author from the independent coordinator followup. See `docs/therapy-request-reminders.md`.

All entities use Mongoose schemas with two types:
1. **Mongoose Schemas**: Data models (e.g., `user.schema.ts`, `psychologist.schema.ts`)
2. **Joi Validation Schemas**: Request validation (prefixed with `joi.`, e.g., `joi.create-user.schema.ts`)

### Key Modules

- Event registration writers use `EventRegistrationService` and the dedicated connection from `MongoConnectionsModule` (one shared URI/options input per pair). Acquire Events in ID order before the Application; never issue primary-connection work inside that fence. Intake publishes a validated snapshot by replacing its own raw `intakePending` placeholder, without upsert. Recovery requires stopped-owner proof, the 5-second drain and a target generation CAS before release; failed release never changes confirmed intake success.
- Event update/delete require `registrationOperation: null`; media-only CAS is exempt and must preserve the marker. Keep `registrationOperation` and `registrationRevision` out of every Event projection. Both registration counters exclude `intakePending` and `registrationCancelledAt`; explicit restore additionally uses the current policy transition as a MongoDB `$$NOW` deadline.
- Registration recovery also scans orphan `Application.registrationWrite`: require stopped-owner proof from the original key, the 5-second drain, no Event marker, and key/generation CAS with a registrationGeneration increment. Isolate recovery rows, including intakePending and pending editor writes; cursor batches must not starve later rows.
- Drain recovery sweeps in `beforeApplicationShutdown` while MongoDB is open. Preserve raw BSON values in editor comparisons and the original HTTP status on terminal error replay.
- Approved plan §5.4 (3–4) and the OpenSpec service-notification decision close grants for the entire payload. A single A+B message cannot be granted for B alone because Bot sends the full preloaded text. Count it in the trash preview and keep its public status inactive even after restore. A separate B-only message has its own ID and remains independent. An unknown assignment blocks a repeat for the same duty and revision. Visibility commands still check all unresolved deliveries.
- Notification create/update requires every referenced Application to exist in the inbox under a delivery fence. Missing-parent compatibility belongs only to historical dispatch; addReceived returns boolean false for busy/hidden/closed dispatch, while new links fail with coded 404 or retryable 409.
- Application inbox readers use `inboxApplication()` (no trash or intakePending); recovery uses an explicit source policy. Public intake returns `publicApplicationDto` from the creation snapshot, never a Mongoose document. Preserve the A1 HTTP snapshots when extending schemas.
- Visibility commands use `ApplicationLifecycleService`: preserve current status, publish an actor-bound receipt before releasing the exact owner/generation, and resume admitted phases after outages. Use `application-registration.ts` for shared Event facts and `EventRegistrationService` for serialized participation writes; require the A5 gate before shipping registration restore. See `docs/applications-inbox-lifecycle.md`.
- Permanent removal is Admin-only. Ship it last, after separate owner acceptance. Check protocol history and reverse links under the Application fence, close further grants, remove only verified creation copies, then CAS-delete the parent last. Record intent before grants close, ready before delete, and confirmation afterwards. Never store the application body in the 90-day journal. See `docs/application-deletion-journal.md`. Only the two-scope Admin preview can confirm absence. Never reactivate a closed notification ID. Only Admin history exposes the delivery restriction. Create a separate message for remaining recipients. See `docs/applications-inbox.md` and `docs/applications-inbox-lifecycle.md`.
- Store replies before waiting for a parent reservation. Resume reply effects by message ID and visibility generation. Preserve the first audience and the unique creation/reply event. Block a new personal grant until the previous grant is resolved. A late report updates only its own history.
- Quick status uses `statusControl` / `statusEffects`, a strict version and an actor-bound operation key. Editor receipts are inserted under `writeAttempt` with applicationId before result; transfer ownership atomically to activeSave/reservation, publish the receipt before releasing it. Derive capabilities from roles. Check every command, including journal availability for purge. Event and messaging fences remain separate rollout gates.

**Core Business Logic:**
- `psychologists/`: Psychologist profiles, clients, session durations, education
- `therapy-sessions/`: Individual therapy session management
- `therapy-requests/`: Therapy request handling
- `users/`: User management with contacts and roles
- `notifications/`: Notification system with WebSocket integration

**Infrastructure:**
- `auth/`: JWT authentication, Telegram auth, API client validation
- `api-clients/`: API client management for external integrations
- `ws/`: WebSocket gateway for real-time communication
- `roles/`: Role-based access control with decorators and guards

### Media Reference Cleanup

When a media item is deleted, `MediaService.remove()` cleans up all references inside a MongoDB transaction. MediaModule imports the foreign schemas directly (Page, DomainEvent, Person, Partner) to avoid circular module dependencies.

**Key file:** `src/media/media.service.ts` — contains `cleanupPageReferences`, `cleanupEventReferences`, `cleanupPeopleReferences`, `cleanupPartnerReferences`.

When adding a new entity that references media, add a new cleanup method in `MediaService` and register the entity's schema in `MediaModule`.

### Global Providers

These are registered once in `AppModule` and apply to every route automatically. Never add them to individual controllers.

| Type | Class | Effect |
|---|---|---|
| `APP_GUARD` | `AppThrottlerGuard` | Global rate limit (300/min per user, Telegram id or IP); anonymous reads only where `@Throttle` is set |
| `APP_GUARD` | `AuthGuard` | Validates JWT, loads the user and sets `req.user` / `req.userContext` with current database roles |
| `APP_GUARD` | `RolesGuard` | Enforces `@Roles()` decorator |
| `APP_INTERCEPTOR` | `TimezoneInterceptor` | Normalises timezone across requests |
| Middleware | `SanitizationMiddleware` | Strips MongoDB operators from all input |

### Validation Pattern

The project uses a consistent dual-schema approach:
- **Joi schemas** for request validation via custom `JoiValidationPipe`
- **Mongoose schemas** for database modeling
- Ownership checks: `TherapyRequestsGuard` (by `psychologistId`/`therapyRequestId` route params), `@IsMyTherapySessions`, `@IsMyBooking`
- `EntityCollection.columns` uses a feature-local custom `mongoose.SchemaType` with an explicit `null` validator so its exact heterogeneous scalar contract rejects coercion. Do not register that type globally or replace this field with `Mixed`; arbitrary Joi-owned payloads may still use `Mixed` where intended.

### Public EntityCollection ordering

- Preview cancellation is execution state, separate from ordering identity. Propagate disconnect signals through preview admission and cursor cleanup; only typed overload/deadline failures permit public Default fallback.


- Conversion owns persisted owner/path identity and private runtime dependencies; generic query helpers own scan admission. Event list/bulk uses Dynamic Default, while details permit Random with isolated overload fallback. See shared API contracts and the availability validation procedure for operational limits.


### Adding a New Module

1. Create the directory structure under `src/[feature]/` (see AGENTS.md for the full layout).
2. Define the Mongoose schema class with `@Schema` / `@Prop` decorators.
3. Create at least one Joi validation schema (`joi.create-[feature].schema.ts`).
4. Register the schema in the module with `MongooseModule.forFeature(...)`.
5. Import cross-module dependencies by adding their modules to `imports` — never import service files directly.
6. Add the new module to the `imports` array of `AppModule`.
7. Update both `CLAUDE.md` and `AGENTS.md` if the new module establishes a pattern others should follow.

### Single-process constraint

The rate limiter (`AppThrottlerGuard`), login attempt counters (`AuthLoginAttemptsService`) and WebSocket socket maps (`WsGateway`) keep state in process memory. They are correct only with one pm2 instance in fork mode (`ecosystem.config.js`). Scaling out requires moving that state to a shared store first.

### Configuration
- Environment variables loaded from `config/.env`
- MongoDB connection with credentials from environment
- WebSocket port configurable via `WEBSOCKET_PORT` (default: 3004)
- Application port from `PORT` environment variable

### Real-time Features
The WebSocket gateway (`src/ws/`) serves only dom-bot:
- The handshake must carry the bot API client; other sockets are disconnected
- `notifications/get-all-batch`: active notifications with `eligibleUserIds` for the user ids the bot sends
- `notifications/add-received`: the bot confirms delivery for a `userId`; the audience is rechecked

### Testing Setup
- Jest for unit testing
- Supertest for e2e testing
- Coverage reporting configured
- Test files follow `*.spec.ts` pattern

## Environment Variables

All variables are loaded from `config/.env` via `ConfigModule.forRoot({ envFilePath: cwd() + '/config/.env', isGlobal: true })`.

| Variable | Purpose |
|---|---|
| `PORT` | HTTP server port (default: 3003) |
| `WEBSOCKET_PORT` | Socket.IO port (default: 3004) |
| `CORS_ORIGINS` | Comma-separated exact frontend origins. Only `NODE_ENV=dev` enables the optional range `http://localhost:3000-3999`. |
| `PUBLIC_WEB_URL` | Telegram-compatible site origin used for both links in application notifications |
| `TELEGRAM_BOT_USERNAME` | Telegram bot username, without `@`, used to build public contact-link deep links |
| `APPLICATION_MESSAGING_ENABLED` | Enables application-scoped official Telegram queueing, delivery reports, and reply ingestion; defaults off |
| `MEDIA_USAGE_WEB_ORIGINS` | Required comma-separated exact HTTP(S) Web origins for manual media usage checks |
| `MEDIA_USAGE_API_BASE_URLS` | Required public API bases with optional path prefix, or explicit `none`; validated before deployment/restart |
| `MONGO_URL` | MongoDB connection string |
| `MEDIA_READ_FALLBACK_DIR` | Optional, ignored unless `NODE_ENV=dev`: absolute `uploads` dir read when a media file/thumbnail is missing under `./uploads` (worktree previews reuse the main checkout's media). Never written or deleted. Previews share the main database: media uploaded in a preview has its file only in that worktree, and deleting media in a preview removes the record for the main API too |
| `MONGO_DBNAME` | Database name |
| `MONGO_INITDB_ROOT_USERNAME` | MongoDB auth username |
| `MONGO_INITDB_ROOT_PASSWORD` | MongoDB auth password |
| `JWT_SECRET` | Secret for signing/verifying JWT tokens |

Never hardcode any of these values in source files.

## Security

### MongoDB NoSQL Injection Prevention
The application implements comprehensive protection against NoSQL injection attacks through multiple layers:

**Global Middleware Protection:**
- `SanitizationMiddleware` - Automatically sanitizes all incoming requests (query, body, params)
- Applied to all routes via `AppModule` middleware configuration

**Validation Pipeline:**
- Enhanced `JoiValidationPipe` with built-in sanitization before schema validation
- Removes MongoDB operators (`$where`, `$ne`, `$regex`, etc.) from user input

**Service-Level Protection:**
- `validateObjectId()` - Validates MongoDB ObjectId format before database queries
- `sanitizeQueryParams()` - Sanitizes query parameters in service methods
- `validateRoles()` - Validates role arrays against injection
- `sanitizeDateRange()` - Sanitizes date range parameters

**Protected Service Methods:**
- All `findById()` calls validate ObjectId format
- Query parameter methods use `safeFindParams()` 
- Date range queries use `sanitizeDateRange()`
- Role-based queries use `validateRoles()`

**Key Security Files:**
- `src/common/utils/mongo-sanitizer.ts` - Core sanitization utilities
- `src/common/middleware/sanitization.middleware.ts` - Global request sanitizer
- Comprehensive unit tests ensure attack vector coverage

**Usage in Services:**
```typescript
// Safe ObjectId validation
const validId = validateObjectId(userId);
if (!validId) return null;

// Safe query parameters
const safeParams = safeFindParams(queryParams);
const results = await this.model.find(safeParams);

// Safe date ranges
const { from, to } = sanitizeDateRange(fromParam, toParam);
```

### Security Best Practices
1. **Never bypass validation** - All user input must go through sanitization
2. **Validate ObjectIds** - Use `validateObjectId()` for all ID parameters
3. **Sanitize query objects** - Use `safeFindParams()` for dynamic queries
4. **Test security measures** - Run security-focused unit tests regularly
5. **Monitor for bypasses** - Watch for attempts to circumvent sanitization

### Key Decorators & Utilities Quick Reference

| Decorator / Utility | Import | Purpose |
|---|---|---|
| `@Public()` | `@/auth/decorators/public.decorator` | Opt route out of global AuthGuard |
| `@Roles(...roles)` | `@/roles/decorators/role.docorator` | Require one of the listed roles |
| `@GetUserContext()` | `@/common/user-context/user-context.decorator` | Inject `UserContext` into a param |
| `@GetUser()` | `@/common/user-context/user-context.decorator` | Inject full `UserDocument` into a param |
| `@IsMyTherapySessions()` | `@/therapy-sessions/decorators/is-my-therapy-session.decorator` | Owner-only access for therapy sessions |
| `@IsMyBooking()` | `@/booking-system/bookings/decorators/is-my-booking.decorator` | Owner-only access for bookings |
| `validateObjectId(id)` | `@/common/utils/mongo-sanitizer` | Validate & return safe ObjectId string |
| `safeFindParams(params)` | `@/common/utils/mongo-sanitizer` | Sanitize dynamic query objects |
| `sanitizeDateRange(from, to)` | `@/common/utils/mongo-sanitizer` | Sanitize date range query params |
| `parsePaginationLimit(v)` | `@/common/utils/pagination` | Parse limit param (1–100, default 20) |
| `parsePaginationOffset(v)` | `@/common/utils/pagination` | Parse offset param (0+, default 0) |
| `JoiValidationPipe(schema)` | `@/joi/joi.pipe` | Validate + sanitize request body |

# important-instruction-reminders
Do what has been asked; nothing more, nothing less.
NEVER create files unless they're absolutely necessary for achieving your goal.
ALWAYS prefer editing an existing file to creating a new one.
NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested by the User.

- Hero button consumers use `getHeroItemButtons`: a present `buttons` array (including empty) overrides legacy `button`. Missing `isVisible` means visible; keep hidden buttons in editor/write traversal and filter only public actions. New editor saves emit arrays. Release API support before the editor; no backfill is required. Rollback is lossy: older readers cannot reliably display new arrays and older editor saves may discard them; see workspace `ai-context/api-contracts.md`.

- Follow the [CMS button-size contract](../ai-context/api-contracts.md#cms-button-size) for the common `ComponentSize` vocabulary, persistence, validation, and rollout.
