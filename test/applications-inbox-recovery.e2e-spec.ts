import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createConnection, Types, mongo, Connection } from 'mongoose';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { applicationMessageSchema } from '@/applications/schemas/application-message.schema';
import { applicationSchema } from '@/applications/schemas/application.schema';
import { NotificationsService } from '@/notifications/notifications.service';
import { schemaNotification } from '@/notifications/schemas/notification.schema';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { applicationAssignmentDeliverySchema } from '@/applications/schemas/application-assignment-delivery.schema';
import { Role } from '@/roles/enums/roles.enum';
import { assignmentCollection } from '@/applications/application-delivery-lifecycle';
import {
  recoverDeliveryOperations,
  runDeliveryOperation,
} from '@/applications/application-delivery-operation';
import { inboxTestUrl } from './applications-inbox.fixture';
import {
  describe as diagnostic,
  resume,
  clientOptions,
} from '../scripts/application-inbox-recovery';

function recoveryUrl() {
  const url = new URL(inboxTestUrl());
  url.pathname = '/inbox_recovery_' + randomUUID().replace(/-/g, '') + '_test';
  return url.toString();
}

describe('offline inbox recovery fence', () => {
  it.each(['lifecycleOperation', 'writeAttempt'])(
    'requires an exact stopped %s and explicit drain confirmation',
    async (slot) => {
      const db = await createConnection(recoveryUrl(), {
        serverSelectionTimeoutMS: 2000,
      }).asPromise();
      try {
        const rows = db.db.collection('applications');
        const _id = new Types.ObjectId();
        const op = {
          key: randomUUID(),
          phase: slot === 'lifecycleOperation' ? 'admitted' : 'reserved',
          generation: 4,
          uncertain: true,
          owner: { host: hostname(), pid: process.pid, token: randomUUID() },
          command: { note: 'private-body' },
        };
        const doc = { _id, [slot]: op, applicant: { name: 'private-name' } };
        await rows.insertOne(doc);
        const args = [
          String(_id),
          slot,
          op.key,
          slot === 'writeAttempt' ? diagnostic(doc)[0].fingerprint : '4',
          op.phase,
          '--confirmed-writers-and-db-drained',
        ];
        expect(JSON.stringify(diagnostic(doc))).not.toContain('private-');
        for (const invalid of [
          args.slice(0, -1),
          [...args.slice(0, -1), '--wrong'],
        ]) {
          await expect(resume(rows, invalid)).rejects.toThrow(
            'Invalid resume arguments',
          );
          expect(await rows.findOne({ _id })).toEqual(doc);
        }
        expect(await resume(rows, args)).toBe(false);
        const pid = Number(
          execFileSync(process.execPath, ['-e', 'console.log(process.pid)'])
            .toString()
            .trim(),
        );
        await rows.updateOne({ _id }, { $set: { [slot + '.owner.pid']: pid } });
        if (slot === 'writeAttempt') {
          // Owner changed since inspection. The old digest cannot authorize recovery.
          expect(await resume(rows, args)).toBe(false);
          args[3] = diagnostic(await rows.findOne({ _id }))[0].fingerprint;
        }
        const stale = slot === 'writeAttempt' ? '0'.repeat(64) : '3';
        expect(
          await resume(
            rows,
            args.map((v, i) => (i === 3 ? stale : v)),
          ),
        ).toBe(false);
        expect(
          await resume(
            rows,
            args.map((v, i) => (i === 2 ? 'wrong' : v)),
          ),
        ).toBe(false);
        const wrongPhase = resume(
          rows,
          args.map((v, i) => (i === 4 ? 'old' : v)),
        );
        if (slot === 'writeAttempt')
          await expect(wrongPhase).rejects.toThrow('Invalid resume arguments');
        else expect(await wrongPhase).toBe(false);
        expect(await resume(rows, args)).toBe(true);
        expect(await resume(rows, args)).toBe(false);
        const result = await rows.findOne({ _id });
        expect(result[slot].uncertain).toBeUndefined();
        expect(result[slot]).toMatchObject({
          command: op.command,
          phase: op.phase,
          key: op.key,
          generation: 4,
        });
        expect(diagnostic(result)).toEqual([]);
      } finally {
        await db.dropDatabase();
        await db.close();
      }
    },
  );
});

