# Offline cutover for therapy course identity

Deploy the reviewed revision from `master` through the ordinary **Deployment** workflow. The API starts on the existing schema using its usual MongoDB settings. Run the manual migration from the installed build in the agreed maintenance window, then restart that same build to pick up schema version 1.

Use Node 22 and the compiled CLI from the installed build. The CLI reads the same MongoDB connection settings as the API, including credentials from `config/.env`. For a rehearsal, use an isolated copy of the build with its own API configuration pointing to disposable MongoDB. See the [recovery and TLS guide](course-migration-recovery.md) for recovery, new installations and tests.

## 1. Record the target and approved backup

Create one private operations directory outside the installation (mode 0700). Put a mode-0600 file named `operation.json` in it. Use the same directory for all writers for this operation. In the file, record the independently confirmed MongoDB host identity (`hostInfo.system.hostname`), database name and 32 lowercase hex digits of the `psychologists` collection UUID. Obtain them from the inventory and an independently authenticated MongoDB session.

Start with the `target` block for the read-only inventory. Add the deployed commit SHA and the path and approved SHA-256 of the verified MongoDB archive before planning. Archive paths can be absolute or relative to the operator file.

```json
{
  "target": {
    "host": "<approved MongoDB hostname>",
    "database": "<approved database>",
    "profileUuid": "<approved collection UUID>"
  },
  "release": "<40-character deployed commit SHA>",
  "backup": {
    "file": "database.archive",
    "sha256": "<approved backup SHA-256>"
  }
}
```

The first inventory or plan creates `migration.key` in the operations directory. Keep the key with the signed evidence for retries and recovery. For comparing source and restore inventories, use separate operator files in the same operations directory so both use the same key. Select the isolated build and its own MongoDB connection for the restore.

```sh
umask 077
cd "$CANDIDATE"
READY_RECEIPT="$OPS/course-receipt"
migrate() { npm run --silent prepare:client-entries -- --operator "$OPS/operation.json" "$@"; }
migrate inventory
```

Set `CANDIDATE` to the verified installed directory and `OPS` to the private operations directory. The existing MongoDB principal needs catalog and `hostInfo` access, update rights for the migration, `getParameter` access for TTL checks and insert access for publishing the schema version. Store output privately. Inventory exits 1 with a report when it finds blocking data. The plan handles missing card IDs and provable missing reverse links. Stop on unexpected cases.

## 2. Rehearse, freeze and back up

