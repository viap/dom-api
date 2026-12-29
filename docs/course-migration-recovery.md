# Therapy course recovery and TLS verification

This guide covers recovery, initialization of an empty database and isolated tests. Follow the [one-time migration guide](prepare-client-entries.md) for a first migration on an existing installation.

## Operator connection for recovery and fresh installations

Use Node 22 and the verified installed build. Keep a separate private file for each endpoint. Set `MIGRATION_ENV` to the absolute path of the selected mode-0600 file. The recovery CLI reads `COURSE_PREPARE_MONGO_URL` (authenticated operator URI), `COURSE_PREPARE_DB` (explicit connection DB), `COURSE_EXPECT_DB`, `COURSE_EXPECT_HOST` and `COURSE_EXPECT_PROFILE_UUID` (independently approved database, hostname and profile collection UUID), and `COURSE_MIGRATION_KEY` (the original signing key for an existing receipt). For a migration made with the operator JSON, use the key kept in its private `migration.key` file. The commands below list any additional inputs. Keep settings and signing evidence outside the installation.

```sh
umask 077
cd "$CANDIDATE"
cli() { env -i PATH="$PATH" node --env-file="$MIGRATION_ENV" dist/psychologists/course-migration-cli.js "$@"; }
```

## Recover a prepared database on another standalone

An ordinary restart or compatible release uses the existing MongoDB schema version. A copied version is not proof of backup provenance or destination identity. Use `reattest` when restoring a prepared backup to a different host, DB name or domain collection UUID. Place the recovery settings below in the private source and destination files selected by `MIGRATION_ENV`. Both source and destination must be standalone MongoDB deployments that support the full raw BSON and catalog scan. The operation needs the original trusted signing key. Keep the original receipt, the matching archive, its independently approved SHA-256, and its signed source proof together in protected backup storage. A recovery point without this evidence cannot be authorized by this command.

### Capture the recovery point on the healthy source

