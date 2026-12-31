import { mongoRuntimeOptions } from '@/mongo-runtime-options';
import { createConnection, mongo } from 'mongoose';
import { TherapyReminderImport } from '@/therapy-requests/therapy-reminder-import';
import {
  MigrationError,
  requireFact,
} from '@/psychologists/course-migration-snapshot';

export async function reminderImportCli(
  args = process.argv.slice(2),
  observe?: (event: mongo.CommandStartedEvent) => void,
) {
  const allowed = new Set(['--apply', '--fix-boundary', '--backup-verified']);
  requireFact(
    args.every((arg) => allowed.has(arg) || arg.startsWith('--cutover-at=')),
    'REMINDER_ARGUMENT_INVALID',
  );
  const apply = args.includes('--apply'),
    fix = args.includes('--fix-boundary');
  requireFact(
    !(apply && fix) && (!args.includes('--backup-verified') || apply),
    'REMINDER_ARGUMENT_INVALID',
  );
  const uri = process.env.MONGO_TEST_URL ?? process.env.MONGO_URL;
  requireFact(uri, 'REMINDER_DATABASE_REQUIRED');
  if (process.env.MONGO_TEST_URL) {
    const target = new URL(uri);
    requireFact(
      target.protocol === 'mongodb:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) &&
        /^\/[a-z0-9_]+_test$/.test(target.pathname) &&
        !target.username &&
        !target.password &&
        !target.search &&
        !target.hash,
      'REMINDER_TEST_TARGET',
    );
  }
  if (apply)
    requireFact(
      args.includes('--backup-verified'),
      'REMINDER_BACKUP_CONFIRMATION_REQUIRED',
    );
  const runtime = mongoRuntimeOptions();
  if (!process.env.MONGO_TEST_URL)
    requireFact(
      runtime.dbName && !['admin', 'local', 'config'].includes(runtime.dbName),
      'REMINDER_DATABASE_REQUIRED',
    );
  const options = {
    monitorCommands: !!observe,
    serverSelectionTimeoutMS: 3000,
    ...(process.env.MONGO_TEST_URL
      ? {}
      : {
          dbName: runtime.dbName,
          ...(runtime.user && {
            auth: { username: runtime.user, password: runtime.pass },
          }),
        }),
  };
  // Calculation/fix never loads Nest or registers Mongoose models.
  if (!apply) {
    const client = new mongo.MongoClient(uri, options);
    if (observe) client.on('commandStarted', observe);
    try {
      await client.connect();
      const importer = new TherapyReminderImport(client.db());
      if (fix) {
        const cutover = args
          .find((arg) => arg.startsWith('--cutover-at='))
          ?.slice('--cutover-at='.length);
        requireFact(
          cutover &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(cutover),
          'REMINDER_CUTOVER_REQUIRED',
        );
        const instant = new Date(cutover);
        requireFact(
          Number.isFinite(instant.getTime()) &&
            instant.toISOString() ===
              cutover.replace(/(?<!\.\d{3})Z$/, '.000Z'),
          'REMINDER_CUTOVER_REQUIRED',
        );
        return await importer.fixBoundary(instant);
      }
      requireFact(!args.length, 'REMINDER_ARGUMENT_INVALID');
      return await importer.calculate();
    } finally {
      await client.close();
    }
  }
  requireFact(
    !args.some((arg) => arg.startsWith('--cutover-at=')),
    'REMINDER_ARGUMENT_INVALID',
  );
  const connection = await createConnection(uri, {
    ...options,
    ...(process.env.MONGO_TEST_URL ? {} : runtime),
    autoCreate: false,
    autoIndex: false,
  }).asPromise();
  let context: Awaited<
    ReturnType<
      typeof import('./therapy-reminder-import-runtime')['offlineReminderRuntime']
    >
  >;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { offlineReminderRuntime } = await import(
      './therapy-reminder-import-runtime'
    );
    context = await offlineReminderRuntime(connection);
    return await new TherapyReminderImport(
      connection.db,
      context.handoffs,
    ).apply(() => stopped);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await context?.close();
    await connection.close();
  }
}
if (require.main === module)
  reminderImportCli()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(
        error instanceof MigrationError
          ? error.message
          : 'REMINDER_IMPORT_FAILED',
      );
      process.exitCode = 1;
    });