1. On an authorized isolated restore, disable notifications and background jobs. Measure all scans, peak memory, disk use, index builds, API pre-bootstrap time and backup recovery time. Measure with production-sized embedded rosters. Confirm support for every BSON representation, topology, namespace type and collection option. Confirm PM2's configured startup and CI health-check windows are sufficient.
2. Under approved maintenance, close ingress and stop bot polling, frontend mutation traffic, APIs, WebSockets, workers, cron, queue consumers, backfills and direct DB writers. Fence old credentials and supervisor restarts on **all** hosts. Disable scheduled deployments, old workflow revisions, external redeployment and restore jobs. Have the database operator disable TTL deletion and read back `ttlMonitorEnabled: false` on the approved standalone before taking the backup or running `plan`. Keep it disabled through `apply`, `verify`, the index work, `finalize` and the frozen comparisons. Use the same read-back and release checks as the [TTL fence procedure](course-migration-recovery.md#destination-ttl-fence). Check replication state and drain in-flight operations before taking the baseline. Keep only the designated migration writer authorized. The CLI lock serializes cooperating processes.
3. Confirm the installed rollback script and retained copies still refuse a binary-only restore. Keep incompatible revisions out of historical workflow reruns and PM2 restart definitions.

4. Back up the entire application DB and its indexes and options under the continuous freeze. Use the site's established topology-consistent backup procedure. The following Database Tools commands apply to a quiescent standalone. Set the shell variables `SOURCE_DB` and `CLONE_DB` to the independently confirmed source and isolated restore database names. `SOURCE_TOOLS_CONFIG` and `RESTORE_TOOLS_CONFIG` are separate private mode-0600 MongoDB Tools configuration files containing the respective authenticated URI. The restore configuration must address a verified, isolated, empty destination with the [TTL fence](course-migration-recovery.md#destination-ttl-fence) already verified. Use separate operator authorization for a different topology or any restore over existing data.

```sh
mongodump --config="$SOURCE_TOOLS_CONFIG" --db="$SOURCE_DB" --archive="$OPS/database.archive"
sha256sum "$OPS/database.archive" > "$OPS/database.archive.sha256"
sha256sum -c "$OPS/database.archive.sha256"
mongorestore --config="$RESTORE_TOOLS_CONFIG" --archive="$OPS/database.archive" \
  --nsInclude="$SOURCE_DB.*" --nsFrom="$SOURCE_DB.*" --nsTo="$CLONE_DB.*" --stopOnError
```

5. Run `migrate inventory` for the source. For the restore, run the same npm command from the isolated installation and pass its own operator file. Save stdout in private `$OPS/source.json` and `$OPS/clone.json`. When inventory exits 1, confirm stdout contains a completed inventory and inspect its cases. Compare the `restoreProof` values as below. This compares all collection names, options, index specs, typed ID sets and complete raw documents while allowing independent collection UUIDs on the restore. Capture the same authorized analytics reader on both clones with one fixed UTC time/window, cohort and roles. Preserve decoded XLSX sheet order, dimensions, cells, values/types, formulas and monetary formats. Record authorization, time and recovery measurements privately.

```sh
jq -e -s 'length == 2 and (.[0].restoreProof | type == "string") and .[0].restoreProof == .[1].restoreProof' "$OPS/source.json" "$OPS/clone.json"
```

An application-directory backup supplies application files only. The MongoDB archive, credentials, verified restore and evidence are independent release prerequisites.

## 3. Plan, apply and verify while fenced

Run from the source installation with its operator file. Capture before analytics from the isolated restore using a read-only account. The CLI verifies the archive hash before planning, applying, verifying or publishing the version.

If inventory reports the previously approved legacy `PENDING_HAS_LINK` case, check the exact scope against the operator's approved correction package under the same writer and TTL fences. After verifying the correction, rerun inventory before planning the migration. The package supplies its own settings and requires a read-only `.course-cutover` file for its write commands. Additional or changed links require a fresh decision.

```sh
migrate plan "$OPS/manifest" > "$OPS/plan-summary.json"
sha256sum "$OPS/manifest"
```

After independent comparison and approval, add the confirmed SHA-256 as the top-level `manifestSha256` in `operation.json`. The CLI checks it before applying or verifying the plan.

```sh
migrate apply "$OPS/manifest" --confirm-frozen
migrate verify "$OPS/manifest" "$READY_RECEIPT"
migrate apply "$OPS/manifest" --confirm-frozen
migrate inventory
migrate ready "$READY_RECEIPT"
```

The repeat must return `{"entryIds":0,"reverseLinks":0}`. An incomplete run resumes with the original manifest and exact binary. Reopen connections after an unknown result. Full baseline and catalog checks run before apply, before entering the reverse-link pass and after apply. CAS has at most three attempts per document. Drift, lock contention and unknown representations stop the run. An interrupted process may leave the lock directory. Remove **only the identified empty per-UUID lock** after all migration writers have been fenced and the operator has checked the protected manifest, process state and database images.

The backfill only makes dotted additions to BSON-absent `clients[i].clientEntryId`, and one update to an accepted request adding its absent `clientEntryId` and incrementing `courseRevision` exactly once. A missing revision becomes BSON Int32 1. Existing supported numeric types are retained. Existing IDs retain type and spelling. No session, account, `courseVersions`, history, price or timestamp is written. The backfill leaves arrays in place and performs no insert, delete or upsert.

Compare after analytics on an isolated copy of the verified result to the before cohort. Require unchanged rows and denominators including accepted-with-zero and pending, session counts/hours, prices/commissions/currencies and workbook contents. Inventory must contain no blocking cases. A baseline accepted orphan or pending request with a historical meeting may be admitted only as a recognized, restricted case. Any other conflict blocks migration or recovery verification.

## 4. Verify indexes, start and reopen

Inspect the existing catalog and collection default collation on the restore first. After the final preservation replay, build the three collated lookup indexes and the pending-acceptance index under **separate DDL authorization**. Complete this before finalizing and restarting the API into schema version 1, since Mongoose can initiate index work when those models initialize. Use the authenticated shell on the already verified database:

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

After checking the data and all four indexes, publish the completed version while the writer fence is still in effect.

```sh
migrate finalize "$READY_RECEIPT" --confirm-frozen
```

Finalization verifies the signed receipt and independently confirmed MongoDB target, checks the current graph and index definitions, and compares the verified BSON and catalog before publication. The four approved indexes are checked separately from the frozen content fingerprint. `verify` and first-time `finalize` check the TTL setting around their full-content scans. If the TTL check fails, keep writers fenced, establish which data changed and repeat from a verified frozen point under the recovery procedure. The manifest is bound to the catalog before the index changes. A completed retry with the same receipt bytes and release returns `published: false`. Conflicting or future versions block.

For an already prepared database with an authenticated legacy or recovery receipt, see [recovery and adoption](course-migration-recovery.md#recovery-deployment-binding).

After `finalize` or `adopt-prepared`, restart the same installed build with PM2 while ingress is still closed. The API selects schema version 1 at startup. Confirm the exact installed SHA and check startup and business smoke tests before reopening. If the installed release changes before migration, verify it and generate a fresh plan with its compiled CLI before writing.

Keep ingress closed for startup. Verify `/auth/ping`, the PM2 process and revision, WebSocket and background task state, healthy course reads, scoped refusals and analytics. Restore TTL processing after these checks and the frozen comparisons. Keep the reviewed bot stopped until the separately authorized contract handoff. Reopen traffic in the approved order and record the first compatible product write.

## Schema version and normal startup

The operator publishes record `therapy-course-identity` in `schemaMigrations` only through `finalize` or `adopt-prepared`. The CLI writes integer version `1`, completion time, verified release and the SHA-256 of the verification envelope. The API reads it from the same MongoDB database and connection settings as the application before any listeners start. If the record is absent, the API can start against an existing legacy database with the required collections and no migrated course IDs. Records already carrying migrated course IDs without a completed version block startup. Malformed, unreadable or unsupported versions also block startup. Normal writes and compatible releases keep the existing version. The production entry points require `NODE_ENV=prod` or `production` and cannot select isolated local startup.

Keep the signed receipt, key and backup in restricted storage. These are operator evidence for `ready` and recovery. [Recovery and rollback boundaries](course-migration-recovery.md#recovery-boundaries).