1. Close ingress and fence and drain **all** data and catalog writers as in the [maintenance and backup procedure](prepare-client-entries.md#2-rehearse-freeze-and-back-up), including TTL deletion, index builds, jobs, supervisor restarts and maintenance clients. Keep the fence from before the dump through completion of the proof. For a planned move, account for every write until cutover. For disaster recovery, separately authorize the selected backup point and reconcile later writes under the recovery plan.
2. Set `COURSE_PREPARE_MONGO_URL` to a read-only connection with hostInfo, hello, listCollections, listIndexes and find access. Set `COURSE_PREPARE_DB`, `COURSE_EXPECT_DB`, `COURSE_EXPECT_HOST` and `COURSE_EXPECT_PROFILE_UUID` from the approved **source** inventory. Use the original key and source receipt. For both commands below, `COURSE_EXPECT_DOMAIN_UUIDS` is the separately confirmed sequence of four lowercase raw hex UUIDs, comma-separated without spaces, in this order: `psychologists,therapyrequests,therapysessions,users`. Have the database operator record catalog identities on the approved endpoint and reconcile them with the source or restore record. In an independently authenticated mongosh session on the chosen application database:

```javascript
print(db.getSiblingDB("admin").runCommand({hostInfo: 1}).system.hostname)
print(db.getName())
print(["psychologists", "therapyrequests", "therapysessions", "users"]
  .map(name => db.getCollectionInfos({name})[0].info.uuid.toHexString(false)).join(","))
```

3. Set `OPS` to an unused absolute path for a mode-0700 operations directory and use protected files. In the candidate installation, define `cli` as above. Use the source database name in `SOURCE_DB`. Create a new archive under the freeze and record its SHA-256 in the trusted backup inventory. Put the independently confirmed digest in the selected operator file as `COURSE_RECOVERY_ARCHIVE_SHA256`. Retain the exact receipt envelope bytes, including its trailing newline.

```sh
umask 077
cli ready "$OLD_RECEIPT"
mongodump --config="$SOURCE_TOOLS_CONFIG" --db="$SOURCE_DB" --archive="$OPS/current.archive"
shasum -a 256 "$OPS/current.archive"
cli recovery-proof "$OLD_RECEIPT" "$OPS/current.archive" "$OPS/current.proof" --confirm-frozen
```

The source must pass its original target-bound readiness check. Two full scans verify stable collection identities, typed document IDs, complete raw BSON, options and indexes. The proof signs a portable digest of that current state plus the exact receipt and archive digests. Keep it off the database host with the backup. A valid proof can be used later with the source offline.

### Destination TTL fence

The database operator starts the isolated destination with the following setting **before the first restore write**. The equivalent mongod startup argument used by the rehearsal is `--setParameter ttlMonitorEnabled=false`. Keep it effective across any restart. Record the independently authenticated endpoint and the result of the read-back before invoking `mongorestore`.

```yaml
setParameter:
  ttlMonitorEnabled: false
```

```javascript
const ttl = db.getSiblingDB("admin").runCommand({getParameter: 1, ttlMonitorEnabled: 1})
if (ttl.ok !== 1 || ttl.ttlMonitorEnabled !== false) throw Error("TTL fence missing")
```

This setting disables the mongod worker that deletes expired documents. Leave it disabled throughout restore, catalog verification, both full scans, receipt publication and successful `cli ready`. Preserve every TTL index and every document, including already expired sessions. If the fence was lost, retain the failed evidence and repeat the restore to a newly authorized empty, fenced destination. The TTL monitor cannot recover deleted rows. Production use requires separate authorization and MongoDB support guidance. [MongoDB server parameter reference](https://www.mongodb.com/docs/manual/reference/parameters/#mongodb-parameter-param.ttlMonitorEnabled)

Only the designated database operator, with the recovery owner's release authorization, restores normal TTL processing after recording successful verification, receipt and readiness and completing any frozen comparisons. Restore the normal startup setting and confirm `ttlMonitorEnabled: true` on the authorized endpoint. Overdue documents then expire through normal TTL processing. Record the release time and deletion counters. Subsequent full-content comparisons require a new frozen recovery point.

### Restore, reattest and switch explicitly

1. Independently authorize an empty isolated destination, establish the [destination TTL fence](#destination-ttl-fence) before starting mongorestore, keep traffic closed and restore the entire database. Use distinct protected Database Tools configs for the source and destination. The restore itself creates collections and writes data. Finish it and drain its writers before starting the read-only verifier. Keep the destination fenced through issuance and readiness verification.

```sh
mongorestore --config="$RESTORE_TOOLS_CONFIG" --archive="$OPS/current.archive" --stopOnError \
  --nsInclude="$SOURCE_DB.*" --nsFrom="$SOURCE_DB.*" --nsTo="$TARGET_DB.*"
```

2. Load the separately approved **destination** URI, host, database, profile UUID and four UUIDs into the same operator variables. Use the backup inventory's archive digest, the signed source proof and the original key. Select an unused absolute path for `NEW_RECEIPT` in a private directory on a filesystem supporting hard links and directory fsync.

```sh
cli reattest "$OLD_RECEIPT" "$OPS/current.archive" "$OPS/current.proof" "$NEW_RECEIPT" --confirm-frozen
cli ready "$NEW_RECEIPT"
```

The verifier checks the signed evidence, hashes the archive and compares two complete destination scans with the trusted source snapshot. It excludes UUIDs from the portable content comparison and verifies destination identity separately. Runtime classification uses the existing exact historical token list. Tokens bind keyed typed request identity and relationship facts, independent of host or UUID. The new receipt copies the original list, origin, schema, tool and cutover provenance. A new exception or damaged required link blocks issuance. Isolated diagnostics allowed by startup remain visible.

3. On a mismatch, incomplete scan, interrupted publication or changed catalog, keep the target fenced and retain the evidence. Reconfirm the approved backup, target, freeze and full restore. Never regenerate a source proof from the restored DB alone. Retry against the same evidence. Publication uses an exclusive private link and preserves every existing receipt. If the output already exists, authenticate and check it with `cli ready`; compare it with the authorized recovery record, or select a new unused path and repeat. A killed process may leave a mode-0600 `.course-recovery-*` file. Remove only confirmed abandoned temporary files after the process has stopped.
4. Complete the [recovery deployment binding](#recovery-deployment-binding) before admitting traffic or resuming deployments. Finish all frozen backup comparisons before launching the API, whose normal bootstrap can build application indexes. A fresh comparison after startup requires another empty, fenced restore destination.

## Rebind an unexpected standalone hostname change

Select the approved private operator file with `MIGRATION_ENV` before running the commands in this section.

Use `rebind-host` only when the original storage is still mounted on the same managed instance or its independently verified replacement host, with the same DB and all four domain collection identities. For a restored backup, use the source proof procedure above. A clone can retain the same UUIDs, catalog and permissions. Without a pre-change full-content proof the verifier can establish current stability and course invariants only.

1. The infrastructure owner must independently establish uninterrupted storage custody from the infrastructure inventory, volume attachment and incident records, rule out a clone, restore, or intervening unauthorized writes, and authorize this specific rebinding in writing. Record the original and new host identities, exact original receipt SHA-256 from trusted storage, database, domain UUIDs, new TLS endpoint and its trusted CA. The endpoint certificate and its private key must be under the infrastructure owner's control. If lineage or custody is uncertain, keep ingress closed. Recover from a separately approved frozen backup and proof, or re-establish the original endpoint after verifying its identity.
2. Fence and drain all data and DDL writers including TTL deletion, application and maintenance processes and external operators. Keep the freeze through both complete scans, exclusive receipt issuance and `ready`. For this mode the verifier also reads back the TTL fence. Record and retain the authorization, original envelope and key separately from the destination.
3. Load the approved `COURSE_EXPECT_HOST` (new hostInfo hostname), unchanged `COURSE_EXPECT_DB`, `COURSE_EXPECT_PROFILE_UUID`, `COURSE_EXPECT_DOMAIN_UUIDS` (in the order specified above), `COURSE_PREPARE_DB`, and original signing key. The independent approver deposits the JSON record below in protected operations storage and supplies its exact file SHA-256 via a separate authenticated approval channel. Set `COURSE_REBIND_APPROVAL_FILE`, the separately approved `COURSE_REBIND_APPROVAL_SHA256`, and `COURSE_REBIND_CA_FILE` (the trusted PEM CA). The digest binds the incident, receipt, new host, DB, TLS endpoint and CA in one approval. Use a fresh incident-specific approval for every execution window. Never derive the trusted approval digest from a file supplied by the affected server. Supply `COURSE_PREPARE_MONGO_URL` through the secret channel as a single `mongodb://user:password@endpoint:port/` URI with percent-encoded credentials and no options. The command uses a direct verified TLS connection and SCRAM-SHA-256 with authSource admin. Use a dedicated principal with read access to the entire application DB and hostInfo/getParameter privileges. Protect the trust file and approval values independently of the server. Self-reported hostInfo and matching UUIDs alone do not establish continuity.
Example approval shape. Replace the placeholders with values from the independent custody record. The endpoint must be a single DNS name or IPv4 address with explicit port.

```json
{
  "kind": "course-rebind-host-v1",
  "continuityRecord": "<approved incident and volume attachment record>",
  "receiptSha256": "<SHA-256 of original signed envelope bytes>",
  "host": "<approved new hostInfo hostname>",
  "database": "<original database>",
  "endpoint": "mongo-recovery.example.org:27017",
  "caSha256": "<SHA-256 of the approved CA PEM file bytes>"
}
```

4. Choose a new absolute output path in private operations storage distinct from every configured service receipt path. Run:

```sh
cli rebind-host "$OLD_RECEIPT" "$NEW_RECEIPT" --confirm-frozen
```

Both passes require the exact original live historical token set, including multiplicity, plus the original collection options and runtime invariants. Even a legitimately resolved token requires separate investigation for this operation. Current full BSON and catalog digests must agree between passes. The new signed envelope updates the deployment hostname. It omits the original cutover content fingerprint because it describes the current recovered state. Keep both receipts and their digests with the incident record. Existing outputs and interrupted publications follow the retry procedure above.

5. For `cli ready "$NEW_RECEIPT"` use the read-only destination connection with verified TLS and the trusted CA in its **normal MongoDB URI options**. Complete the [recovery deployment binding](#recovery-deployment-binding) and the TTL release procedure above.

### Recovery deployment binding

1. Keep deployment, restart and restore automation, including queued or older runs, paused until recovery is accepted. Record the approved endpoint, database, domain UUIDs, backup point, validated schema version and envelope digest. Preserve the prior configuration and both proofs in restricted operations storage.
2. If the approved endpoint changes, reconcile the existing `MONGO_URL`, `MONGO_DBNAME` and authorized credentials and TLS settings in both the GitHub production environment and the installed/effective API configuration. Check PM2 and shell overrides. Keep the signing key, receipt and expected target values in the operator environment only.
3. With ingress closed, run `cli ready "$NEW_RECEIPT"` against the independently verified target. After data, catalog, historical cases and indexes have been verified, confirm the completed version from the backup. For an approved prepared database that predates the version record, set `COURSE_MIGRATION_RELEASE` to the approved build and `COURSE_WRITER_LOCK_DIR` to the shared canonical mode-0700 lock directory. Run `cli adopt-prepared "$NEW_RECEIPT" --confirm-frozen` under the writer fence. Verify the exact compatible build, PM2 readiness and API smoke before releasing TTL processing or traffic. Repeat the configuration and health checks at the next authorized deployment.

## New production installation

Reserve a new dedicated database and authenticate to its independently confirmed deployment. Exclude all application, supervisor and external writers until verification and DDL finish. Confirm the expected name against provisioning records and verify that the target contains **zero namespaces**. Create just the default empty `psychologists` collection in that database as a provisioning anchor. Record its UUID independently before authorizing initialization. Supply the operator URI, prepare/expected DB, expected host, expected profile UUID and signing key from the operator connection instructions above. The following provisioning command runs in an authenticated `mongosh` session already selecting the approved database. Supply `COURSE_EXPECT_DB` and `COURSE_EXPECT_HOST` from independent provisioning records.

```js
const name = process.env.COURSE_EXPECT_DB;
const host = process.env.COURSE_EXPECT_HOST;
if (!name || !host || ['admin', 'local', 'config'].includes(name) || db.getName() !== name ||
    db.getSiblingDB('admin').runCommand({ hostInfo: 1 }).system.hostname !== host ||
    db.getCollectionInfos().length !== 0) throw Error('Fresh target mismatch');
db.createCollection('psychologists');
printjson(db.getCollectionInfos({ name: 'psychologists' })[0].info.uuid);
```

Record the UUID as 32 lowercase hex digits in the separate authorization. Before `init-fresh`, have the database operator disable TTL deletion on the approved MongoDB and confirm `ttlMonitorEnabled: false` using the [TTL fence procedure](#destination-ttl-fence). Keep the host/name/UUID binding and the writer and TTL fences through verification, index creation and `finalize`.

Before `finalize`, put the exact approved release in `COURSE_MIGRATION_RELEASE` and the absolute canonical path of the shared private mode-0700 lock directory in `COURSE_WRITER_LOCK_DIR` in the selected operator file.

```sh
READY_RECEIPT="$OPS/course-receipt"
cli init-fresh "$READY_RECEIPT" --confirm-empty-frozen
cli ready "$READY_RECEIPT"
# Create and verify the four indexes from the migration guide before publishing.
cli finalize "$READY_RECEIPT" --confirm-frozen
```

Use the exact reviewed release for initialisation. Publish the completed version before starting it on the fresh database. Restore TTL processing and open traffic after the [startup checks](prepare-client-entries.md#4-verify-indexes-start-and-reopen).

The initializer requires the single empty anchor with default options and only its primary index. It checks the UUID before creating the other three domain collections, rechecks the empty catalog and issues a `fresh-install` proof with no historical migration or backup claim. An absent namespace set, foreign anchor, existing documents or extra namespaces refuse initialization. Ordinary startup never initializes production. If initialization is interrupted, keep writers fenced, preserve the catalog and any proof, and verify the target and operation outcome. An incomplete, never-opened installation can be reprovisioned under a new explicit authorization and UUID. Never remove collections or reuse a receipt as automated recovery. Complete separate DDL and smoke before opening traffic.

## Development

For [daily development](specs/local-development.md#daily-startup), use `NODE_ENV=dev` and either `npm run start:dev` or `npm run start:debug`. Both pass the required `--course-local-development` flag. The authenticated local path requires exactly `MONGO_DBNAME=domData`, nonblank `MONGO_INITDB_ROOT_USERNAME` and `MONGO_INITDB_ROOT_PASSWORD`, and a writable standalone on loopback port 27017 with the supported v1 marker and all four domain collections. A normal restart needs no receipt, migration key or TTL change.

Only after a separately authorized full reset, follow the [fresh installation procedure](specs/local-development.md#local-domdata-recovery) for an already empty local target.

The synthetic path still requires numeric loopback with an explicit port, no MongoDB credentials and `dom_course_dev` (optionally suffixed with an underscore and 24 lowercase hex digits). It accepts an empty database and checks all four domain namespaces and invariants without exceptions on restart. To verify signed historical cases on an isolated copy, use the operator CLI and proof for that local target.

### Run the isolated recovery rehearsal

From the API checkout use Node 22, installed dependencies, a running Docker daemon, OpenSSL and the `mongo:7.0` image. The tests publish ephemeral IPv4 loopback ports, generate their own CAs and use only disposable standalone databases. To verify an already built production-only installation, set `COURSE_RECOVERY_TEST_DIST` to its absolute compiled `dist` directory. Clear this override when verifying the checkout's own build.

```sh
npm run build
COURSE_RECOVERY_DOCKER=1 node --test scripts/course-recovery.test.js
COURSE_RECOVERY_DOCKER=1 node --test scripts/course-rebind-tls.test.js
```

The first command after the build exercises populated restore, historical tokens, provenance, TTL, drift between scans, interrupted publication and same-storage rebind. Unsupported topology responses are exercised with synthetic hello replies. The TLS suite runs the compiled CLI against authenticated MongoDB and records client socket and driver outcomes before the CLI sanitizes errors. Its positive control issues a signed receipt.

The ordinary deployment workflow runs its existing script-test command without forcing Docker recovery/TLS. Run the two suites separately when changing migration or recovery. Without the flag they report the Docker tests as skipped. Retain the separate passing output with zero skips, including receipt authentication and both certificate negatives. A representative production-copy rehearsal requires separate approval.

## Recovery boundaries

- **Before migration writes**, a verified unchanged DB can return to its previous stack after an operator-controlled release of maintenance.
- **After migration-only writes**, keep all other writers fenced. Restoring the verified complete DB backup and catalog, checking raw/data and analytics proofs again, and explicitly authorizing the old stack are prerequisites for reverting. Never mix an old API with the prepared schema as an automatic response to failed health checks.
- **After new application writes, or whenever their absence is uncertain**, stop ingress and fence writers, take a fresh backup and preserve all later changes. Recover forward with compatible code or an expressly approved reconciliation. Replaying the old DB backup over later data would lose those writes. The cutover release keeps automatic binary rollback and its legacy manual rollback script disabled. A later compatible A-to-B rollback can be considered only with authenticated artifact provenance, evidence that A accepts the same receipt/schema, compatibility with writes made by B and tested fenced recovery. The current deployment job cannot prove these conditions from an installation-directory backup. Keep historical runs and independent operator paths that predate the rollback refusal out of the approved recovery procedure.
- **OPENING_BUSY**. For an acceptance or transition with a resumable operation, retry the same request, choice/version and identity. For an unfinished manual form, send the same form and original `operationId` (24 hex). Keep the key through lost responses. A completed unkeyed redelivery can safely return `MANUAL_COMMAND_REPLAY`. For an unresumable reservation, fence every former writer first, take a backup, identify the single profile, client, operation, requested change, generation, intent and current roster on the primary. Verify materialized request/card/account facts and any receipt. Prefer completing the same operation. For a definitively abandoned operation obtain a reviewed, target-specific CAS matching exactly the observed token and generation, removing only its fields and advancing its generation. Re-read all participants. Never delete an account as compensation.
- **Confirmed session insert and failed marker cleanup**. The API returns the saved session and logs `SESSION_MARKER_RELEASE_UNCONFIRMED` with its technical session ID. Locate the exact marker and follow the recovery procedure below. A lost HTTP response can still leave the caller uncertain about creation.
- **Pending session insert**. Capture the marker's session ID, owner, client and entry. Look up that exact BSON session ID on the primary and compare all normalized links and the manual request state. A matching durable session protects deletion and permits removal of only that exact marker via a conditional update on the owning profile. When the insert may still arrive, keep the marker. An absent result allows cancellation only after fencing and draining every original writer and proving its insert can no longer land. Take a fresh backup; require a reviewed targeted CAS, preserve the monotonic deletion generation and verify session/card state on reread. No TTL or age-based unlock applies.
