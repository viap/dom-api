import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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
  runtimeInvariants,
} from './course-migration';
import {
  checkArchive,
  recover,
  portableDigest,
  RecoveryProof,
} from './course-recovery';
import { classify } from './prepare-client-entries';
import {
  digest,
  domain,
  MigrationError,
  requireFact,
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
async function boundClient(
  startup: boolean,
  approval?: ReturnType<typeof rebindApproval>,
) {
  const dbName = env(startup ? 'MONGO_DBNAME' : 'COURSE_PREPARE_DB');
  requireFact(
    dbName === env('COURSE_EXPECT_DB') &&
      !['admin', 'local', 'config'].includes(dbName),
    'TARGET_DATABASE',
  );
  const auth =
    startup && process.env.MONGO_INITDB_ROOT_USERNAME
      ? {
          username: process.env.MONGO_INITDB_ROOT_USERNAME,
          password: process.env.MONGO_INITDB_ROOT_PASSWORD,
        }
      : undefined;
  const uri = env(startup ? 'MONGO_URL' : 'COURSE_PREPARE_MONGO_URL');
  const client = approval
    ? rebindClient(uri, approval)
    : new mongo.MongoClient(uri, {
        auth,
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
    return { client, db: client.db(dbName) };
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
async function localReadiness() {
  const uri = env('MONGO_URL'),
    dbName = env('MONGO_DBNAME');
  requireFact(
    process.env.NODE_ENV === 'dev' &&
      /^dom_course_dev(?:_[a-f0-9]{24})?$/.test(dbName) &&
      /^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(uri) &&
      !process.env.MONGO_INITDB_ROOT_USERNAME &&
      !process.env.MONGO_INITDB_ROOT_PASSWORD,
    'LOCAL_TARGET',
  );
  const client = new mongo.MongoClient(uri, {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await client.connect();
    const hello = await client.db('admin').command({ hello: 1 });
    requireFact(!hello.setName && hello.msg !== 'isdbgrid', 'LOCAL_TARGET');
    const db = client.db(dbName);
    if (
      [
        'COURSE_READY_FILE',
        'COURSE_EXPECT_DB',
        'COURSE_EXPECT_HOST',
        'COURSE_EXPECT_PROFILE_UUID',
        'COURSE_MIGRATION_KEY',
      ].some((name) => !!process.env[name])
    ) {
      requireFact(
        dbName === env('COURSE_EXPECT_DB') &&
          (await client.db('admin').command({ hostInfo: 1 })).system
            .hostname === env('COURSE_EXPECT_HOST'),
        'LOCAL_TARGET',
      );
      const key = secret();
      return await ready(db, key, boundReceipt(env('COURSE_READY_FILE'), key));
    }
    if (!(await db.listCollections({}, { nameOnly: true }).hasNext()))
      return { ready: true, historical: 0 };
    const key = randomBytes(32).toString('hex');
    return runtimeInvariants(await snapshot(db, key, true), key, []);
  } finally {
    await client.close();
  }
}

function boundReceipt(file: string, key: string) {
  const r = unpack<Receipt>(file, key);
  requireFact(
    r.target?.deployment === env('COURSE_EXPECT_HOST') &&
      r.target?.profileUuid === env('COURSE_EXPECT_PROFILE_UUID'),
    'TARGET_MISMATCH',
  );
  return r;
}
export async function startupReadiness() {
  const mode = process.env.COURSE_LAUNCH_MODE;
  if (
    mode === 'local-development' &&
    !process.argv.includes('--course-production')
  )
    return localReadiness();
  requireFact(
    mode === 'prepared' &&
      ['prod', 'production'].includes(process.env.NODE_ENV),
    'COURSE_LAUNCH_MODE',
  );
  const key = secret(),
    r = boundReceipt(env('COURSE_READY_FILE'), key);
  const { client, db } = await boundClient(true);
  try {
    return await ready(db, key, r);
  } finally {
    await client.close();
  }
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
  };
  await ready(db, key, proof);
  packed(file, proof, key);
  return { initialized: true, origin: proof.origin, schemaVersion };
}
export async function run(args: string[]) {
  const [mode = 'inventory', file, flag] = args;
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
      (mode === 'apply' && args.length === 3 && flag === '--confirm-frozen') ||
      (mode === 'verify' && args.length === 3),
    'CLI_USAGE',
  );
  const key = secret();
  const approval = mode === 'rebind-host' ? rebindApproval() : undefined;
  const { client, db } = await boundClient(false, approval);
  try {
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
          env('COURSE_EXPECT_PROFILE_UUID'),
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
      const m = await plan(db, key, expected());
      packed(file, m, key);
      return {
        mode,
        documents: m.changes.length,
        historical: m.historical.length,
        sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      };
    }
    if (mode === 'ready') {
      return await ready(db, key, boundReceipt(file, key));
    }
    const m = unpack<Manifest>(file, key);
    requireFact(
      createHash('sha256').update(readFileSync(file)).digest('hex') ===
        env('COURSE_MANIFEST_SHA256') &&
        JSON.stringify(m.target) === JSON.stringify(expected()),
      'MANIFEST_BINDING',
    );
    if (mode === 'verify') {
      await preservation(db, key, m, true);
      packed(flag, receipt(m), key);
      return { verified: true };
    }
    const dir = env('COURSE_WRITER_LOCK_DIR');
    requireFact(
      isAbsolute(dir) &&
        realpathSync(dir) === dir &&
        (statSync(dir).mode & 0o077) === 0,
      'LOCK_DIRECTORY',
    );
    const lock = join(dir, 'course-' + m.target.profileUuid + '.lock');
    mkdirSync(lock, { mode: 0o700 });
    try {
      return await apply(db, key, m);
    } finally {
      rmdirSync(lock);
    }
  } finally {
    await client.close();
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
