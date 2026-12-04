# Offline cutover for therapy course identity

Use Node 22 and the *same compiled migration tool* for planning, apply and cutover verification. The CLI reads the process environment. The API also loads its normal `config/.env`. All paths below refer to the candidate installation or to restricted operations storage outside the application directory. Run a production-copy rehearsal and obtain separate release authorization before using these commands on working data.

## 1. Establish the target and operating window

Record the deployment's trusted MongoDB host identity (the value of `hostInfo.system.hostname`), database name and the raw hexadecimal UUID of its psychologists collection from the infrastructure inventory. Verify these independently on the intended deployment. Host and UUID checks supplement authenticated connection/TLS and network isolation. A clone can carry the same UUIDs. Rehearse failover behavior for a replica set. The CLI connects to one writable primary and fails closed on an unexpected host.

Supply the following variables through the operations secret channel. Use dedicated read credentials for inventory, proof and startup where the deployment allows it. The preparation principal needs read/listCollections/listIndexes/hostInfo privileges and, for apply, update privileges on psychologists and therapyrequests. Keep the MongoDB URI and HMAC key out of command arguments, Git, shell tracing and tickets.

| Environment | Value |
| --- | --- |
| `COURSE_PREPARE_MONGO_URL`, `COURSE_PREPARE_DB` | Operator connection and explicit application database |
| `COURSE_EXPECT_HOST`, `COURSE_EXPECT_DB`, `COURSE_EXPECT_PROFILE_UUID` | Independently confirmed host, DB and lowercase hex UUID |
| `COURSE_MIGRATION_KEY` | Random private key of at least 32 characters, also available to the API for the signed receipt |
| `COURSE_MIGRATION_RELEASE`, `COURSE_BACKUP_REF` | Immutable release/artifact identity and the verified backup reference |
| `COURSE_WRITER_LOCK_DIR` | Absolute canonical path to a mode-0700 directory on the **same filesystem for every migration writer** |
| `COURSE_MANIFEST_SHA256` | Reviewed digest from the separate approval record |
| `COURSE_READY_FILE` | Absolute path to the verified, read-only-to-the-service receipt outside the replaceable installation |
| `MONGO_URL`, `MONGO_DBNAME` | Actual API connection and DB. Existing separate Mongo username/password settings continue to apply |

Set `OPS` to the approved private directory, `CANDIDATE` to the exact release and `REMOTE_TARGET` to the installation path used by the deployment job. Package prerequisites and preliminary read-only audit:

```sh
umask 077
cd "$CANDIDATE"
npm ci --omit=dev
cli() { node dist/psychologists/course-migration-cli.js "$@"; }
cli inventory
```

Exit 0 indicates a completed operation. Inventory exits 1 for unfinished data and still emits the blocking codes, counts, bounded keyed examples and restore proof. Inspect all codes. The planner can handle absent card IDs and provable absent reverse links. Any other blocking issue requires investigation. CLI errors return 1. Files are created exclusively, so preserve each run's filenames. A signed manifest contains linkable technical IDs and per-document keyed baseline hashes.

## 2. Rehearse, freeze and back up

1. On an authorized isolated restore, disable notifications and background jobs. Measure all scans, peak memory, disk use, index builds, API pre-bootstrap time and backup recovery time. Measure with production-sized embedded rosters. Confirm support for every BSON representation, topology, namespace type and collection option. Confirm PM2's configured startup and CI health-check windows are sufficient.
2. Under approved maintenance, close ingress and stop bot polling, frontend mutation traffic, APIs, WebSockets, workers, cron, queue consumers, backfills and direct DB writers. Fence old credentials and supervisor restarts on **all** hosts. Disable scheduled deployments, old workflow revisions, external redeployment and restore jobs. Check TTL activity, replication state and in-flight DB operations with the operator. Keep only the designated migration writer authorized. The CLI lock serializes cooperating processes. It cannot fence external writers or a second unrelated lock directory.
3. Install the rollback interlock outside the replaceable directory under operator control, before migration writes. Verify that the deployment user can read it and cannot remove or replace it. Keep it in force after reopening.

```sh
printf 'course-schema-v1 %s\n' "${REMOTE_TARGET%/}" > "$OPS/cutover-interlock"
install -m 0444 "$OPS/cutover-interlock" "${REMOTE_TARGET%/}.course-cutover"
```

