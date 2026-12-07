import { createHash, timingSafeEqual } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmdirSync,
  realpathSync,
  statSync,
  existsSync,
} from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { mongo } from 'mongoose';
import {
  apply,
  Binding,
  Manifest,
  plan,
  preservation,
  ready,
  receipt,
  Receipt,
  receiptFormat,
  schemaVersion,
  toolVersion,
  verifiedContent,
} from './course-migration';
import { verifyCourseIndexes } from './course-index-readiness';
import {
  publishCourseVersion,
  readCourseVersion,
} from './course-schema-version';
import {
  checkArchive,
  recover,
  portableDigest,
  RecoveryProof,
} from './course-recovery';
import { classify } from './prepare-client-entries';
import {
  connectCourseOperator,
  CourseOperator,
  loadCourseOperator,
  operatorBinding,
  operatorKey,
} from './course-migration-operator';
import {
  digest,
  domain,
  MigrationError,
  requireFact,
  requireTtlFence,
  snapshot,
} from './course-migration-snapshot';

function env(name: string) {
  const v = process.env[name];
  requireFact(v, 'CONFIG_' + name);
  return v;
}
function secret() {
  const k = env('COURSE_MIGRATION_KEY');
  requireFact(k.length >= 32, 'MIGRATION_KEY_TOO_SHORT');
  return k;
}
function packed(file: string, value: unknown, key: string) {
  const data = JSON.stringify(value);
  writeFileSync(file, JSON.stringify({ data, mac: digest(key, data) }) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
}
function unpack<T>(file: string, key: string): T {
  return authenticate<T>(readFileSync(file), key);
}
function authenticate<T>(envelope: Buffer, key: string): T {
  const o = JSON.parse(envelope.toString('utf8'));
  requireFact(
    typeof o.data === 'string' &&
      typeof o.mac === 'string' &&
      /^[a-f0-9]{64}$/.test(o.mac) &&
      timingSafeEqual(
        Buffer.from(o.mac, 'hex'),
        Buffer.from(digest(key, o.data), 'hex'),
      ),
    'MANIFEST_INTEGRITY',
  );
  return JSON.parse(o.data);
}
function recoveryArtifact<T>(file: string, key: string, code: string) {
  try {
    const envelope = readFileSync(file);
    return {
      value: authenticate<T>(envelope, key),
      sha256: createHash('sha256').update(envelope).digest('hex'),
    };
  } catch {
    throw new MigrationError(code);
  }
}
// Rebinding uses one independently approved TLS endpoint and trust root.
// Construct the connection from those values so URI options cannot relax TLS
// or select a different member. Credentials are kept in the operator environment.
function rebindApproval() {
  const bytes = readFileSync(env('COURSE_REBIND_APPROVAL_FILE'));
  const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  requireFact(
    sha256(bytes) === env('COURSE_REBIND_APPROVAL_SHA256'),
    'REBIND_APPROVAL',
  );
  const approval = JSON.parse(bytes.toString('utf8'));
  const ca = readFileSync(env('COURSE_REBIND_CA_FILE'));
  requireFact(
    approval?.kind === 'course-rebind-host-v1' &&
      typeof approval.continuityRecord === 'string' &&
      approval.continuityRecord.trim() &&
      approval.host === env('COURSE_EXPECT_HOST') &&
      approval.database === env('COURSE_EXPECT_DB') &&
      typeof approval.receiptSha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(approval.receiptSha256) &&
      approval.caSha256 === sha256(ca) &&
      typeof approval.endpoint === 'string' &&
      /^[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(approval.endpoint),
    'REBIND_APPROVAL',
  );
  return {
    endpoint: approval.endpoint as string,
    ca,
    receiptSha256: approval.receiptSha256 as string,
  };
}
function rebindClient(
  uri: string,
  { endpoint, ca }: ReturnType<typeof rebindApproval>,
) {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new MigrationError('REBIND_ENDPOINT');
  }
  requireFact(
    url.protocol === 'mongodb:' &&
      url.host === endpoint &&
      !!url.username &&
      !!url.password &&
      (!url.pathname || url.pathname === '/') &&
      !url.search &&
      !url.hash &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
    'REBIND_ENDPOINT',
  );
  return new mongo.MongoClient('mongodb://' + endpoint, {
    auth: {
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    },
    authSource: 'admin',
    authMechanism: 'SCRAM-SHA-256',
    tls: true,
    ca,
    directConnection: true,
    retryWrites: false,
    serverSelectionTimeoutMS: 5000,
  });
}
async function boundClient(approval?: ReturnType<typeof rebindApproval>) {
  const dbName = env('COURSE_PREPARE_DB');
  requireFact(
    dbName === env('COURSE_EXPECT_DB') &&
      !['admin', 'local', 'config'].includes(dbName),
    'TARGET_DATABASE',
  );
  const uri = env('COURSE_PREPARE_MONGO_URL');
  const client = approval
    ? rebindClient(uri, approval)
    : new mongo.MongoClient(uri, {
        serverSelectionTimeoutMS: 5000,
        retryWrites: false,
      });
  try {
    await client.connect();
    const host = await client.db('admin').command({ hostInfo: 1 });
    requireFact(
      host.system?.hostname === env('COURSE_EXPECT_HOST'),
      'TARGET_DEPLOYMENT',
    );
    return { db: client.db(dbName), close: () => client.close() };
  } catch (e) {
    await client.close();
    if (approval && !(e instanceof MigrationError))
      throw new MigrationError('REBIND_ENDPOINT_UNVERIFIED');
    throw e;
  }
}
function expected(): Binding {
  return {
    deployment: env('COURSE_EXPECT_HOST'),
    database: env('COURSE_EXPECT_DB'),
    profileUuid: env('COURSE_EXPECT_PROFILE_UUID'),
    release: env('COURSE_MIGRATION_RELEASE'),
    backup: env('COURSE_BACKUP_REF'),
  };
}
function boundReceipt(r: Receipt, target?: CourseOperator['target']) {
  requireFact(
    r.target?.deployment === (target?.host ?? env('COURSE_EXPECT_HOST')) &&
      r.target?.profileUuid ===
        (target?.profileUuid ?? env('COURSE_EXPECT_PROFILE_UUID')),
    'TARGET_MISMATCH',
  );
  return r;
}
// The operator provisions one empty anchor under a writer fence and separately
// authorizes its UUID. No existing application namespace may be adopted.
async function initializeFresh(db: mongo.Db, file: string, key: string) {
  const target = {
    deployment: env('COURSE_EXPECT_HOST'),
    database: env('COURSE_EXPECT_DB'),
    profileUuid: env('COURSE_EXPECT_PROFILE_UUID'),
  };
  requireFact(isAbsolute(file) && !existsSync(file), 'FRESH_RECEIPT_PATH');
  const cols = await db.listCollections().toArray();
  const anchor = cols[0];
  requireFact(
    cols.length === 1 &&
      anchor.name === 'psychologists' &&
      anchor.type === 'collection' &&
      'info' in anchor &&
      anchor.info?.uuid?.toString('hex') === target.profileUuid &&
      !Object.keys(anchor.options ?? {}).length &&
      (await db.collection('psychologists').indexes()).length === 1 &&
      !(await db
        .collection('psychologists')
        .findOne({}, { projection: { _id: 1 } })),
    'FRESH_TARGET',
  );
  for (const name of domain.filter((n) => n !== 'psychologists'))
    await db.createCollection(name, {
      writeConcern: { w: 'majority', j: true },
    });
  const data = await snapshot(db, key, true);
  requireFact(
    (await db.listCollections().toArray()).length === domain.length &&
      domain.every((n) => !data.rows[n].length) &&
      data.catalog.psychologists.split(':')[0] === target.profileUuid,
    'FRESH_TARGET',
  );
  const proof: Receipt = {
    formatVersion: receiptFormat,
    schemaVersion,
    origin: 'fresh-install',
    toolVersion,
    target,
    catalog: data.catalog,
    historical: [],
    verifiedContent: verifiedContent(await snapshot(db, key, 'recovery'), key),
  };
  await ready(db, key, proof);
  packed(file, proof, key);
  return { initialized: true, origin: proof.origin, schemaVersion };
}

async function withWriterLock<T>(
  profileUuid: string,
  write: () => Promise<T>,
  dir = env('COURSE_WRITER_LOCK_DIR'),
) {
  requireFact(
    isAbsolute(dir) &&
      realpathSync(dir) === dir &&
      (statSync(dir).mode & 0o077) === 0,
    'LOCK_DIRECTORY',
  );
  requireFact(/^[a-f0-9]{32}$/.test(profileUuid), 'TARGET_MISMATCH');
  const lock = join(dir, 'course-' + profileUuid + '.lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    return await write();
  } finally {
    rmdirSync(lock);
  }
}

async function finalize(
  db: mongo.Db,
  key: string,
  file: string,
  adopt: boolean,
  operator?: CourseOperator,
) {
  const input = recoveryArtifact<Receipt>(
    file,
    key,
    'COURSE_VERIFICATION_INTEGRITY',
  );
  const proof = boundReceipt(input.value, operator?.target);
  const binding = operator && (await operatorBinding(operator));
  const release = binding?.release ?? env('COURSE_MIGRATION_RELEASE');
  if (binding) {
    requireFact(
      proof.target.backup === binding.backup &&
        proof.target.release === release,
      'COURSE_VERIFICATION_BINDING',
    );
  }
  requireFact(
    adopt === (proof.verifiedContent === undefined) &&
      (adopt || !proof.target.release || proof.target.release === release),
    'COURSE_VERIFICATION_BINDING',
  );
  return await withWriterLock(
    proof.target.profileUuid,
    async () => {
      await ready(db, key, proof);
      await verifyCourseIndexes(db);
      const existing = await readCourseVersion(db);
      if (existing) {
        requireFact(
          existing.version === schemaVersion &&
            existing.release === release &&
            existing.evidenceSha256 === input.sha256,
          'COURSE_SCHEMA_CONFLICT',
        );
        return { schemaVersion, published: false };
      }
      if (!adopt) {
        await requireTtlFence(db, 'COURSE_TTL_FENCE');
        const data = await snapshot(db, key, 'recovery');
        requireFact(
          verifiedContent(data, key) === proof.verifiedContent,
          'COURSE_VERIFIED_DATA_DRIFT',
        );
        await requireTtlFence(db, 'COURSE_TTL_FENCE');
      }
      const published = await publishCourseVersion(db, release, input.sha256);
      return { schemaVersion, published };
    },
    operator?.directory,
  );
}

export async function run(args: string[]) {
  let operator: CourseOperator | undefined;
  if (args[0] === '--operator') {
    requireFact(args[1] && args[2], 'CLI_USAGE');
    operator = loadCourseOperator(args[1]);
    args = args.slice(2);
  }
  const [mode = 'inventory', file, flag] = args;
  requireFact(
    !operator ||
      ['inventory', 'plan', 'apply', 'verify', 'ready', 'finalize'].includes(
        mode,
      ),
    'CLI_USAGE',
  );
  requireFact(
    (mode === 'inventory' && args.length <= 1) ||
      (mode === 'rebind-host' &&
        args.length === 4 &&
        args[3] === '--confirm-frozen') ||
      (mode === 'recovery-proof' &&
        args.length === 5 &&
        args[4] === '--confirm-frozen') ||
      (mode === 'reattest' &&
        args.length === 6 &&
        args[5] === '--confirm-frozen') ||
      (mode === 'init-fresh' &&
        args.length === 3 &&
        flag === '--confirm-empty-frozen') ||
      ((mode === 'plan' || mode === 'ready') && args.length === 2) ||
      ((mode === 'finalize' || mode === 'adopt-prepared') &&
        args.length === 3 &&
        flag === '--confirm-frozen') ||
      (mode === 'apply' && args.length === 3 && flag === '--confirm-frozen') ||
      (mode === 'verify' && args.length === 3),
    'CLI_USAGE',
  );
  const approval = mode === 'rebind-host' ? rebindApproval() : undefined;
  const legacyKey = operator ? undefined : secret();
  const { db, close } = operator
    ? await connectCourseOperator(operator.target)
    : await boundClient(approval);
  try {
    const key =
      legacyKey ||
      operatorKey(operator.directory, mode === 'inventory' || mode === 'plan');
    if (
      mode === 'recovery-proof' ||
      mode === 'reattest' ||
      mode === 'rebind-host'
    ) {
      const { value: source, sha256: receiptSha256 } =
        recoveryArtifact<Receipt>(file, key, 'RECOVERY_RECEIPT_INTEGRITY');
      const target = {
        deployment: env('COURSE_EXPECT_HOST'),
        database: env('COURSE_EXPECT_DB'),
        profileUuid: env('COURSE_EXPECT_PROFILE_UUID'),
      };
      const input = {
        source,
        receiptSha256,
        target,
        expectedUuids: env('COURSE_EXPECT_DOMAIN_UUIDS'),
      };
      if (mode === 'rebind-host') {
        requireFact(
          receiptSha256 === approval.receiptSha256,
          'REBIND_PROVENANCE',
        );
        return await recover(db, key, input, args[2], { mode });
      }
      const archiveSha256 = await checkArchive(
        args[2],
        env('COURSE_RECOVERY_ARCHIVE_SHA256'),
      );
      const archiveInput = { ...input, archiveSha256 };
      const proofFile = args[3];
      if (mode === 'recovery-proof')
        return await recover(db, key, archiveInput, proofFile, { mode });
      const { value: proof } = recoveryArtifact<RecoveryProof>(
        proofFile,
        key,
        'RECOVERY_PROOF_INTEGRITY',
      );
      return await recover(db, key, archiveInput, args[4], { mode, proof });
    }
    if (mode === 'init-fresh') return await initializeFresh(db, file, key);
    if (mode === 'inventory') {
      const data = await snapshot(db, key);
      requireFact(
        data.catalog.psychologists.split(':')[0] ===
          (operator?.target.profileUuid ?? env('COURSE_EXPECT_PROFILE_UUID')),
        'TARGET_MISMATCH',
      );
      const { cases } = classify(data, key);
      if (Object.keys(cases.blocking).length) process.exitCode = 1;
      return {
        mode,
        restoreProof: portableDigest(data, key),
        counts: cases.counts,
        examples: cases.examples,
        blocking: cases.blocking,
        historical: cases.historical.length,
      };
    }
    if (mode === 'plan') {
      if (operator) await requireTtlFence(db, 'COURSE_TTL_FENCE');
      const m = await plan(
        db,
        key,
        operator ? await operatorBinding(operator) : expected(),
      );
      packed(file, m, key);
      return {
        mode,
        documents: m.changes.length,
        historical: m.historical.length,
        sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      };
    }
    if (mode === 'ready') {
      return await ready(
        db,
        key,
        boundReceipt(unpack<Receipt>(file, key), operator?.target),
      );
    }
    if (mode === 'finalize' || mode === 'adopt-prepared')
      return await finalize(db, key, file, mode === 'adopt-prepared', operator);
    const { value: m, sha256 } = recoveryArtifact<Manifest>(
      file,
      key,
      'MANIFEST_INTEGRITY',
    );
    const manifestSha256 = operator
      ? operator.manifestSha256
      : env('COURSE_MANIFEST_SHA256');
    requireFact(
      sha256 === manifestSha256 &&
        JSON.stringify(m.target) ===
          JSON.stringify(
            operator ? await operatorBinding(operator) : expected(),
          ),
      'MANIFEST_BINDING',
    );
    if (mode === 'verify') {
      await requireTtlFence(db, 'COURSE_TTL_FENCE');
      const { data } = await preservation(db, key, m, true);
      await requireTtlFence(db, 'COURSE_TTL_FENCE');
      packed(
        flag,
        { ...receipt(m), verifiedContent: verifiedContent(data, key) },
        key,
      );
      return { verified: true };
    }
    return await withWriterLock(
      m.target.profileUuid,
      async () => {
        if (operator) await requireTtlFence(db, 'COURSE_TTL_FENCE');
        return apply(db, key, m);
      },
      operator?.directory,
    );
  } finally {
    await close();
  }
}
export function safeMessage(err: unknown) {
  return err instanceof MigrationError
    ? err.message
    : 'COURSE_PREPARATION_FAILED';
}
if (require.main === module)
  run(process.argv.slice(2))
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error(safeMessage(e));
      process.exitCode = 1;
    });
