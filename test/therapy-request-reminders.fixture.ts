import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { createConnection, mongo } from 'mongoose';
import { TherapyRequestsService } from '@/therapy-requests/therapy-requests.service';
import { TherapyRequestRemindersService } from '@/therapy-requests/therapy-request-reminders.service';
import { TherapyRequestClock } from '@/therapy-requests/therapy-request-clock';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  Application,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  TherapyRequest,
  schemaTherapyRequest,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { User, userSchema } from '@/users/schemas/user.schema';
import {
  Psychologist,
  psychologistSchema,
} from '@/psychologists/schemas/psychologist.schema';
import { UsersService } from '@/users/users.service';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { TherapyRequestClassifierService } from '@/therapy-requests/therapy-request-classifier.service';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import {
  beginAssignment,
  requestVersion,
} from '@/therapy-requests/therapy-request-assignment';
import { Role } from '@/roles/enums/roles.enum';

export const reminderMongoDescribe = process.env.MONGO_TEST_URL
  ? describe
  : describe.skip;
export async function reminderFixture() {
  const target = new URL(process.env.MONGO_TEST_URL);
  if (
    target.protocol !== 'mongodb:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    !/^\/[a-z0-9_]+_test$/.test(target.pathname)
  )
    throw new Error('Expected a dedicated local MongoDB URL ending in _test');
  // The supplied DB is a prefix only. Cleanup is confined to this test run.
  target.pathname = '/reminders_' + newId() + '_test';
  const reminderTestUrl = target.toString();
  const connection = await createConnection(reminderTestUrl, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 2000,
    monitorCommands: true,
  }).asPromise();
  const ids = {
    request: newId(),
    owner: newId(),
    otherOwner: newId(),
    ownerUser: newId(),
    otherUser: newId(),
    admin: newId(),
    editor: newId(),
    client: newId(),
    application: newId(),
  };
  const definitions = [
    { name: Application.name, schema: applicationSchema },
    { name: TherapyRequest.name, schema: schemaTherapyRequest },
    { name: User.name, schema: userSchema },
    { name: Psychologist.name, schema: psychologistSchema },
  ];
  const notifications = { create: jest.fn().mockResolvedValue(true) };
  const module = await Test.createTestingModule({
    providers: [
      ...definitions.map(({ name, schema }) => ({
        provide: getModelToken(name),
        useValue: connection.model(name, schema),
      })),
      UsersService,
      PsychologistsService,
      TherapyRequestsService,
      ApplicationHandoffService,
      TherapyRequestRemindersService,
      TherapyRequestClock,
      TherapyRequestClassifierService,
      { provide: NotificationsService, useValue: notifications },
      {
        provide: ConfigService,
        useValue: {
          get: (key: string) =>
            key === 'APPLICATION_ASSIGNMENTS_ENABLED' ? 'true' : undefined,
        },
      },
    ],
  }).compile();
  const records = new CourseRecords(connection.db);
  const clock = module.get(TherapyRequestClock);
  let now = new Date('2026-12-30T11:00:00Z');
  clock.setClock(() => now);
  const setNow = (value: Date) => {
    now = value;
  };
  const actor = {
    userId: ids.ownerUser,
    owner: ids.owner,
    roles: [Role.Psychologist],
    clientName: 'reminder-test-bot',
  };
  const admin = {
    userId: ids.admin,
    roles: [Role.Admin],
    clientName: actor.clientName,
  };
  const sessions = [
    { userId: ids.ownerUser, telegramId: '111' },
    { userId: ids.admin, telegramId: '222' },
    { userId: ids.editor, telegramId: '333' },
    { userId: ids.otherUser, telegramId: '444' },
  ];
  const read = () => records.requests.findOne({ _id: oid(ids.request) });
  const selection = async () => {
    const row = await read();
    return {
      expectedAssignmentRevision: row.assignmentRevision ?? null,
      expectedCourseVersion: requestVersion(row),
      expectedOwner: row.psychologist ? String(row.psychologist) : null,
      context: 'personal' as const,
    };
  };
  async function seed(
    linked = false,
    assignedAt = new Date('2026-12-20T11:00:00Z'),
  ) {
    await connection.dropDatabase();
    setNow(new Date('2026-12-30T11:00:00Z'));
    await records.users.insertMany([
      {
        _id: oid(ids.ownerUser),
        name: 'Owner',
        roles: [Role.Psychologist],
        telegramId: '111',
      },
      {
        _id: oid(ids.otherUser),
        name: 'Other',
        roles: [Role.Psychologist],
        telegramId: '444',
      },
      {
        _id: oid(ids.admin),
        name: 'Admin',
        roles: [Role.Admin],
        telegramId: '222',
      },
      {
        _id: oid(ids.editor),
        name: 'Editor',
        roles: [Role.Editor],
        telegramId: '333',
      },
      { _id: oid(ids.client), name: 'Client', roles: [Role.User] },
    ]);
    await records.profiles.insertMany([
      { _id: oid(ids.owner), user: oid(ids.ownerUser), clients: [] },
      { _id: oid(ids.otherOwner), user: oid(ids.otherUser), clients: [] },
    ]);
    await connection.db.createCollection('therapysessions');
    const row: mongo.Document = {
      _id: oid(ids.request),
      psychologist: oid(ids.owner),
      user: oid(ids.client),
      name: 'Synthetic request',
      descr: 'Synthetic request body',
      contacts: [],
      accepted: false,
      courseRevision: 0,
      createdBy: ids.admin,
      createdAt: assignedAt,
      ...beginAssignment({}, assignedAt).$set,
    };
    if (linked)
      Object.assign(row, {
        sourceApplicationId: oid(ids.application),
        websiteHandoff: { state: 'awaiting', revision: 1 },
        handoffSnapshot: {
          contact: {
            type: 'telegram',
            username: 'syntheticclient',
            provenance: 'preferred',
            verified: false,
          },
        },
        handoffHistory: [
          {
            state: 'awaiting',
            revision: 1,
            owner: ids.owner,
            actorId: ids.admin,
            at: assignedAt,
          },
        ],
      });
    await records.requests.insertOne(row);
    if (linked)
      await connection.db.collection('applications').insertOne({
        _id: oid(ids.application),
        formType: 'specialist_request',
        status: 'new',
        applicant: {
          name: 'Synthetic',
          preferredContact: {
            type: 'telegram_username',
            username: 'syntheticclient',
          },
        },
        handoff: {
          requestId: ids.request,
          psychologistId: ids.owner,
          recipientId: ids.ownerUser,
          state: 'awaiting',
          revision: 1,
        },
        editRevision: 0,
        visibilityRevision: 0,
      });
    notifications.create.mockClear();
  }
  return {
    reminderTestUrl,
    connection,
    module,
    records,
    ids,
    clock,
    setNow,
    actor,
    admin,
    sessions,
    notifications,
    seed,
    read,
    selection,
    service: module.get(TherapyRequestsService),
    handoffs: module.get(ApplicationHandoffService),
    reminders: module.get(TherapyRequestRemindersService),
    close: async () => {
      await module.close();
      await connection.dropDatabase();
      await connection.close();
    },
  };
}
export type ReminderFixture = Awaited<ReturnType<typeof reminderFixture>>;