4. Back up the entire application DB and its indexes and options under the continuous freeze. Use the site's established topology-consistent backup procedure. The following Database Tools commands apply to a quiescent standalone. `SOURCE_TOOLS_CONFIG` and `RESTORE_TOOLS_CONFIG` are separate private mode-0600 MongoDB Tools configuration files containing the respective authenticated URI. The restore configuration must address a verified, isolated, empty destination with the [TTL fence](#destination-ttl-fence) already verified. Use separate operator authorization for a different topology or any restore over existing data.

```sh
mongodump --config="$SOURCE_TOOLS_CONFIG" --db="$COURSE_EXPECT_DB" --archive="$OPS/database.archive"
sha256sum "$OPS/database.archive" > "$OPS/database.archive.sha256"
sha256sum -c "$OPS/database.archive.sha256"
mongorestore --config="$RESTORE_TOOLS_CONFIG" --archive="$OPS/database.archive" \
  --nsInclude="$COURSE_EXPECT_DB.*" --nsFrom="$COURSE_EXPECT_DB.*" --nsTo="$CLONE_DB.*" --stopOnError
```

5. Run `cli inventory` on source and restore with their **own** target bindings and the same HMAC key. Save stdout in private `$OPS/source.json` and `$OPS/clone.json`. When inventory exits 1, confirm stdout contains a completed inventory and inspect its cases. Compare the `restoreProof` values as below. This compares all collection names, options, index specs, typed ID sets and complete raw documents while allowing independent collection UUIDs on the restore. Capture the same authorized analytics reader on both clones with one fixed UTC time/window, cohort and roles. Preserve decoded XLSX sheet order, dimensions, cells, values/types, formulas and monetary formats. Record authorization, time and recovery measurements privately.

```sh
jq -e -s 'length == 2 and (.[0].restoreProof | type == "string") and .[0].restoreProof == .[1].restoreProof' "$OPS/source.json" "$OPS/clone.json"
```

An application-directory backup supplies application files only. The MongoDB archive, credentials, verified restore and evidence are independent release prerequisites.

## 3. Plan, apply and verify while fenced

Restore the **source** binding. Capture before analytics from the isolated restored copy using a read-only account. Confirm the backup reference includes the archived checksum. Inspect the expected operations and historical cases in restricted storage.

```sh
cli plan "$OPS/manifest" > "$OPS/plan-summary.json"
sha256sum "$OPS/manifest"
# Supply the independently reviewed digest through the operations environment.
test "$(sha256sum "$OPS/manifest" | cut -d' ' -f1)" = "$COURSE_MANIFEST_SHA256"
cli apply "$OPS/manifest" --confirm-frozen
cli verify "$OPS/manifest" "$COURSE_READY_FILE"
cli apply "$OPS/manifest" --confirm-frozen
cli inventory
cli ready "$COURSE_READY_FILE"
```

The repeat must return `{"entryIds":0,"reverseLinks":0}`. An incomplete run resumes with the original manifest and exact binary. Reopen connections after an unknown result. Full baseline and catalog checks run before apply, before entering the reverse-link pass and after apply. CAS has at most three attempts per document. Drift, lock contention and unknown representations stop the run. An interrupted process may leave the lock directory. Remove **only the identified empty per-UUID lock** after all migration writers have been fenced and the operator has checked the protected manifest, process state and database images.

The only writes are dotted additions to BSON-absent `clients[i].clientEntryId`, and one update to an accepted request adding its absent `clientEntryId` and incrementing `courseRevision` exactly once. A missing revision becomes BSON Int32 1. Existing supported numeric types are retained. Existing IDs retain type and spelling. No session, account, `courseVersions`, history, price or timestamp is written. No array mutation, replacement, insert, delete or upsert is part of the migration.

Compare after analytics on an isolated copy of the verified result to the before cohort. Require unchanged rows and denominators including accepted-with-zero and pending, session counts/hours, prices/commissions/currencies and workbook contents. Inventory must contain no blocking cases. A baseline accepted orphan or pending request with a historical meeting may be admitted only as a recognized, restricted case. All other unproven conflicts stop this implementation. A new or different such case blocks startup.

## 4. Verify indexes, start and reopen

Inspect the existing catalog and collection default collation on the restore first. After the final preservation replay, build the three collated lookup indexes and the pending-acceptance index under **separate DDL authorization**. Perform this step before starting the candidate, since Mongoose can initiate index work when models initialize. Use the authenticated shell on the already verified database:

