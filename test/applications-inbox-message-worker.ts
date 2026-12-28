// A4 subprocess: synthetic standalone only; no HTTP listener or Telegram.
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ApplicationsModule } from '@/applications/applications.module';
import { ApplicationMessagingPolicyModule } from '@/common/application-messaging/application-messaging-policy.module';
import {
  MongoConnectionsModule,
  mongoConnectionInput,
} from '@/events/registration-connection';

async function main() {
  const url = new URL(process.env.MONGO_TEST_URL);
  if (
    url.protocol !== 'mongodb:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/inbox_[a-f0-9]+_test$/.test(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('synthetic_inbox_database_required');
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
      MongoConnectionsModule.forRoot(
        mongoConnectionInput(url.toString(), {
          autoIndex: false,
          serverSelectionTimeoutMS: 2000,
        }),
      ),
      ApplicationMessagingPolicyModule,
      ApplicationsModule,
    ],
  }).compile();
  const connection = module.get<Connection>(getConnectionToken());
  const db = connection.db;
  const original = db.collection.bind(db);
  const boundary = process.env.INBOX_REPLY_CRASH_BOUNDARY;
  db.collection = ((name: string, options: any) => {
    const collection = original(name, options);
    const update = collection.updateOne.bind(collection);
    collection.updateOne = (async (filter: any, change: any, options: any) => {
      const parent =
        name === 'applications' &&
        String(filter._id) === process.env.INBOX_APPLICATION_ID;
      if (
        parent &&
        boundary === 'before_release' &&
        change.$unset?.replyOperation !== undefined
      )
        process.exit(71);
      const result = await update(filter, change, options);
      if (
        result.matchedCount &&
        ((parent &&
          boundary === 'parent_applied' &&
          filter['replyOperation.phase'] === 'reserved' &&
          Array.isArray(change)) ||
          (name === 'application_messages' &&
            boundary === 'message_applied' &&
            String(filter._id) === process.env.INBOX_MESSAGE_ID &&
            change.$set?.replyEffect === 'applied'))
      )
        process.exit(71);
      return result;
    }) as typeof collection.updateOne;
    return collection;
  }) as typeof db.collection;
  const app = module.createNestApplication({ logger: false });
  await app.init();
  await app.close();
}

main().catch((error) => {
  process.stderr.write(
    `synthetic_worker_failed:${error.name}:${error.message}\n`,
  );
  process.exitCode = 1;
});
