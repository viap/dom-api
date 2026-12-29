import {
  INestApplication,
  Module,
  MiddlewareConsumer,
  RequestMethod,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { ThrottlerModule } from '@nestjs/throttler';
import { Connection, createConnection, Types } from 'mongoose';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { ApplicationsModule } from '@/applications/applications.module';
import { UsersModule } from '@/users/users.module';
import { AuthModule } from '@/auth/auth.module';
import { APP_GUARD_PROVIDERS } from '@/common/guards/app-guards';
import { ApplicationMessagingPolicyModule } from '@/common/application-messaging/application-messaging-policy.module';
import { SanitizationMiddleware } from '@/common/middleware/sanitization.middleware';
import { Role } from '@/roles/enums/roles.enum';
import { randomUUID } from 'node:crypto';
import {
  MongoConnectionsModule,
  mongoConnectionInput,
} from '@/events/registration-connection';

export const inboxTestUrl = () => {
  const url = new URL(process.env.MONGO_TEST_URL ?? 'http://invalid');
  if (
    url.protocol !== 'mongodb:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/[a-zA-Z0-9_-]+_test$/.test(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      'MONGO_TEST_URL must use localhost and a database ending in _test',
    );
  return url.toString();
};
export const web = { name: 'inbox-web', password: 'synthetic-web-password' };
export const bot = { name: 'inbox-bot', password: 'synthetic-bot-password' };
@Module({})
class InboxTestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(SanitizationMiddleware)
      .forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
export async function inboxFixture({
  monitorCommands = false,
  rateLimit = false,
} = {}) {
  const url = new URL(inboxTestUrl());
  url.pathname = `/inbox_${randomUUID().replace(/-/g, '')}_test`;
  const testUrl = url.toString();
  Object.assign(process.env, {
    WEB_CLIENT_NAME: web.name,
    WEB_CLIENT_PASSWORD: web.password,
    BOT_CLIENT_NAME: bot.name,
    BOT_CLIENT_PASSWORD: bot.password,
    PUBLIC_WEB_URL: 'https://example.test',
    APPLICATION_ASSIGNMENTS_ENABLED: 'true',
    APPLICATION_MESSAGING_ENABLED: 'true',
  });
  const module = await Test.createTestingModule({
    imports: [
      InboxTestModule,
      ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
      MongoConnectionsModule.forRoot(
        mongoConnectionInput(testUrl, {
          serverSelectionTimeoutMS: 2000,
          autoIndex: false,
          monitorCommands,
        }),
      ),
      ThrottlerModule.forRoot([
        { ttl: 60000, limit: 300, ...(!rateLimit && { skipIf: () => true }) },
      ]),
      ApplicationMessagingPolicyModule,
      UsersModule,
      AuthModule,
      ApplicationsModule,
    ],
    providers: APP_GUARD_PROVIDERS,
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.use(new SanitizationMiddleware().use.bind(new SanitizationMiddleware()));
  const connection = module.get<Connection>(getConnectionToken());
  const peer = await createConnection(testUrl, {
    serverSelectionTimeoutMS: 2000,
  }).asPromise();
  await Promise.all(
    [
      'Application',
      'DomainEvent',
      'ApplicationEditorOperation',
      'TherapyRequest',
      'ApplicationMessage',
      'ApplicationAssignmentDelivery',
      'TelegramIdentity',
      'TelegramLinkSession',
      'TelegramContactSession',
    ].map((name) => connection.models[name].createIndexes()),
  );
  await app.listen(0, '127.0.0.1');
  const http = () => request(app.getHttpServer());
  const domainId = new Types.ObjectId();
  const programId = new Types.ObjectId();
  const eventId = new Types.ObjectId();
  await connection.collection('domains').insertOne({
    _id: domainId,
    code: 'inbox-' + domainId,
    slug: String(domainId),
    title: 'Synthetic domain',
    isActive: true,
  });
  await connection.collection('programs').insertOne({
    _id: programId,
    domainId,
    title: 'Synthetic program',
    status: 'active',
    slug: String(programId),
    modules: [],
    speakerIds: [],
    organizerIds: [],
    partnerIds: [],
  });
  await connection.collection('events').insertOne({
    _id: eventId,
    domainId,
    title: 'Synthetic event',
    status: 'registration_open',
    slug: String(eventId),
    startAt: '2099-01-01T10:00:00Z',
    endAt: '2099-01-01T11:00:00Z',
    registration: { isOpen: true },
    speakerIds: [],
    organizerIds: [],
    partnerIds: [],
  });
  const actors: Record<string, { id: string; token: string }> = {};
  for (const role of [Role.Admin, Role.Editor, Role.User]) {
    const id = new Types.ObjectId().toString();
    await connection.collection('users').insertOne({
      _id: new Types.ObjectId(id),
      name: 'Synthetic ' + role,
      roles: [role],
    });
    actors[role] = { id, token: module.get(JwtService).sign({ userId: id }) };
  }
  const link = (
    await http()
      .post('/telegram-contact/link')
      .send({ apiClient: web })
      .expect(201)
  ).body;
  await http()
    .post('/telegram-contact/link/confirm')
    .send({
      apiClient: bot,
      startToken: link.startToken,
      privateChatId: '990000001',
      telegram: {
        id: '990000001',
        first_name: 'Synthetic',
        username: 'inbox_test',
      },
    })
    .expect(200);
  const session = (
    await http()
      .post('/telegram-contact/link/status')
      .send({ apiClient: web, browserProof: link.browserProof })
      .expect(200)
  ).body;
  return {
    app,
    testUrl,
    module,
    connection,
    peer,
    http,
    domainId,
    programId,
    eventId,
    actors,
    session,
    async close() {
      await app.close();
      await peer.dropDatabase();
      await peer.close();
    },
  };
}
export type InboxFixture = Awaited<ReturnType<typeof inboxFixture>>;
export function intake(
  f: InboxFixture,
  formType = 'general',
  version = 3,
  contact = 'phone',
) {
  const payloads = {
    general: { message: 'Synthetic message' },
    partnership: {
      organizationName: 'Synthetic organization',
      message: 'Synthetic message',
    },
    corporate_training: {
      companyName: 'Synthetic company',
      message: 'Synthetic message',
    },
    program_enrollment: {
      programId: String(f.programId),
      message: 'Synthetic message',
    },
    event_registration: {
      eventId: String(f.eventId),
      message: 'Synthetic message',
    },
    specialist_request:
      version === 1
        ? {
            specialization: 'Synthetic specialty',
            message: 'Synthetic message',
          }
        : { consultationFormat: 'online', message: 'Synthetic message' },
    supervision: {
      requestText: 'Synthetic request',
      professionalRole: 'Synthetic role',
      formatPreference: 'group',
    },
  };
  return {
    domainId: String(f.domainId),
    formType,
    schemaVersion: version,
    payload: payloads[formType],
    applicant: {
      name: 'Synthetic applicant',
      ...(version < 3
        ? { contacts: [{ network: 'telegram', username: 'inbox_test' }] }
        : {
            preferredContact:
              contact === 'phone'
                ? {
                    type: 'phone',
                    phoneE164: '+995555010101',
                    whatsappAvailable: false,
                  }
                : contact === 'username'
                ? {
                    type: 'telegram_username',
                    username: 'inbox_test',
                    verification: 'unverified',
                  }
                : { type: 'telegram_identity' },
          }),
    },
  };
}