```js
const opts = { sparse: true, collation: { locale: 'en', strength: 2 } };
db.psychologists.createIndex({'clients.clientEntryId': 1}, {...opts, name:'course_entry_ci'});
db.psychologists.createIndex({'clients.therapyRequest': 1}, {...opts, name:'course_forward_ci'});
db.therapyrequests.createIndex({clientEntryId: 1}, {...opts, name:'course_reverse_ci'});
db.therapyrequests.createIndex({'acceptance.owner': 1, 'acceptance.userId': 1},
  {name: 'acceptance.owner_1_acceptance.userId_1', partialFilterExpression: {acceptancePending: true}});
db.psychologists.getIndexes();
db.therapyrequests.getIndexes();
```

Retain legacy simple indexes. Check same-name conflicts, equivalent collated indexes under other names, actual sparse/nonunique options, operation collation and unhinted `executionStats`. Compare results for string and ObjectId references, both OR arms, mixed-case, misses, duplicates, large batches and long rosters. Halt on conflicting catalog definitions. The frozen manifest includes the pre-DDL catalog, so archive its completed proof first. Readiness checks domain UUIDs and options independently of that separate DDL.

Provide the verified receipt and expected binding through the protected API environment and GitHub deployment secrets. Start the candidate behind closed ingress using the existing PM2 deployment entry point. Check `curl -fsS "http://127.0.0.1:$PORT/auth/ping"`, actual PM2 process/release, WebSocket startup and worker state. Check healthy course reads, scoped refusals, role-filtered data and analytics. The API rescans the current identity graph before importing its application module. Normal post-release records and valid pending operations can pass. Keep the reviewed bot fenced until its separately authorized contract handoff and acceptance complete. Reopen traffic in the approved release window and record the first compatible product write.

## Receipt and startup lifecycle

The signed envelope contains the JSON payload and its HMAC-SHA256. Format 1 supports exactly course schema 1. The payload records the issuing tool hash, origin, deployment, database, domain collection UUIDs and keyed collection options. An offline proof also retains the cutover release and backup reference. Exact compiled tool bytes bind the offline manifest. A compatible API release reuses the same protected key and receipt after ordinary writes. Supply `NODE_ENV=prod` and `COURSE_LAUNCH_MODE=prepared`. PM2 and `npm run start:prod` also pass `--course-production`. Missing or contradictory modes fail before importing AppModule.

| At startup | Outcome |
| --- | --- |
| Missing proof/config, bad MAC, wrong deployment/DB/UUID/options, unsupported format or schema | Refuse before opening listeners |
| Missing/duplicate entry ID, inconsistent forward/reverse link, invalid course or reservation shape, missing participant on a published card, inconsistent session attribution | Refuse before opening listeners |
| Previously attested accepted request without a card, or pending request with a specifically attested historical meeting | Isolate the course. Acceptance/mutations check raw links. An unrecognized case or a new historical meeting blocks startup |
| Well-formed deleted applicant distinct from the published client, ownerless empty profile, ordinary pending assignment to a deleted profile | Count diagnostics in `cli ready`. Operations needing the missing participant refuse on that record. Healthy courses remain available |
| Attributable in-flight acceptance before card publication | The exact retry checks its profile/participants and resumes or abandons its own intent. A contradictory materialized link blocks startup |

Cutover inventory, complete BSON verification and exact historical fingerprints still run against the frozen dataset. Runtime checks the live graph. Its signed case identifiers follow the request and each surviving anomalous session through ordinary applicant edits, transfer and removal of a historical session. For diagnosis run `cli ready "$COURSE_READY_FILE"` and read-only `cli inventory` with an operator connection to the same target. Inventory retains strict cutover codes and bounded keyed examples. The startup scan can require a drained writer window for a reproducible view across collections.

Keep the HMAC key and receipts in access-controlled, backed-up operations storage. A schema-changing release needs an explicitly reviewed transition and a new supported version. An older binary rejects a newer schema. Pre-release unversioned prototype receipts have no supported runtime contract. To rotate the key, first preserve the trusted old key/proof, fence writers, back up and verify a restore, verify the old MAC, target, catalog and current graph. Keyed catalog options and historical case tokens also depend on the old key. Rotation requires an independently reviewed re-attestation procedure that can prove the same cases with the new key, coordinate all consumers and verify restart before revoking the old key. Keep the existing key until those prerequisites are met. A lost or compromised key requires recovery from independently trusted evidence.

## Recover a prepared database on another standalone

