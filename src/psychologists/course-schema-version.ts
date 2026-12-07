import { randomBytes } from 'node:crypto';
import { createConnection, mongo } from 'mongoose';
import { mongoRuntimeOptions } from '@/mongo-runtime-options';
import {
  MigrationError,
  domain,
  requireFact,
  snapshot,
} from './course-migration-snapshot';

export const schemaVersion = 1;
export const migrationCollection = 'schemaMigrations';
export const courseMigrationId = 'therapy-course-identity';

interface CompletedMigration {
  _id: typeof courseMigrationId;
  version: number;
  completedAt: Date;
  release: string;
  evidenceSha256: string;
}

function isCompleted(record: CompletedMigration) {
  return (
    Number.isSafeInteger(record.version) &&
    record.completedAt instanceof Date &&
    Number.isFinite(record.completedAt.getTime()) &&
    typeof record.release === 'string' &&
    !!record.release.trim() &&
    typeof record.evidenceSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(record.evidenceSha256)
  );
}

export async function readCourseVersion(db: mongo.Db) {
  const record = await db
    .collection<CompletedMigration>(migrationCollection)
    .findOne({ _id: courseMigrationId });
  requireFact(!record || isCompleted(record), 'COURSE_SCHEMA_INVALID');
  return record;
}

export async function publishCourseVersion(
  db: mongo.Db,
  release: string,
  evidenceSha256: string,
) {
  const record: CompletedMigration = {
    _id: courseMigrationId,
    version: schemaVersion,
    completedAt: new Date(),
    release,
    evidenceSha256,
  };
  requireFact(isCompleted(record), 'COURSE_SCHEMA_INVALID');
  const collection = db.collection<CompletedMigration>(migrationCollection);
  try {
    await collection.insertOne(record, {
      writeConcern: { w: 'majority', j: true },
    });
    return true;
  } catch (error) {
    const existing = await readCourseVersion(db);
    if (!existing) throw error;
    requireFact(
      existing.version === schemaVersion &&
        existing.release === release &&
        existing.evidenceSha256 === evidenceSha256,
      'COURSE_SCHEMA_CONFLICT',
    );
    return false;
  }
}

async function localReadiness(uri: string, dbName: string) {
  requireFact(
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
    if (!(await db.listCollections({}, { nameOnly: true }).hasNext())) return;
    const { runtimeInvariants } = await import('./course-migration');
    const key = randomBytes(32).toString('hex');
    runtimeInvariants(await snapshot(db, key, true), key, []);
  } finally {
    await client.close();
  }
}

async function requireLegacyCourseData(db: mongo.Db) {
  const collections = await db
    .listCollections({}, { nameOnly: true })
    .toArray();
  requireFact(
    domain.every((name) =>
      collections.some((c) => c.name === name && c.type === 'collection'),
    ),
    'COURSE_SCHEMA_MISSING',
  );
  const hasRow = (name: string, filter: mongo.Document = {}) =>
    db.collection(name).findOne(filter, {
      projection: { _id: 1 },
      maxTimeMS: 5000,
    });
  const hasPreparedFields = (name: string, ...fields: string[]) =>
    hasRow(name, {
      $or: fields.map((field) => ({ [field]: { $exists: true } })),
    });
  const [
    profiles,
    users,
    preparedProfile,
    preparedRequest,
    preparedSession,
    preparedUser,
  ] = await Promise.all([
    hasRow('psychologists'),
    hasRow('users'),
    hasPreparedFields(
      'psychologists',
      'clients.clientEntryId',
      'clients.status',
      'clients.transitionedAt',
      'clients.lastTransition',
      'clients.history',
      'clients.revision',
      'sessionAdmissions',
      'deletionGeneration',
      'manualIntents',
      'manualReceipts',
      'courseLocks',
      'courseVersions',
    ),
    hasPreparedFields(
      'therapyrequests',
      'clientEntryId',
      'status',
      'transitionedAt',
      'lastTransition',
      'history',
      'courseRevision',
      'acceptance',
      'acceptancePending',
    ),
    hasPreparedFields('therapysessions', 'clientEntryId'),
    hasPreparedFields('users', 'courseUseVersion', 'manualCreationKey'),
  ]);
  requireFact(profiles && users, 'COURSE_SCHEMA_MISSING');
  requireFact(
    !preparedProfile && !preparedRequest && !preparedSession && !preparedUser,
    'COURSE_SCHEMA_INCOMPLETE',
  );
}

export async function startupReadiness(allowLegacy = false) {
  const uri = process.env.MONGO_URL;
  const options = mongoRuntimeOptions();
  requireFact(
    uri &&
      options.dbName &&
      !['admin', 'local', 'config'].includes(options.dbName),
    'COURSE_SCHEMA_DATABASE',
  );
  const production = process.argv.includes('--course-production');
  const development = process.env.NODE_ENV === 'dev';
  if (
    process.argv.includes('--course-local-development') ||
    (development && !production)
  ) {
    requireFact(development && !production, 'COURSE_LAUNCH_MODE');
    await localReadiness(uri, options.dbName);
    return;
  }
  requireFact(
    ['prod', 'production'].includes(process.env.NODE_ENV),
    'COURSE_LAUNCH_MODE',
  );
  const connection = createConnection(uri, {
    ...options,
    autoCreate: false,
    autoIndex: false,
    socketTimeoutMS: 5000,
  });
  try {
    await connection.asPromise();
    const record = await readCourseVersion(connection.db);
    if (!record) {
      requireFact(allowLegacy, 'COURSE_SCHEMA_MISSING');
      await requireLegacyCourseData(connection.db);
      return 'legacy';
    }
    requireFact(record.version === schemaVersion, 'COURSE_SCHEMA_UNSUPPORTED');
  } finally {
    await connection.close();
  }
}

if (require.main === module)
  startupReadiness().catch((error) => {
    console.error(
      error instanceof MigrationError
        ? error.message
        : 'COURSE_SCHEMA_UNAVAILABLE',
    );
    process.exitCode = 1;
  });