describe('delivery offline recovery', () => {
  let connection: Connection;
  let workerUrl: string;
  beforeAll(async () => {
    workerUrl = recoveryUrl();
    connection = await createConnection(workerUrl, {
      serverSelectionTimeoutMS: 2000,
      autoIndex: false,
      autoCreate: false,
    }).asPromise();
  });
  afterAll(async () => {
    if (connection) {
      await connection.dropDatabase();
      await connection.close();
    }
  });

  const deadOwner = () => ({
    host: hostname(),
    pid: Number(
      execFileSync(process.execPath, ['-e', 'console.log(process.pid)'])
        .toString()
        .trim(),
    ),
    instance: randomUUID(),
    startedAt: new Date(),
  });
  it('Восстанавливает позднюю доставку после 100 чужих владельцев и отказа строки', async () => {
    const kind = 'late_' + randomUUID();
    const rows = Array.from({ length: 102 }, (_, index) => ({
      _id: new Types.ObjectId(),
      deliveryOperation: {
        key: randomUUID(),
        kind,
        command: {},
        uncertain: false,
        startedAt: new Date(0),
        owner: {
          host: index < 100 ? 'other' : hostname(),
          pid: process.pid,
          instance: 'previous',
          startedAt: new Date(0),
        },
      },
    }));
    const parents = connection.db.collection('applications');
    await parents.insertMany(rows);
    try {
      const recover = jest.fn(async (row) => {
        if (row._id.equals(rows[100]._id)) throw new Error('synthetic');
      });
      await recoverDeliveryOperations(connection.db, [kind], recover);
      expect(recover).toHaveBeenCalledTimes(2);
      expect(
        (await parents.findOne({ _id: rows[101]._id })).deliveryOperation,
      ).toBeUndefined();
      expect(
        (await parents.findOne({ _id: rows[100]._id })).deliveryOperation
          .uncertain,
      ).toBe(false);
      expect(
        await parents.countDocuments({ 'deliveryOperation.kind': kind }),
      ).toBe(101);
    } finally {
      await parents.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
    }
  });

  const argsFor = (row) => {
    const [item] = diagnostic(row);
    return [
      item.id,
      item.slot,
      item.key,
      item.fingerprint,
      item.kind,
      '--confirmed-writers-and-db-drained',
    ];
  };

  it.each(['before', 'after'])(
    'recovers an actual claim crash %s its Mongo write only after offline drain',
    async (boundary) => {
      const rows = connection.db.collection('applications');
      const messages = connection.db.collection('application_messages');
      const _id = new Types.ObjectId();
      const messageId = new Types.ObjectId();
      await rows.insertOne({ _id });
      await messages.insertOne({
        _id: messageId,
        applicationId: _id,
        telegramIdentityId: new Types.ObjectId(),
        direction: 'outbound',
        status: 'pending',
        text: 'SYNTHETIC',
        createdAt: new Date(),
      });
      const script = `
      const { createConnection } = require('mongoose');
      const { ApplicationMessagesService } = require('./src/applications/application-messages.service');
      const { applicationMessageSchema } = require('./src/applications/schemas/application-message.schema');
      const { applicationSchema } = require('./src/applications/schemas/application.schema');
      (async () => {
        const [url, boundary] = process.argv.slice(1);
        const connection = await createConnection(url, { serverSelectionTimeoutMS: 2000, autoIndex: false, autoCreate: false }).asPromise();
        const messages = connection.model('ApplicationMessage', applicationMessageSchema);
        const applications = connection.model('Application', applicationSchema);
        const write = messages.findOneAndUpdate.bind(messages);
        messages.findOneAndUpdate = (...args) => ({ exec: async () => {
          if (boundary === 'before') process.exit(74);
          await write(...args).exec();
          process.exit(74);
        } });
        const service = new ApplicationMessagesService(messages, applications,
          { getIdentityForMessaging: async () => ({ privateChatId: 'synthetic' }) }, {}, {}, {},
          { get: () => 'https://example.test' }, { enabled: true });
        await service.claimNext({});
        process.exit(75);
      })().catch(() => process.exit(76));
    `;
      const child = spawnSync(
        process.execPath,
        [
          '-r',
          'ts-node/register',
          '-r',
          'tsconfig-paths/register',
          '-e',
          script,
          workerUrl,
          boundary,
        ],
        { cwd: resolve(__dirname, '..'), env: process.env, timeout: 30000 },
      );
      if (child.status !== 74) throw new Error(child.stderr.toString());
      const fenced = await rows.findOne({ _id });
      expect(fenced.deliveryOperation.uncertain).toBe(true);
      const service = new ApplicationMessagesService(
        (connection.models.ApplicationMessage ??
          connection.model(
            'ApplicationMessage',
            applicationMessageSchema,
          )) as any,
        (connection.models.Application ??
          connection.model('Application', applicationSchema)) as any,
        {} as any,
        {} as any,
        {} as any,
        { recoverApplicationDispatches: async () => undefined } as any,
        { get: () => 'https://example.test' } as any,
        { enabled: true } as any,
      );
      await service.sweep();
      await service.sweep();
      expect((await rows.findOne({ _id })).deliveryOperation).toEqual(
        fenced.deliveryOperation,
      );
      // The child exited at an exact awaited boundary with autoIndex disabled.
      // There are no outstanding server writes in this synthetic fixture.
      expect(await resume(rows, argsFor(fenced))).toBe(true);
      await service.sweep();
      expect((await rows.findOne({ _id })).deliveryOperation).toBeUndefined();
      expect((await messages.findOne({ _id: messageId })).status).toBe(
        boundary === 'before' ? 'pending' : 'sending',
      );
      if (boundary === 'after') {
        service.setClock(() => new Date(Date.now() + 121000));
        await service.sweepExpired();
        expect((await messages.findOne({ _id: messageId })).status).toBe(
          'unknown',
        );
      }
      await messages.deleteOne({ _id: messageId });
    },
    40000,
  );

  it('retains a transport-uncertain fence while a server write can still finish', async () => {
    const rows = connection.db.collection('applications');
    const _id = new Types.ObjectId();
    await rows.insertOne({ _id });
    let finish: () => void;
    const delayed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let pending: Promise<unknown>;
    await expect(
      runDeliveryOperation(
        connection.db,
        _id,
        'message_claim',
        {},
        async () => {
          pending = delayed.then(() =>
            connection.db
              .collection('application_messages')
              .insertOne({ applicationId: _id, status: 'sending' }),
          );
          throw new mongo.MongoNetworkError('synthetic connection loss');
        },
      ),
    ).rejects.toThrow('synthetic connection loss');
    const before = await rows.findOne({ _id });
    const recover = jest.fn();
    await recoverDeliveryOperations(connection.db, ['message_claim'], recover);
    await recoverDeliveryOperations(connection.db, ['message_claim'], recover);
    expect(recover).not.toHaveBeenCalled();
    expect(await rows.findOne({ _id })).toEqual(before);
    expect(await resume(rows, argsFor(before))).toBe(false);
    finish();
    await pending;
    await recoverDeliveryOperations(connection.db, ['message_claim'], recover);
    expect(await rows.findOne({ _id })).toEqual(before);
  });

  it('binds drain confirmation to the complete snapshot and changes no business data', async () => {
    const rows = connection.db.collection('applications');
    const _id = new Types.ObjectId();
    const operation = {
      key: randomUUID(),
      kind: 'message_queue',
      owner: deadOwner(),
      startedAt: new Date(),
      uncertain: true,
      command: { clientMessageId: randomUUID(), text: 'private-body' },
    };
    await rows.insertOne({
      _id,
      deliveryOperation: operation,
      applicant: { name: 'private-name' },
    });
    const before = await rows.findOne({ _id });
    const args = argsFor(before);
    expect(JSON.stringify(diagnostic(before))).not.toContain('private-');
    for (const invalid of [
      args.slice(0, -1),
      [...args.slice(0, -1), '--wrong'],
    ]) {
      await expect(resume(rows, invalid)).rejects.toThrow(
        'Invalid resume arguments',
      );
      expect(await rows.findOne({ _id })).toEqual(before);
    }
    await rows.updateOne(
      { _id },
      { $set: { 'deliveryOperation.owner.instance': randomUUID() } },
    );
    expect(await resume(rows, args)).toBe(false);
    const current = await rows.findOne({ _id });
    const write = rows.updateOne.bind(rows);
    const race = jest
      .spyOn(rows, 'updateOne')
      .mockImplementationOnce(async (filter, update) => {
        await write(
          { _id },
          {
            $set: { 'deliveryOperation.command.clientMessageId': randomUUID() },
          },
        );
        return write(filter, update);
      });
    expect(await resume(rows, argsFor(current))).toBe(false);
    race.mockRestore();
    const final = await rows.findOne({ _id });
    expect(await resume(rows, argsFor(final))).toBe(true);
    const { uncertain: _uncertain, ...expected } = final.deliveryOperation;
    void _uncertain;
    expect(await rows.findOne({ _id })).toEqual({
      ...final,
      deliveryOperation: expected,
    });
    expect(await resume(rows, argsFor(final))).toBe(false);
    await recoverDeliveryOperations(
      connection.db,
      ['message_queue'],
      async () => undefined,
    );
    expect(await rows.findOne({ _id })).toEqual({
      _id,
      applicant: before.applicant,
    });
  });

  it('isolates a failed recovery row and fences an uncertain transport failure', async () => {
    const rows = connection.db.collection('applications');
    const owner = deadOwner();
    const ids = [new Types.ObjectId(), new Types.ObjectId()];
    for (const _id of ids)
      await rows.insertOne({
        _id,
        deliveryOperation: {
          key: randomUUID(),
          kind: 'test_recovery',
          owner,
          command: {},
          startedAt: new Date(),
          uncertain: false,
        },
      });
    const visited: string[] = [];
    await recoverDeliveryOperations(
      connection.db,
      ['test_recovery'],
      async (row) => {
        visited.push(String(row._id));
        if (row._id.equals(ids[0]))
          throw Object.assign(new Error('private-error'), {
            name: 'MongoNetworkTimeoutError',
          });
      },
    );
    expect(visited).toEqual(ids.map(String));
    const failed = await rows.findOne({ _id: ids[0] });
    expect(failed.deliveryOperation.uncertain).toBe(true);
    expect(
      (await rows.findOne({ _id: ids[1] })).deliveryOperation,
    ).toBeUndefined();
    await recoverDeliveryOperations(
      connection.db,
      ['test_recovery'],
      async () => {
        throw new Error('must not retry');
      },
    );
    expect(await rows.findOne({ _id: ids[0] })).toEqual(failed);
  });

  it('retries a recoverable failure on the following sweep', async () => {
    const rows = connection.db.collection('applications');
    const _id = new Types.ObjectId();
    const kind = 'test_recovery_retry';
    await rows.insertOne({
      _id,
      deliveryOperation: {
        key: randomUUID(),
        kind,
        owner: deadOwner(),
        command: {},
        startedAt: new Date(),
        uncertain: false,
      },
    });
    const retry = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('ordinary failure'))
      .mockResolvedValue(undefined);
    await recoverDeliveryOperations(connection.db, [kind], retry);
    expect((await rows.findOne({ _id })).deliveryOperation.uncertain).toBe(
      false,
    );
    await recoverDeliveryOperations(connection.db, [kind], retry);
    expect(retry).toHaveBeenCalledTimes(2);
    expect((await rows.findOne({ _id })).deliveryOperation).toBeUndefined();
  });

  it('uses the established separate Mongo credentials only when both are supplied', () => {
    const transport = {
      retryWrites: false,
      readPreference: 'primary',
      serverSelectionTimeoutMS: 5000,
    };
    expect(clientOptions({})).toEqual(transport);
    expect(
      clientOptions({ MONGO_INITDB_ROOT_USERNAME: 'synthetic-user' }),
    ).toEqual(transport);
    expect(
      clientOptions({
        MONGO_INITDB_ROOT_USERNAME: 'synthetic-user',
        MONGO_INITDB_ROOT_PASSWORD: 'synthetic-password',
      }),
    ).toEqual({
      ...transport,
      auth: { username: 'synthetic-user', password: 'synthetic-password' },
      authSource: 'admin',
    });
  });

  function notificationService() {
    const model =
      connection.models.Notification ??
      connection.model('Notification', schemaNotification);
    const service = new NotificationsService(
      model as any,
      {
        getById: async (id) => ({ _id: new Types.ObjectId(id), roles: [] }),
      } as any,
    );
    return { model, service };
  }

  it('REV-004 startup keeps corrupt rows fenced and processes later replies and notifications', async () => {
    const parents = connection.db.collection('applications');
    const messages = connection.db.collection('application_messages');
    const [badReply, goodReply, badCreation, goodCreation] = Array.from(
      { length: 4 },
      () => new Types.ObjectId(),
    );
    for (const _id of [badReply, goodReply, badCreation, goodCreation])
      await parents.insertOne({
        _id,
        formType: 'general',
        applicant: { name: 'Synthetic applicant' },
        creationProtocolVersion: 1,
        initialNotification: { state: 'unavailable' },
      });
    await parents.updateOne(
      { _id: badReply },
      {
        $set: {
          replyOperation: {
            key: randomUUID(),
            phase: 'reserved',
            messageId: new Types.ObjectId(),
          },
        },
      },
    );
    await parents.updateOne(
      { _id: goodReply },
      { $set: { trash: { at: new Date() } } },
    );
    await messages.insertOne({
      applicationId: goodReply,
      direction: 'inbound',
      status: 'received',
      replyEffect: 'pending',
      text: 'SYNTHETIC',
      createdAt: new Date(),
    });
    for (const _id of [badCreation, goodCreation])
      await parents.updateOne(
        { _id },
        { $set: { initialNotification: { state: 'pending' } } },
      );
    await connection.db.collection('notifications').insertOne({
      applicationEvent: {
        version: 1,
        kind: 'creation',
        eventId: String(badCreation),
        applicationId: badCreation,
      },
      recipients: [new Types.ObjectId()],
      received: [],
      roles: [],
      status: 'active',
    });
    const applications =
      connection.models.Application ??
      connection.model('Application', applicationSchema);
    const messageModel =
      connection.models.ApplicationMessage ??
      connection.model('ApplicationMessage', applicationMessageSchema);
    const service = new ApplicationMessagesService(
      messageModel as any,
      applications as any,
      {} as any,
      {} as any,
      {
        resolveAudience: async () => ({
          mode: 'configured',
          roles: [],
          recipientIds: [String(new Types.ObjectId())],
        }),
      } as any,
      notificationService().service,
      { get: () => 'https://example.test' } as any,
      { enabled: true } as any,
    );
    try {
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
    } finally {
      await service.onApplicationShutdown();
    }
    expect(
      (await parents.findOne({ _id: badReply })).replyOperation,
    ).toBeTruthy();
    expect((await parents.findOne({ _id: goodReply })).trash).toBeUndefined();
    expect((await parents.findOne({ _id: goodReply })).replyRevision).toBe(1);
    expect(
      (await messages.findOne({ applicationId: goodReply })).notification.state,
    ).toBe('created');
    expect(
      (await parents.findOne({ _id: badCreation })).initialNotification.state,
    ).toBe('pending');
    expect(
      (await parents.findOne({ _id: goodCreation })).initialNotification.state,
    ).toBe('created');
    // Remove only synthetic broken fixtures so later independent cases need no retries.
    await parents.deleteMany({ _id: { $in: [badReply, badCreation] } });
  });

  it.each([
    ['message_queue', false],
    ['message_queue', true],
    ['notification_custom', false],
    ['notification_custom', true],
    ['notification_dispatch', false],
    ['notification_dispatch', true],
    ['assignment_claim', false],
    ['assignment_claim', true],
  ])(
    'drains %s with effect=%s without creating a new grant',
    async (kind: string, effect: boolean) => {
      const parents = connection.db.collection('applications');
      const messages = connection.db.collection('application_messages');
      const notifications = connection.db.collection('notifications');
      const assignments = connection.db.collection<any>(assignmentCollection);
      const applicationId = new Types.ObjectId();
      const userId = new Types.ObjectId();
      const notificationId = new Types.ObjectId();
      const claimId = randomUUID();
      const clientMessageId = randomUUID();
      const applications =
        connection.models.Application ??
        connection.model('Application', applicationSchema);
      const messageModel =
        connection.models.ApplicationMessage ??
        connection.model('ApplicationMessage', applicationMessageSchema);
      const deliveryModel =
        connection.models.ApplicationAssignmentDelivery ??
        connection.model(
          'ApplicationAssignmentDelivery',
          applicationAssignmentDeliverySchema,
        );
      const messaging = new ApplicationMessagesService(
        messageModel as any,
        applications as any,
        {} as any,
        {} as any,
        {} as any,
        notificationService().service,
        { get: () => 'https://example.test' } as any,
        { enabled: true } as any,
      );
      const assignment = new ApplicationAssignmentDeliveryService(
        applications as any,
        deliveryModel as any,
        { enabled: true } as any,
        {
          getByRolesOrIds: async () => [
            { _id: userId, telegramId: 'synthetic', roles: [Role.Admin] },
          ],
        } as any,
        { get: () => 'https://example.test' } as any,
      );
      await parents.insertOne({
        _id: applicationId,
        status: 'new',
        formType: 'general',
        assignedTo: userId,
        coordinatorRevision: 1,
        coordinatorNotice: {
          operation: randomUUID(),
          state: 'pending',
          dueAt: new Date(0),
        },
      });
      const session = { userId: String(userId), telegramId: 'synthetic' };
      // Список загружен до прерванной выдачи. После восстановления проверяем
      // и свежую выборку, и повтор по сохранённому ключу.
      const previous =
        kind === 'assignment_claim' && effect
          ? (await assignment.due([session])).find(
              (item) => item.applicationId === String(applicationId),
            )
          : undefined;
      await parents.updateOne(
        { _id: applicationId },
        {
          $set: {
            deliveryOperation: {
              key: randomUUID(),
              kind,
              owner: deadOwner(),
              startedAt: new Date(),
              uncertain: true,
              command: {
                notificationId: String(notificationId),
                userId: String(userId),
                claimId,
                clientMessageId,
              },
            },
          },
        },
      );
      if (
        kind.startsWith('notification') &&
        (effect || kind === 'notification_dispatch')
      )
        await notifications.insertOne({
          _id: notificationId,
          status: 'inactive',
          roles: [],
          recipients: [userId],
          received: effect ? [userId] : [],
          dispatchClosed: true,
        });
      if (kind === 'message_queue' && effect)
        await messages.insertOne({
          applicationId,
          clientMessageId,
          status: 'pending',
          direction: 'outbound',
          text: 'SYNTHETIC',
        });
      if (kind === 'assignment_claim' && effect)
        await assignments.insertOne({
          _id: claimId,
          applicationId: String(applicationId),
          userId: String(userId),
          telegramId: 'synthetic',
          parts: [{ duty: 'coordinator', revision: 1 }],
          expiresAt: new Date(Date.now() + 60000),
        });
      const before = await parents.findOne({ _id: applicationId });
      await messaging.sweep();
      await assignment.expire(new Date());
      expect(
        (await parents.findOne({ _id: applicationId })).deliveryOperation,
      ).toEqual(before.deliveryOperation);
      expect(await resume(parents, argsFor(before))).toBe(true);
      await messaging.sweep();
      await assignment.expire(new Date());
      expect(
        (await parents.findOne({ _id: applicationId })).deliveryOperation,
      ).toBeUndefined();
      if (kind.startsWith('notification')) {
        const notification = await notifications.findOne({
          _id: notificationId,
        });
        if (kind === 'notification_custom' && !effect)
          expect(notification).toBeNull();
        else
          expect(notification).toMatchObject({
            status: 'inactive',
            dispatchClosed: true,
            received: effect ? [userId] : [],
          });
      }
      if (kind === 'message_queue')
        expect(await messages.countDocuments({ clientMessageId })).toBe(
          effect ? 1 : 0,
        );
      if (kind === 'assignment_claim') {
        const delivery = await assignments.findOne({ _id: claimId });
        if (effect) {
          expect(delivery.result.outcome).toBe('unknown');
          expect(previous).toBeDefined();
          expect(
            (await assignment.due([session])).some(
              (item) => item.applicationId === String(applicationId),
            ),
          ).toBe(false);
          expect(
            await assignment.claim(
              String(applicationId),
              previous.key,
              session,
            ),
          ).toBeNull();
          expect(
            await assignments.countDocuments({
              applicationId: String(applicationId),
            }),
          ).toBe(1);
        } else expect(delivery).toBeNull();
      }
    },
  );

  it.each([false, true])(
    'REV-007 deactivates linked notification with legacy link=%s only after all grants',
    async (legacy) => {
      const { service } = notificationService();
      const applicationId = new Types.ObjectId();
      await connection.db
        .collection('applications')
        .insertOne({ _id: applicationId });
      const rows = connection.db.collection('notifications');
      const _id = new Types.ObjectId();
      const recipients = [new Types.ObjectId(), new Types.ObjectId()];
      await rows.insertOne({
        _id,
        status: 'active',
        recipients,
        received: [],
        roles: [],
        message: legacy
          ? `https://example.test/?applicationId=${applicationId}`
          : 'Synthetic',
        ...(legacy
          ? {}
          : {
              applicationEvent: {
                version: 1,
                kind: 'creation',
                applicationId,
                eventId: String(applicationId),
              },
            }),
      });
      expect(
        await service.addReceived(String(_id), String(recipients[1])),
      ).toBe(true);
      expect((await rows.findOne({ _id })).status).toBe('active');
      expect(
        await service.addReceived(String(_id), String(recipients[0])),
      ).toBe(true);
      expect((await rows.findOne({ _id })).status).toBe('inactive');
      expect(
        await service.addReceived(String(_id), String(recipients[0])),
      ).toBe(false);
    },
  );

  it.each(['trash', 'purge'])(
    'REV-007 preserves the grant when %s races status maintenance',
    async (action) => {
      const { service, model } = notificationService();
      const parents = connection.db.collection('applications');
      const applicationId = new Types.ObjectId();
      await parents.insertOne({ _id: applicationId });
      const rows = connection.db.collection('notifications');
      const _id = new Types.ObjectId();
      const recipient = new Types.ObjectId();
      await rows.insertOne({
        _id,
        status: 'active',
        recipients: [recipient],
        received: [],
        roles: [],
        applicationEvent: {
          version: 1,
          kind: 'creation',
          applicationId,
          eventId: String(applicationId),
        },
      });
      const write = model.updateOne.bind(model);
      const observed: unknown[] = [];
      const race = jest.spyOn(model, 'updateOne').mockImplementationOnce(((
        filter,
        patch,
      ) => ({
        exec: async () => {
          const owner = await parents.findOne({ _id: applicationId });
          observed.push(owner ? owner.deliveryOperation : 'missing');
          await rows.updateOne({ _id }, { $set: { dispatchClosed: true } });
          if (action === 'purge') await rows.deleteOne({ _id });
          return write(filter, patch).exec();
        },
      })) as any);
      try {
        expect(await service.addReceived(String(_id), String(recipient))).toBe(
          true,
        );
      } finally {
        race.mockRestore();
      }
      expect(observed).toStrictEqual([undefined]);
      const result = await rows.findOne({ _id });
      if (action === 'purge') expect(result).toBeNull();
      else
        expect(result).toMatchObject({
          status: 'inactive',
          dispatchClosed: true,
          received: [recipient],
        });
    },
  );
});