An ordinary restart or compatible release on the same deployment, database and domain catalog uses the existing receipt. Use `reattest` when restoring a prepared backup to a different host, DB name or domain collection UUID. Both source and destination must be standalone MongoDB deployments that support the full raw BSON and catalog scan. The operation needs the original trusted signing key. Keep the original receipt, the matching archive, its independently approved SHA-256, and its signed source proof together in protected backup storage. A recovery point without this evidence cannot be authorized by this command.

### Capture the recovery point on the healthy source

1. Close ingress and fence and drain **all** data and catalog writers as in section 2, including TTL deletion, index builds, jobs, supervisor restarts and maintenance clients. Keep the fence from before the dump through completion of the proof. For a planned move, account for every write until cutover. For disaster recovery, separately authorize the selected backup point and reconcile later writes under the recovery plan.
2. Set `COURSE_PREPARE_MONGO_URL` to a read-only connection with hostInfo, hello, listCollections, listIndexes and find access. Set `COURSE_PREPARE_DB`, `COURSE_EXPECT_DB`, `COURSE_EXPECT_HOST` and `COURSE_EXPECT_PROFILE_UUID` from the approved **source** inventory. Use the original key and source receipt. For both commands below, `COURSE_EXPECT_DOMAIN_UUIDS` is the separately confirmed sequence of four lowercase raw hex UUIDs, comma-separated without spaces, in this order: `psychologists,therapyrequests,therapysessions,users`. Have the database operator record catalog identities on the approved endpoint and reconcile them with the source or restore record. In an independently authenticated mongosh session on the chosen application database:

```javascript
print(db.getSiblingDB("admin").runCommand({hostInfo: 1}).system.hostname)
print(db.getName())
print(["psychologists", "therapyrequests", "therapysessions", "users"]
  .map(name => db.getCollectionInfos({name})[0].info.uuid.toHexString(false)).join(","))
```

3. Set `OPS` to an unused absolute path for a mode-0700 operations directory and use protected files. In the candidate installation, define `cli` as in section 1. Use the source database name in `SOURCE_DB`. Create a new archive under the freeze and record its SHA-256 in the trusted backup inventory. Export the independently confirmed digest as `COURSE_RECOVERY_ARCHIVE_SHA256`. Retain the exact receipt envelope bytes, including its trailing newline.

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

Both passes require the exact original live historical token set, including multiplicity, plus the original collection options and runtime invariants. Even a legitimately resolved token requires separate investigation for this operation. Current full BSON and catalog digests must agree between passes. The new signed envelope changes only the deployment hostname. Keep both receipts and their digests with the incident record. Existing outputs and interrupted publications follow the retry procedure above.

