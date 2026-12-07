import { randomBytes } from 'node:crypto';
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createConnection } from 'mongoose';
import { mongoRuntimeOptions } from '@/mongo-runtime-options';
import type { Binding } from './course-migration';
import { requireFact } from './course-migration-snapshot';
import { checkArchive } from './course-recovery';

export interface CourseOperator {
  directory: string;
  target: { host: string; database: string; profileUuid: string };
  release?: string;
  backup?: { file: string; sha256: string };
  manifestSha256?: string;
}

function privateFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    requireFact(
      info.isFile() && (info.mode & 0o077) === 0,
      'OPERATOR_FILE_MODE',
    );
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function loadCourseOperator(file: string): CourseOperator {
  const path = resolve(file);
  const directory = realpathSync(dirname(path));
  requireFact(
    (lstatSync(directory).mode & 0o077) === 0,
    'OPERATOR_DIRECTORY_MODE',
  );
  const input = JSON.parse(privateFile(path)) as Omit<
    CourseOperator,
    'directory'
  >;
  const target = input?.target;
  requireFact(
    typeof target?.host === 'string' &&
      !!target.host.trim() &&
      typeof target.database === 'string' &&
      !!target.database.trim() &&
      !['admin', 'local', 'config'].includes(target.database) &&
      typeof target.profileUuid === 'string' &&
      /^[a-f0-9]{32}$/.test(target.profileUuid),
    'OPERATOR_TARGET',
  );
  return { ...input, directory };
}

export function operatorKey(directory: string, initialize: boolean) {
  const path = join(directory, 'migration.key');
  if (initialize && !existsSync(path)) {
    try {
      writeFileSync(path, randomBytes(32).toString('hex') + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  requireFact(existsSync(path), 'OPERATOR_KEY_MISSING');
  const key = privateFile(path).trim();
  requireFact(/^[a-f0-9]{64}$/.test(key), 'OPERATOR_KEY_INVALID');
  return key;
}

export async function operatorBinding(
  operator: CourseOperator,
): Promise<Binding> {
  const { target, backup, release } = operator;
  requireFact(
    typeof release === 'string' && /^[a-f0-9]{40}$/.test(release),
    'OPERATOR_RELEASE',
  );
  requireFact(
    typeof backup?.file === 'string' &&
      !!backup.file.trim() &&
      typeof backup.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(backup.sha256),
    'OPERATOR_BACKUP',
  );
  const archive = resolve(operator.directory, backup.file);
  const info = statSync(archive, { throwIfNoEntry: false });
  requireFact(info?.isFile() && info.size > 0, 'OPERATOR_BACKUP');
  await checkArchive(archive, backup.sha256);
  return {
    deployment: target.host,
    database: target.database,
    profileUuid: target.profileUuid,
    release,
    backup: 'sha256:' + backup.sha256,
  };
}

export async function connectCourseOperator(target: CourseOperator['target']) {
  if (existsSync('config/.env')) process.loadEnvFile('config/.env');
  const uri = process.env.MONGO_URL;
  const options = mongoRuntimeOptions();
  requireFact(uri && options.dbName === target.database, 'TARGET_DATABASE');
  const connection = createConnection(uri, {
    ...options,
    retryWrites: false,
    autoCreate: false,
    autoIndex: false,
  });
  try {
    await connection.asPromise();
    const db = connection.db;
    const host = await db.admin().command({ hostInfo: 1 });
    requireFact(host.system?.hostname === target.host, 'TARGET_DEPLOYMENT');
    const [profile] = await db
      .listCollections({ name: 'psychologists' })
      .toArray();
    requireFact(
      profile?.type === 'collection' &&
        'info' in profile &&
        profile.info?.uuid?.toString('hex') === target.profileUuid,
      'TARGET_MISMATCH',
    );
    return {
      db,
      uri,
      client: connection.getClient(),
      close: () => connection.close(),
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}