5. For `cli ready "$NEW_RECEIPT"` use the read-only destination connection with verified TLS and the trusted CA in its **normal MongoDB URI options**. Complete the [recovery deployment binding](#recovery-deployment-binding) and the TTL release procedure above.

### Recovery deployment binding

1. Keep deployments paused, including queued runs, reruns, manual restarts and any other configuration writers. The deployment workflow builds `config/.env` from the GitHub **prod** environment and passes MongoDB settings to the remote startup shell. Issuing a receipt changes only the selected output file. Obtain explicit authorization from the recovery owner for the deployment operator to change the named secrets, the protected live configuration and the service binding for this incident. Record the approved endpoint, hostInfo hostname, database, four UUIDs, old and new absolute receipt paths and envelope SHA-256 values.
2. Preserve the previous protected configuration and secret-manager versions, both signed envelopes, signing-key version, approval and verification evidence in access-controlled operations storage outside the deployment tree. For restores retain the archive, approved digest and signed source proof. For rebinds retain the custody record, endpoint and CA approval. Keep credentials and key bytes out of logs and incident reports.
3. Apply each approved change to both the repository's GitHub **prod environment secrets** and the protected live configuration using the same secret-manager versions. Record which secrets the operator updated and when. Install the new receipt at a persistent absolute path readable by the API, outside the rsync target. Verify its exact SHA-256 against the authorized envelope. Verify any referenced CA files remain available across deployments.

| Setting | Required binding |
| --- | --- |
| `MONGO_URL` | Approved runtime endpoint and TLS trust configuration. Confirm `MONGO_INITDB_ROOT_USERNAME` and `MONGO_INITDB_ROOT_PASSWORD` select the authorized runtime account there. Change credentials only if separately authorized. |
| `MONGO_DBNAME`, `COURSE_EXPECT_DB` | Both select the database named by the new receipt. |
| `COURSE_EXPECT_HOST` | Approved MongoDB `hostInfo.system.hostname` in the receipt. Record the TLS endpoint name separately. |
| `COURSE_EXPECT_PROFILE_UUID` | Receipt's destination `psychologists` UUID, 32 lowercase hex digits. Verify all four signed catalog UUIDs against the independently approved inventory. `COURSE_EXPECT_DOMAIN_UUIDS` is the recovery CLI input for that check. |
| `COURSE_READY_FILE` | Absolute persistent path to the new authenticated envelope. Preserve the old file under its own path. |
| `COURSE_MIGRATION_KEY` | Same protected key version that authenticates the new receipt and historical tokens. Verify the version in both configurations. |

A restore can change the host, DB and UUIDs. A same-storage rebind preserves the DB and all four UUIDs and changes the signed hostname. Reconcile the connection, expected host and new receipt path for both. Keep `NODE_ENV=prod` and `COURSE_LAUNCH_MODE=prepared` in the generated and effective startup configuration.

4. With ingress closed, reconcile the service account's effective environment, including PM2 or shell overrides and the installed `config/.env`, against the approved binding. Node leaves an already exported variable in effect when loading the file, so replace stale process overrides before starting the service. Use a read-only operator URI for the same verified endpoint, set `COURSE_PREPARE_DB` and the expected host, DB and profile UUID, then run `cli ready "$COURSE_READY_FILE"` against the exact installed receipt. Record the outcome and diagnostics. Start the compiled candidate, verify PM2 readiness, health and application smoke as in section 4, and follow the authorized TTL and traffic release. Keep deployment automation paused until the owner has verified the prod secret updates and cleared any older queued or in-flight configuration.
5. At the **first subsequent authorized deployment**, confirm the run targets the updated prod environment and approved release. Before opening ingress, recheck the newly generated, installed and effective bindings, receipt path and envelope digest without printing secret values. Repeat the bound `cli ready` check, confirm the restarted PM2 process is running that release and passes the prepared startup gate, and verify `/auth/ping` and the course smoke checks. Attach the run ID, receipt digest, ready result and health observations to the incident record. On mismatch, hold ingress and further deployments, preserve evidence and reconcile under operator authorization. Any rollback requires a separate decision using the preserved configuration and the write-history rules in [Recovery boundaries](#recovery-boundaries).

## New production installation

Reserve a new dedicated database and authenticate to its independently confirmed deployment. Exclude all application, supervisor and external writers until verification and DDL finish. Confirm the expected name against provisioning records and verify that the target contains **zero namespaces**. Create just the default empty `psychologists` collection in that database as a provisioning anchor. Record its UUID independently before authorizing initialization. Supply the operator URI, prepare/expected DB, expected host, expected profile UUID and signing key from the table above. The following provisioning command runs in an authenticated `mongosh` session already selecting the approved database. Supply `COURSE_EXPECT_DB` and `COURSE_EXPECT_HOST` from independent provisioning records.

```js
const name = process.env.COURSE_EXPECT_DB;
const host = process.env.COURSE_EXPECT_HOST;
if (!name || !host || ['admin', 'local', 'config'].includes(name) || db.getName() !== name ||
    db.getSiblingDB('admin').runCommand({ hostInfo: 1 }).system.hostname !== host ||
    db.getCollectionInfos().length !== 0) throw Error('Fresh target mismatch');
db.createCollection('psychologists');
printjson(db.getCollectionInfos({ name: 'psychologists' })[0].info.uuid);
```

Record the UUID as 32 lowercase hex digits in the separate authorization. Keep the host/name/UUID binding and the writer fence through the following commands.

```sh
cli init-fresh "$COURSE_READY_FILE" --confirm-empty-frozen
cli ready "$COURSE_READY_FILE"
```

The initializer requires the single empty anchor with default options and only its primary index. It checks the UUID before creating the other three domain collections, rechecks the empty catalog and issues a `fresh-install` proof with no historical migration or backup claim. An absent namespace set, foreign anchor, existing documents or extra namespaces refuse initialization. Ordinary startup never initializes production. If initialization is interrupted, keep writers fenced, preserve the catalog and any proof, and verify the target and operation outcome. An incomplete, never-opened installation can be reprovisioned under a new explicit authorization and UUID. Never remove collections or reuse a receipt as automated recovery. Complete separate DDL and smoke before opening traffic.

## Development

Use `config/.env.example` with `npm run start:dev`, a dedicated standalone and synthetic data. The local mode requires `NODE_ENV=dev`, a single numeric loopback URI with explicit port and no credentials, and `dom_course_dev` (or a per-test suffix consisting of an underscore and 24 lowercase hex digits). It admits a new database with zero namespaces. For an existing development DB it checks all four domain namespaces and schema invariants, with no exception allowance by default. To use a prepared isolated copy with signed historical cases, provide the complete key, receipt and expected binding issued for **that local target**. No production credentials or database copy are needed for ordinary development.

### Run the isolated recovery rehearsal

From the API checkout use Node 22, installed dependencies, a running Docker daemon, OpenSSL and the `mongo:7.0` image. The tests publish ephemeral IPv4 loopback ports, generate their own CAs and use only disposable standalone databases. To verify an already built production-only installation, set `COURSE_RECOVERY_TEST_DIST` to its absolute compiled `dist` directory. Clear this override when verifying the checkout's own build.

```sh
npm run build
COURSE_RECOVERY_DOCKER=1 node --test scripts/course-recovery.test.js
COURSE_RECOVERY_DOCKER=1 node --test scripts/course-rebind-tls.test.js
```

The first command after the build exercises populated restore, historical tokens, provenance, TTL, drift between scans, interrupted publication and same-storage rebind. Unsupported topology responses are exercised with synthetic hello replies. The TLS suite runs the compiled CLI against authenticated MongoDB and records client socket and driver outcomes before the CLI sanitizes errors. Its positive control issues a signed receipt.

The deployment workflow's existing `test` job enables `COURSE_RECOVERY_DOCKER=1` for `npm run test:scripts`, which builds and runs both suites. A Docker or OpenSSL failure fails that step and blocks its dependent deploy job. A local invocation without the flag reports the Docker tests as **skipped**. To record recovery verification, retain passing output for both suites with zero skips, including the authenticated receipt and both certificate negatives. A representative production-copy rehearsal requires separate approval.

## Recovery boundaries

- **Before migration writes**, a verified unchanged DB can return to its previous stack after an operator-controlled release of maintenance.
- **After migration-only writes**, keep all other writers fenced. Restoring the verified complete DB backup and catalog, checking raw/data and analytics proofs again, and explicitly authorizing the old stack are prerequisites for reverting. Never mix an old API with the prepared schema as an automatic response to failed health checks.
- **After new application writes, or whenever their absence is uncertain**, stop ingress and fence writers, take a fresh backup and preserve all later changes. Recover forward with compatible code or an expressly approved reconciliation. Replaying the old DB backup over later data would lose those writes. The cutover release keeps automatic binary rollback and its legacy manual rollback script disabled. A later compatible A-to-B rollback can be considered only with authenticated artifact provenance, evidence that A accepts the same receipt/schema, compatibility with writes made by B and tested fenced recovery. The current deployment job cannot prove these conditions from an installation-directory backup. Removal of the external startup interlock cannot enable either path. Disable historical workflows and independent operator paths that predate it.
- **OPENING_BUSY**. For an acceptance or transition with a resumable operation, retry the same request, choice/version and identity. For an unfinished manual form, send the same form and original `operationId` (24 hex). Keep the key through lost responses. A completed unkeyed redelivery can safely return `MANUAL_COMMAND_REPLAY`. For an unresumable reservation, fence every former writer first, take a backup, identify the single profile, client, operation, requested change, generation, intent and current roster on the primary. Verify materialized request/card/account facts and any receipt. Prefer completing the same operation. For a definitively abandoned operation obtain a reviewed, target-specific CAS matching exactly the observed token and generation, removing only its fields and advancing its generation. Re-read all participants. Never delete an account as compensation.
- **Confirmed session insert and failed marker cleanup**. The API returns the saved session and logs `SESSION_MARKER_RELEASE_UNCONFIRMED` with its technical session ID. Locate the exact marker and follow the recovery procedure below. A lost HTTP response can still leave the caller uncertain about creation.
- **Pending session insert**. Capture the marker's session ID, owner, client and entry. Look up that exact BSON session ID on the primary and compare all normalized links and the manual request state. A matching durable session protects deletion and permits removal of only that exact marker via a conditional update on the owning profile. When the insert may still arrive, keep the marker. An absent result allows cancellation only after fencing and draining every original writer and proving its insert can no longer land. Take a fresh backup; require a reviewed targeted CAS, preserve the monotonic deletion generation and verify session/card state on reread. No TTL or age-based unlock applies.
