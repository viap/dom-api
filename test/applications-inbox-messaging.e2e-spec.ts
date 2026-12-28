import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import request from 'supertest';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { runDeliveryOperation } from '@/applications/application-delivery-operation';
import {
  inboxApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import { NotificationStatuses } from '@/notifications/enums/notification-statuses.enum';
import { NotificationTypes } from '@/notifications/enums/notification-types.enum';
import { ApplicationMessagingPolicyService } from '@/common/application-messaging/application-messaging-policy.service';
import { Types } from 'mongoose';
import { inboxFixture, InboxFixture, bot } from './applications-inbox.fixture';
import {
  lifecycleCommand,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';
import { ApplicationsService } from '@/applications/applications.service';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { ApplicationNotificationRoutesService } from '@/applications/notification-routing/application-notification-routes.service';
import { applyPendingApplicationReply } from '@/applications/application-message-recovery';
import {
  inspectApplicationDeliveries,
  closeApplicationDeliveries,
  hasPendingApplicationReplies,
  initializeApplicationNotification,
  removeApplicationNotificationCopies,
} from '@/applications/application-delivery-lifecycle';

// A4 uses the real A1 HTTP app, guards, identities, indexes and two connections.
// Every database is a unique synthetic *_test database allocated by A1.
describe('A4 application inbox messaging', () => {
  const savedTrashFlag = process.env.APPLICATION_TRASH_ENABLED;
  let f: InboxFixture;
  let service: ApplicationMessagesService;
  let notifications: NotificationsService;
  let routes: ApplicationNotificationRoutesService;
  let serial = 70000;
  const telegram = { telegramUserId: '990000001', privateChatId: '990000001' };
  const messageRows = () => f.peer.collection('application_messages');
  const parents = () => f.peer.collection<any>('applications');
  const auth = (role = 'admin') => ({
    Authorization: `Bearer ${f.actors[role].token}`,
  });
  beforeAll(async () => {
    f = await inboxFixture();
    process.env.APPLICATION_TRASH_ENABLED = 'true';
    service = f.module.get(ApplicationMessagesService);
    notifications = f.module.get(NotificationsService);
    routes = f.module.get(ApplicationNotificationRoutesService);
    await service.onApplicationShutdown();
    await f.module.get(ApplicationsService).onApplicationShutdown();
    await f.connection.models.Notification.createIndexes();
    await f.peer.collection('users').updateOne(
      { _id: new Types.ObjectId(f.actors.admin.id) },
      {
        $set: { telegramId: '990000002' },
      },
    );
  }, 30000);
  afterEach(async () => {
    try {
      await service?.onApplicationShutdown();
    } finally {
      jest.restoreAllMocks();
      service?.setClock(() => new Date());
    }
  });
  afterAll(async () => {
    try {
      try {
        await f?.app.close();
      } finally {
        try {
          await f?.connection.close(true);
        } finally {
          try {
            await f?.peer.dropDatabase();
          } finally {
            await f?.peer.close(true);
          }
        }
      }
    } finally {
      if (savedTrashFlag === undefined)
        delete process.env.APPLICATION_TRASH_ENABLED;
      else process.env.APPLICATION_TRASH_ENABLED = savedTrashFlag;
    }
  });

  async function seed(hidden = false) {
    const _id = new Types.ObjectId();
    const identity = await f.peer
      .collection('telegramidentities')
      .findOne({ telegramUserId: telegram.telegramUserId });
    expect(identity).toBeTruthy();
    await parents().insertOne({
      _id,
      formType: 'general',
      domainId: f.domainId,
      schemaVersion: 3,
      status: 'archived',
      applicant: {
        name: 'Synthetic applicant',
        preferredContact: {
          type: 'telegram_identity',
          identityId: identity._id,
        },
      },
      payload: { message: 'Synthetic initial message' },
      createdAt: new Date(),
      updatedAt: new Date(),
      creationProtocolVersion: 1,
      initialNotification: { state: 'unavailable' },
      visibilityRevision: hidden ? 1 : 0,
      replyRevision: 0,
      registrationCancelledAt: new Date('2026-01-01'),
      ...(hidden
        ? {
            trash: {
              at: new Date(),
              actorId: f.actors.admin.id,
              operationId: randomUUID(),
            },
          }
        : {}),
    });
    const outbound = {
      _id: new Types.ObjectId(),
      applicationId: _id,
      telegramIdentityId: identity._id,
      direction: 'outbound',
      status: 'sent',
      telegramMessageId: ++serial,
      text: 'SYNTHETIC_OUTBOUND',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await messageRows().insertOne(outbound);
    return { id: _id, outbound, identity };
  }
  const reply = (
    row: Awaited<ReturnType<typeof seed>>,
    native: boolean,
    messageId = ++serial,
  ) => ({
    apiClient: bot,
    ...telegram,
    telegramMessageId: messageId,
    text: 'SYNTHETIC_REPLY',
    ...(native
      ? { replyToTelegramMessageId: row.outbound.telegramMessageId }
      : { applicationId: String(row.id) }),
  });
  async function postReply(body: ReturnType<typeof reply>, status = 200) {
    return f
      .http()
      .post('/application-messages/reply')
      .send(body)
      .expect(status);
  }

  async function worker(
    id: Types.ObjectId,
    messageId: Types.ObjectId,
    boundary = '',
  ) {
    // Нужны полные метаданные типов для декораторов Nest/Mongoose.
    const child = spawn(
      process.execPath,
      [
        '-r',
        'ts-node/register',
        '-r',
        'tsconfig-paths/register',
        resolve(__dirname, 'applications-inbox-message-worker.ts'),
      ],
      {
        cwd: resolve(__dirname, '..'),
        env: {
          ...process.env,
          MONGO_TEST_URL: f.testUrl,
          INBOX_APPLICATION_ID: String(id),
          INBOX_MESSAGE_ID: String(messageId),
          INBOX_REPLY_CRASH_BOUNDARY: boundary,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let diagnostics = '';
    child.stderr.on('data', (chunk) => {
      diagnostics += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 40000);
    try {
      const code = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (code !== (boundary ? 71 : 0))
        throw new Error(`Worker exit ${code}: ${diagnostics}`);
    } finally {
      clearTimeout(timer);
    }
  }

  for (const boundary of [
    'parent_applied',
    'message_applied',
    'before_release',
  ]) {
    it(`MSG-07 actual process crash and startup at ${boundary}`, async () => {
      const row = await seed(true);
      await postReply(reply(row, true));
      const inbound = await messageRows().findOne({
        applicationId: row.id,
        direction: 'inbound',
      });
      await worker(row.id, inbound._id, boundary);
      expect(
        (await parents().findOne({ _id: row.id })).replyOperation,
      ).toBeTruthy();
      await worker(row.id, inbound._id);
      const saved = await parents().findOne({ _id: row.id });
      expect(saved.replyOperation).toBeUndefined();
      expect(saved.replyRevision).toBe(1);
      expect(saved.visibilityRevision).toBe(2);
      expect(saved.visibilityHistory).toHaveLength(1);
      expect(
        (await messageRows().findOne({ _id: inbound._id })).replyEffect,
      ).toBe('applied');
      expect(
        await f.peer
          .collection('notifications')
          .countDocuments({ 'applicationEvent.eventId': String(inbound._id) }),
      ).toBe(1);
    }, 85000);
  }

  for (const native of [true, false]) {
    it(`MSG-06/09 real lost HTTP acknowledgement and failed reads; native=${native}`, async () => {
      const row = await seed(true);
      const body = reply(row, native);
      let writes = 0;
      let failReads = true;
      const upstream = new URL(await f.app.getUrl());
      const proxy = createServer((incoming, response) => {
        if (incoming.url === '/application-messages/threads' && failReads) {
          incoming.resume();
          response.destroy();
          return;
        }
        const write = incoming.url === '/application-messages/reply';
        if (write) writes++;
        const call = httpRequest(
          {
            hostname: '127.0.0.1',
            port: upstream.port,
            path: incoming.url,
            method: incoming.method,
            headers: incoming.headers,
          },
          (result) => {
            if (write) {
              // The DB has committed. Keep the client waiting beyond its real
              // ten-second deadline, without delaying any MongoDB driver clock.
              result.resume();
            } else {
              response.writeHead(result.statusCode, result.headers);
              result.pipe(response);
            }
          },
        );
        call.on('error', () => response.destroy());
        incoming.pipe(call);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          proxy.once('error', reject);
          proxy.listen(0, '127.0.0.1', resolve);
        });
        const began = Date.now();
        await expect(
          request(proxy)
            .post('/application-messages/reply')
            .send(body)
            .timeout({ deadline: 10200 }),
        ).rejects.toThrow();
        expect(Date.now() - began).toBeGreaterThanOrEqual(10000);
        for (const applicationId of [undefined, String(row.id)])
          await expect(
            request(proxy)
              .post('/application-messages/threads')
              .send({
                apiClient: bot,
                ...telegram,
                ...(applicationId ? { applicationId } : {}),
              }),
          ).rejects.toThrow();
        await service.sweep();
        failReads = false;
        const read = await request(proxy)
          .post('/application-messages/threads')
          .send({ apiClient: bot, ...telegram, applicationId: String(row.id) })
          .expect(200);
        expect(
          read.body.threads[0].messages.filter(
            (message: any) => message.direction === 'inbound',
          ),
        ).toHaveLength(1);
        const before = await parents().findOne({ _id: row.id });
        await parents().updateOne(
          { _id: row.id },
          {
            $set: { trash: { at: new Date() } },
            $inc: { visibilityRevision: 1 },
          },
        );
        await request(proxy)
          .post('/application-messages/threads')
          .send({ apiClient: bot, ...telegram, applicationId: String(row.id) })
          .expect(200);
        const after = await parents().findOne({ _id: row.id });
        expect(after.replyRevision).toBe(before.replyRevision);
        expect(after.trash).toBeTruthy();
        expect(writes).toBe(1);
      } finally {
        proxy.closeAllConnections();
        if (proxy.listening)
          await new Promise<void>((resolve, reject) =>
            proxy.close((error) => (error ? reject(error) : resolve())),
          );
      }
    }, 20000);

    it(`MSG-06 stores before a real >10s reservation; native=${native}`, async () => {
      const row = await seed(true);
      await parents().updateOne(
        { _id: row.id },
        { $set: { reservation: { key: 'synthetic-long-owner' } } },
      );
      const body = reply(row, native);
      const began = Date.now();
      const response = await postReply(body);
      expect(response.body).toEqual({
        accepted: true,
        stored: true,
        applicationId: String(row.id),
      });
      expect(Date.now() - began).toBeLessThan(10000);
      expect(await hasPendingApplicationReplies(f.peer.db, row.id)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10200));
      await service.sweep();
      expect((await parents().findOne({ _id: row.id })).trash).toBeTruthy();
      await parents().updateOne(
        { _id: row.id },
        { $unset: { reservation: '' } },
      );
      await Promise.all([
        service.sweep(),
        applyPendingApplicationReply(f.peer.db, row.id),
      ]);
      await service.sweep();
      const saved = await parents().findOne({ _id: row.id });
      expect(saved.trash).toBeUndefined();
      expect(saved.status).toBe('archived');
      expect(saved.registrationCancelledAt).toEqual(new Date('2026-01-01'));
      expect(saved.replyRevision).toBe(1);
      expect(saved.visibilityRevision).toBe(2);
      expect(saved.visibilityHistory).toHaveLength(1);
      expect(saved.visibilityHistory[0].by).toBe('telegram');
      await postReply(body);
      await service.sweep();
      expect(
        await messageRows().countDocuments({
          applicationId: row.id,
          direction: 'inbound',
        }),
      ).toBe(1);
      expect(
        await f.peer
          .collection('notifications')
          .countDocuments({ 'applicationEvent.applicationId': row.id }),
      ).toBe(1);
    }, 20000);

    it(`MSG-07 duplicate compares address and text; native=${native}`, async () => {
      const row = await seed(true);
      const body = reply(row, native);
      await Promise.all([postReply(body), postReply(body)]);
      await postReply({ ...body, text: 'SYNTHETIC_CHANGED' }, 409);
      const other = await seed();
      await postReply({ ...reply(other, native, body.telegramMessageId) }, 409);
      await service.sweep();
      await parents().updateOne(
        { _id: row.id },
        {
          $set: { trash: { at: new Date() } },
          $inc: { visibilityRevision: 1 },
        },
      );
      await postReply(body);
      await service.sweep();
      const saved = await parents().findOne({ _id: row.id });
      expect(saved.trash).toBeTruthy();
      expect(saved.replyRevision).toBe(1);
    });

    it(`MSG-07 rejects forged Telegram identity/chat/BOT client; native=${native}`, async () => {
      const row = await seed(true);
      const body = reply(row, native);
      for (const patch of [
        { privateChatId: '-42' },
        { telegramUserId: '1234' },
        { telegramUserId: '1234', privateChatId: '1234' },
      ]) {
        expect((await postReply({ ...body, ...patch })).body).toEqual({
          accepted: false,
        });
      }
      await f
        .http()
        .post('/application-messages/reply')
        .send({ ...body, apiClient: { ...bot, password: 'wrong' } })
        .expect(401);
      expect(
        await messageRows().countDocuments({
          applicationId: row.id,
          direction: 'inbound',
        }),
      ).toBe(0);
    });
  }

  it('MSG-07 resumes after parent write, message phase write and release failure on a second connection', async () => {
    const row = await seed(true);
    await postReply(reply(row, true));
    const messages = f.connection.db.collection('application_messages');
    const original = messages.updateOne.bind(messages);
    const fault = jest
      .spyOn(messages, 'updateOne')
      .mockImplementationOnce(async () => {
        throw new Error('synthetic_phase_failure');
      });
    // The db collection accessor returns fresh handles; pin only this owned boundary.
    const collection = f.connection.db.collection.bind(f.connection.db);
    const accessor = jest
      .spyOn(f.connection.db, 'collection')
      .mockImplementation((name: string) =>
        name === 'application_messages' ? messages : collection(name),
      );
    await expect(
      applyPendingApplicationReply(f.connection.db, row.id),
    ).rejects.toThrow('synthetic_phase_failure');
    fault.mockRestore();
    accessor.mockRestore();
    expect(
      (await parents().findOne({ _id: row.id })).replyOperation.phase,
    ).toBe('applied');
    await applyPendingApplicationReply(f.peer.db, row.id);
    const inbound = await messageRows().findOne({
      applicationId: row.id,
      direction: 'inbound',
    });
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          replyOperation: {
            key: String(inbound._id),
            messageId: inbound._id,
            phase: 'applied',
            visibilityRevision: 2,
          },
        },
      },
    );
    await service.onApplicationBootstrap();
    await service.onApplicationShutdown();
    expect(
      (await parents().findOne({ _id: row.id })).replyOperation,
    ).toBeUndefined();
    expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(1);
    void original;
  });

  it('MSG-07 pending-before-admission blocks; already admitted lifecycle finishes before reply', async () => {
    const row = await seed();
    await postReply(reply(row, false));
    expect(await hasPendingApplicationReplies(f.peer.db, row.id)).toBe(true);
    await parents().updateOne(
      { _id: row.id },
      { $set: { lifecycleOperation: { key: 'synthetic', phase: 'admitted' } } },
    );
    await service.sweep();
    expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(0);
    await parents().updateOne(
      { _id: row.id },
      {
        $set: { trash: { at: new Date() } },
        $unset: { lifecycleOperation: '' },
      },
    );
    await service.sweep();
    expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(1);
  });

  it('MSG-05 sweep expires both categories without claim; Admin reconciliation and late report', async () => {
    const row = await seed();
    const now = new Date();
    const messageId = new Types.ObjectId();
    await messageRows().insertOne({
      ...row.outbound,
      _id: messageId,
      status: 'sending',
      telegramMessageId: undefined,
      claimedAt: now,
    });
    const claimId = randomUUID();
    await f.peer.collection<any>('applicationassignmentdeliveries').insertOne({
      _id: claimId,
      applicationId: String(row.id),
      userId: f.actors.admin.id,
      telegramId: '990000002',
      parts: [{ duty: 'coordinator', revision: 1 }],
      grantedAt: now,
      expiresAt: new Date(now.getTime() + 60000),
    });
    service.setClock(() => new Date(now.getTime() + 119000));
    await service.sweepExpired();
    expect((await messageRows().findOne({ _id: messageId })).status).toBe(
      'sending',
    );
    service.setClock(() => new Date(now.getTime() + 121000));
    await Promise.all([service.sweepExpired(), service.sweepExpired()]);
    await f.module
      .get(ApplicationAssignmentDeliveryService)
      .expire(new Date(now.getTime() + 121000));
    const inspection = await inspectApplicationDeliveries(f.peer.db, row.id);
    expect(inspection.reconciliations).toHaveLength(2);
    for (const entry of inspection.reconciliations) {
      expect(entry.state).toBe('unknown');
      const command = {
        operationId: randomUUID(),
        kind: entry.kind,
        deliveryId: entry.deliveryId,
        expectedDeliveryVersion: entry.version,
        basis: 'sender_stopped_no_retry',
      };
      await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth('editor'))
        .send(command)
        .expect(403);
      await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth())
        .send({ ...command, expectedDeliveryVersion: 'stale' })
        .expect(409);
      const response = await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth())
        .send(command)
        .expect(200);
      expect(response.body.state).toBe('completed');
      await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth())
        .send(command)
        .expect(200);
    }
    expect(
      (await inspectApplicationDeliveries(f.peer.db, row.id)).reconciliations,
    ).toEqual([]);
    const reconciled = await messageRows().findOne({ _id: messageId });
    expect(reconciled.status).toBe('unknown');
    expect(reconciled.telegramMessageId == null).toBe(true);
    expect(reconciled.reconciliation).toBeTruthy();
    const report = {
      apiClient: bot,
      messageId: String(messageId),
      status: 'sent',
      telegramMessageId: ++serial,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await f
        .http()
        .post('/application-messages/report')
        .send(report)
        .expect(200);
      const delivered = await messageRows().findOne({ _id: messageId });
      expect(delivered.status).toBe('sent');
      expect(delivered.telegramMessageId).toBe(report.telegramMessageId);
      expect(delivered.reconciliation).toEqual(reconciled.reconciliation);
    }
    service.setClock(() => new Date());
  });

  it('MSG-01 ordinary history and outbound hide trash; Admin history and participant remain readable', async () => {
    const row = await seed(true);
    await f
      .http()
      .get(`/applications/${row.id}/messages`)
      .set(auth())
      .expect(404);
    await f
      .http()
      .get(`/applications/trash/${row.id}/messages`)
      .set(auth('editor'))
      .expect(403);
    const history = await f
      .http()
      .get(`/applications/trash/${row.id}/messages`)
      .set(auth())
      .expect(200);
    expect(history.headers['cache-control']).toBe('private, no-store');
    expect(history.body.enabled).toBe(false);
    await f
      .http()
      .post(`/applications/${row.id}/messages`)
      .set(auth())
      .send({ clientMessageId: randomUUID(), text: 'SYNTHETIC' })
      .expect(404);
    const threads = await f
      .http()
      .post('/application-messages/threads')
      .send({ apiClient: bot, ...telegram, applicationId: String(row.id) })
      .expect(200);
    expect(threads.body.threads[0].applicationId).toBe(String(row.id));
    expect((await parents().findOne({ _id: row.id })).trash).toBeTruthy();
  });

  it('MSG-03 creation deduplicates lost acknowledgement and freezes audience', async () => {
    const row = await seed();
    await parents().updateOne(
      { _id: row.id },
      { $set: { initialNotification: { state: 'pending' } } },
    );
    const create = notifications.createApplicationEvent.bind(notifications);
    const spy = jest
      .spyOn(notifications, 'createApplicationEvent')
      .mockImplementationOnce(async (...args) => {
        await create(...args);
        throw new Error('synthetic_lost_ack');
      });
    await expect(
      initializeApplicationNotification(
        f.connection.db,
        row.id,
        notifications,
        routes,
        null,
        'https://example.test',
      ),
    ).rejects.toThrow('synthetic_lost_ack');
    spy.mockRestore();
    const audience = (await parents().findOne({ _id: row.id }))
      .initialNotification.audience;
    const changed = jest.spyOn(routes, 'resolveAudience').mockResolvedValue({
      mode: 'unavailable',
      reason: 'no_linked_admin_fallback',
    });
    await service.sweep();
    changed.mockRestore();
    const saved = await parents().findOne({ _id: row.id });
    expect(saved.initialNotification.state).toBe('created');
    expect(saved.initialNotification.audience).toEqual(audience);
    expect(
      await f.peer
        .collection('notifications')
        .countDocuments({ 'applicationEvent.applicationId': row.id }),
    ).toBe(1);
  });

  it('MSG-03 unavailable and false are terminal; two replies create separate events', async () => {
    const row = await seed();
    await parents().updateOne(
      { _id: row.id },
      { $set: { initialNotification: { state: 'pending' } } },
    );
    const refuse = jest
      .spyOn(notifications, 'createApplicationEvent')
      .mockResolvedValueOnce(false);
    await initializeApplicationNotification(
      f.connection.db,
      row.id,
      notifications,
      routes,
      null,
      'https://example.test',
    );
    refuse.mockRestore();
    expect(
      (await parents().findOne({ _id: row.id })).initialNotification.state,
    ).toBe('failed');
    for (let i = 0; i < 2; i++) await postReply(reply(row, false));
    await service.sweep();
    await service.sweep();
    expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(2);
    expect(
      await f.peer
        .collection('notifications')
        .countDocuments({ 'applicationEvent.applicationId': row.id }),
    ).toBe(2);
  });

  it('MSG-04 closing dispatch invalidates a previously loaded list, retains an earlier authorization', async () => {
    const row = await seed();
    await parents().updateOne(
      { _id: row.id },
      { $set: { initialNotification: { state: 'pending' } } },
    );
    await initializeApplicationNotification(
      f.connection.db,
      row.id,
      notifications,
      routes,
      null,
      'https://example.test',
    );
    const notification = await f.peer
      .collection('notifications')
      .findOne({ 'applicationEvent.applicationId': row.id });
    expect(
      await notifications.addReceived(
        String(notification._id),
        f.actors.admin.id,
      ),
    ).toBe(true);
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          lifecycleOperation: {
            key: 'synthetic-close',
            action: 'trash',
            phase: 'admitted',
          },
        },
      },
    );
    await closeApplicationDeliveries(f.peer.db, row.id, 'synthetic-close');
    expect(
      await notifications.addReceived(
        String(notification._id),
        f.actors.admin.id,
      ),
    ).toBe(false);
    const closed = await f.peer
      .collection('notifications')
      .findOne({ _id: notification._id });
    expect(closed.dispatchClosed).toBe(true);
    expect(closed.received.map(String)).toContain(f.actors.admin.id);
  });

  it('purge helper refuses correspondence and ambiguous legacy links', async () => {
    const row = await seed();
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          lifecycleOperation: {
            key: 'synthetic-purge',
            action: 'purge',
            phase: 'issues_closed',
          },
        },
      },
    );
    await expect(
      removeApplicationNotificationCopies(f.peer.db, row.id, 'synthetic-purge'),
    ).rejects.toMatchObject({
      response: { code: 'application_removal_forbidden' },
    });
    expect(await inspectApplicationDeliveries(f.peer.db, row.id)).toMatchObject(
      {
        history: true,
        ambiguous: false,
        unresolvedNotices: false,
        pendingReplies: false,
        reconciliations: [],
      },
    );
    await messageRows().deleteMany({ applicationId: row.id });
    expect(await inspectApplicationDeliveries(f.peer.db, row.id)).toMatchObject(
      {
        history: false,
        ambiguous: false,
        unresolvedNotices: false,
        pendingReplies: false,
        reconciliations: [],
      },
    );
    await expect(
      removeApplicationNotificationCopies(f.peer.db, row.id, 'synthetic-purge'),
    ).resolves.toBeUndefined();
    await f.peer.collection('notifications').insertOne({
      message: 'Synthetic legacy',
      messageEntities: [
        {
          url: `https://example.test/ru/admin/applications?applicationId=${row.id}`,
        },
      ],
    });
    expect(await inspectApplicationDeliveries(f.peer.db, row.id)).toMatchObject(
      {
        history: false,
        ambiguous: true,
        unresolvedNotices: false,
        pendingReplies: false,
        reconciliations: [],
      },
    );
    await expect(
      removeApplicationNotificationCopies(f.peer.db, row.id, 'synthetic-purge'),
    ).rejects.toMatchObject({
      response: { code: 'application_removal_forbidden' },
    });
  });

  it('MSG-07 old received rows have no new effect; selected duplicate survives a newer outbound', async () => {
    const row = await seed(true);
    const body = reply(row, false);
    await messageRows().insertOne({
      applicationId: row.id,
      telegramIdentityId: row.identity._id,
      direction: 'inbound',
      status: 'received',
      text: body.text,
      telegramMessageId: body.telegramMessageId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await messageRows().insertOne({
      ...row.outbound,
      _id: new Types.ObjectId(),
      telegramMessageId: ++serial,
      createdAt: new Date(),
    });
    await postReply(body);
    await service.sweep();
    expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(0);
    expect((await parents().findOne({ _id: row.id })).trash).toBeTruthy();
  });

  it('MSG-07 verifies an insert with lost acknowledgement; a proven pre-insert error does not acknowledge', async () => {
    const row = await seed(true);
    const model = f.connection.models.ApplicationMessage;
    const create = model.create.bind(model);
    const lost = jest
      .spyOn(model, 'create')
      .mockImplementationOnce(async (value: any) => {
        await create(value);
        throw new Error('synthetic_insert_ack_lost');
      });
    await postReply(reply(row, true));
    lost.mockRestore();
    const fail = jest
      .spyOn(model, 'create')
      .mockRejectedValueOnce(new Error('synthetic_before_insert'));
    await postReply(reply(row, true), 500);
    fail.mockRestore();
    expect(
      await messageRows().countDocuments({
        applicationId: row.id,
        direction: 'inbound',
      }),
    ).toBe(1);
    await service.sweep();
  });

  it('MSG-03 freezes the pre-insert audience, then cancels a reply event before another trash generation', async () => {
    const row = await seed(true);
    await postReply(reply(row, true));
    await applyPendingApplicationReply(f.peer.db, row.id);
    const create = jest
      .spyOn(notifications, 'createApplicationEvent')
      .mockRejectedValueOnce(new Error('synthetic_before_notification'));
    await expect(service.sweep()).resolves.toBeUndefined();
    create.mockRestore();
    const inbound = await messageRows().findOne({
      applicationId: row.id,
      direction: 'inbound',
    });
    const originalAudience = inbound.notification.audience;
    const changed = jest.spyOn(routes, 'resolveAudience').mockResolvedValue({
      mode: 'configured',
      roles: ['admin', 'editor'] as any,
      recipientIds: [f.actors.editor.id],
      routeRevision: 99,
    });
    await service.sweep();
    changed.mockRestore();
    const posted = await f.peer
      .collection('notifications')
      .findOne({ 'applicationEvent.eventId': String(inbound._id) });
    expect(posted.recipients.map(String)).toEqual(originalAudience.recipients);
    expect(posted.message).not.toContain('SYNTHETIC_REPLY');

    await postReply(reply(row, false));
    await applyPendingApplicationReply(f.peer.db, row.id);
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          lifecycleOperation: {
            key: 'synthetic-retrash',
            action: 'trash',
            phase: 'admitted',
          },
        },
      },
    );
    await closeApplicationDeliveries(f.peer.db, row.id, 'synthetic-retrash');
    await parents().updateOne(
      { _id: row.id },
      {
        $set: { trash: { at: new Date() } },
        $inc: { visibilityRevision: 1 },
        $unset: { lifecycleOperation: '' },
      },
    );
    await service.sweep();
    const cancelled = await messageRows().findOne({
      applicationId: row.id,
      'notification.state': 'cancelled',
    });
    expect(cancelled).toBeTruthy();
    expect(
      await f.peer
        .collection('notifications')
        .countDocuments({ 'applicationEvent.eventId': String(cancelled._id) }),
    ).toBe(0);
  });

  it('MSG-03 unavailable audience remains terminal when routing later becomes available', async () => {
    const row = await seed(true);
    await postReply(reply(row, false));
    const unavailable = jest
      .spyOn(routes, 'resolveAudience')
      .mockResolvedValue({
        mode: 'unavailable',
        reason: 'no_linked_admin_fallback',
      });
    const create = jest.spyOn(notifications, 'createApplicationEvent');
    try {
      await service.sweep();
      expect(unavailable).toHaveBeenCalled();
      unavailable.mockRestore();
      await service.sweep();
      expect(create).not.toHaveBeenCalled();
    } finally {
      unavailable.mockRestore();
      create.mockRestore();
    }
    const inbound = await messageRows().findOne({
      applicationId: row.id,
      direction: 'inbound',
    });
    expect(inbound.notification.state).toBe('unavailable');
    expect((await parents().findOne({ _id: row.id })).trash).toBeUndefined();
    expect(
      await f.peer
        .collection('notifications')
        .countDocuments({ 'applicationEvent.applicationId': row.id }),
    ).toBe(0);
  });

  it('MSG-01 stops queued messages and assignment retries and does not revive them on restore', async () => {
    const row = await seed();
    const assignment = f.module.get(ApplicationAssignmentDeliveryService);
    await assignment.onApplicationShutdown();
    const session = { userId: f.actors.admin.id, telegramId: '990000002' };
    const messageId = new Types.ObjectId();
    await messageRows().insertOne({
      ...row.outbound,
      _id: messageId,
      telegramMessageId: undefined,
      status: 'pending',
    });
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          status: 'in_review',
          assignedTo: new Types.ObjectId(session.userId),
          coordinatorRevision: 1,
          coordinatorNotice: {
            operation: randomUUID(),
            state: 'retryable',
            dueAt: new Date(),
          },
        },
      },
    );
    expect(
      (await assignment.due([session])).some(
        (item) => item.applicationId === String(row.id),
      ),
    ).toBe(true);
    expect((await messageRows().findOne({ _id: messageId })).status).toBe(
      'pending',
    );
    for (const action of ['trash', 'restore'] as const) {
      await sendLifecycle(
        f,
        String(row.id),
        action,
        await lifecycleCommand(f, String(row.id), action, 'keep_cancelled'),
      ).expect(200);
      const parent = await parents().findOne({ _id: row.id });
      if (action === 'trash') expect(parent.trash).toBeDefined();
      else expect(parent.trash).toBeUndefined();
      expect(await messageRows().findOne({ _id: messageId })).toMatchObject({
        status: 'failed',
        deliveryErrorCode: 'application_trashed',
      });
      expect(parent.coordinatorNotice).toMatchObject({
        state: 'failed',
        errorCode: 'application_trashed',
      });
      expect(
        (await assignment.due([session])).filter(
          (item) => item.applicationId === String(row.id),
        ),
      ).toEqual([]);
    }
  });

  it.each(['sent', 'failed', 'retryable', 'markup'] as const)(
    'REV-001 preserves deferred %s report through trash, restore and expiry without reissue',
    async (outcome) => {
      const row = await seed();
      const assignment = f.module.get(ApplicationAssignmentDeliveryService);
      await assignment.onApplicationShutdown();
      const session = { userId: f.actors.admin.id, telegramId: '990000002' };
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            status: 'in_review',
            assignedTo: new Types.ObjectId(session.userId),
            coordinatorRevision: 1,
            coordinatorNotice: {
              operation: randomUUID(),
              state: 'pending',
              dueAt: new Date(Date.now() - 1000),
            },
          },
        },
      );
      const candidate = (await assignment.due([session])).find(
        (item) => item.applicationId === String(row.id),
      );
      expect(candidate).toBeTruthy();
      const claim = await assignment.claim(
        String(row.id),
        candidate.key,
        session,
      );
      expect(claim).toBeTruthy();
      const key = randomUUID();
      await parents().updateOne(
        { _id: row.id },
        { $set: { writeAttempt: { key } } },
      );
      const result =
        outcome === 'sent' ? { outcome, messageId: ++serial } : { outcome };
      expect(await assignment.report(claim.claimId, result)).toBe(false);
      const deliveries = f.peer.collection<any>(
        'applicationassignmentdeliveries',
      );
      const reported = await deliveries.findOne({ _id: claim.claimId });
      expect(reported.result).toEqual(result);
      expect(reported.reportAppliedAt).toBeUndefined();
      expect(
        (await parents().findOne({ _id: row.id })).coordinatorNotice.state,
      ).toBe('claimed');
      await parents().updateOne(
        { _id: row.id, 'writeAttempt.key': key },
        { $unset: { writeAttempt: '' } },
      );
      for (const action of ['trash', 'restore'] as const) {
        const preview = (
          await f
            .http()
            .get(`/applications/${row.id}/removal-preview`)
            .set(auth())
            .expect(200)
        ).body;
        const selected = preview.actions.find(
          (item) =>
            item.action === action &&
            (action !== 'restore' || item.registration === 'keep_cancelled'),
        );
        expect(selected.allowed).toBe(true);
        await f
          .http()
          .post(`/applications/${row.id}/${action}`)
          .set(auth())
          .send({
            operationId: randomUUID(),
            expectedVersion: preview.version,
            confirmedEffects: selected.effects,
            ...(action === 'restore' ? { registration: 'keep_cancelled' } : {}),
          })
          .expect(200);
        const notice = (await parents().findOne({ _id: row.id }))
          .coordinatorNotice;
        expect(notice.state).toBe(outcome === 'sent' ? 'sent' : 'failed');
        expect(notice.claimId).toBe(claim.claimId);
        if (outcome === 'sent') expect(notice.errorCode).toBeUndefined();
      }
      await assignment.expire(new Date(Date.now() + 61000));
      expect(
        (await parents().findOne({ _id: row.id })).coordinatorNotice.state,
      ).toBe(outcome === 'sent' ? 'sent' : 'failed');
      expect(
        (await deliveries.findOne({ _id: claim.claimId })).reportAppliedAt,
      ).toBeInstanceOf(Date);
      expect(
        (await assignment.due([session])).filter(
          (item) => item.applicationId === String(row.id),
        ),
      ).toEqual([]);
      expect(
        await assignment.claim(String(row.id), candidate.key, session),
      ).toBeNull();
      expect(
        await deliveries.countDocuments({ applicationId: String(row.id) }),
      ).toBe(1);
    },
  );

  it.each(['coordinator', 'psychologist', 'followup'] as const)(
    'REV-001 closes only a matching current %s grant and respects reconciliation',
    async (duty) => {
      const row = await seed();
      const path =
        duty === 'coordinator'
          ? 'coordinatorNotice'
          : duty === 'psychologist'
          ? 'handoff.notice'
          : 'handoff.followup';
      const claimId = randomUUID();
      const key = randomUUID();
      const notice = {
        operation: randomUUID(),
        state: 'claimed',
        claimId,
        dueAt: new Date(),
      };
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            coordinatorRevision: 1,
            'handoff.revision': 1,
            [path]: notice,
            lifecycleOperation: { key, phase: 'admitted', action: 'trash' },
          },
        },
      );
      const deliveries = f.peer.collection<any>(
        'applicationassignmentdeliveries',
      );
      await deliveries.insertOne({
        _id: claimId,
        applicationId: String(row.id),
        grantedAt: new Date(),
        parts: [{ duty, revision: 1 }],
        result: { outcome: 'sent', messageId: ++serial },
      });
      for (const wrong of [
        { applicationId: String(new Types.ObjectId()) },
        {
          parts: [
            {
              duty: duty === 'coordinator' ? 'followup' : 'coordinator',
              revision: 1,
            },
          ],
        },
        { parts: [{ duty, revision: 0 }] },
        { grantedAt: null },
      ]) {
        await deliveries.updateOne({ _id: claimId }, { $set: wrong });
        expect(
          (await inspectApplicationDeliveries(f.peer.db, row.id))
            .unresolvedNotices,
        ).toBe(true);
        await expect(
          closeApplicationDeliveries(f.peer.db, row.id, key),
        ).rejects.toMatchObject({
          response: { code: 'application_delivery_unresolved' },
        });
        await deliveries.updateOne(
          { _id: claimId },
          {
            $set: {
              applicationId: String(row.id),
              parts: [{ duty, revision: 1 }],
              grantedAt: new Date(),
            },
          },
        );
      }
      // An old sent grant must not supply the outcome of the current claim.
      await parents().updateOne(
        { _id: row.id },
        { $set: { [`${path}.claimId`]: randomUUID() } },
      );
      await expect(
        closeApplicationDeliveries(f.peer.db, row.id, key),
      ).rejects.toMatchObject({
        response: { code: 'application_delivery_unresolved' },
      });
      await parents().updateOne({ _id: row.id }, { $set: { [path]: notice } });
      await closeApplicationDeliveries(f.peer.db, row.id, key);
      const readNotice = async () => {
        const parent = await parents().findOne({ _id: row.id });
        return duty === 'coordinator'
          ? parent.coordinatorNotice
          : parent.handoff[duty === 'psychologist' ? 'notice' : 'followup'];
      };
      expect((await readNotice()).state).toBe('sent');
      // Manual reconciliation remains authoritative even with a late sent report.
      await parents().updateOne({ _id: row.id }, { $set: { [path]: notice } });
      await deliveries.updateOne(
        { _id: claimId },
        {
          $set: {
            reconciliation: {
              basis: 'sender_stopped_no_retry',
              at: new Date(),
            },
          },
        },
      );
      await closeApplicationDeliveries(f.peer.db, row.id, key);
      expect(await readNotice()).toMatchObject({
        state: 'failed',
        errorCode: 'application_trashed',
      });
    },
  );

  it('assignment claim is exclusive and a reconciled late retry cannot modify a newer notice', async () => {
    const row = await seed();
    const assignment = f.module.get(ApplicationAssignmentDeliveryService);
    const session = { userId: f.actors.admin.id, telegramId: '990000002' };
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          assignedTo: new Types.ObjectId(session.userId),
          coordinatorRevision: 1,
          coordinatorNotice: {
            operation: randomUUID(),
            state: 'pending',
            dueAt: new Date(Date.now() - 20000),
          },
        },
      },
    );
    const candidate = (await assignment.due([session])).find(
      (item) => item.applicationId === String(row.id),
    );
    expect(candidate).toBeTruthy();
    const claims = await Promise.all([
      assignment.claim(String(row.id), candidate.key, session),
      assignment.claim(String(row.id), candidate.key, session),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claim = claims.find(Boolean);
    await assignment.expire(new Date(Date.now() + 61000));
    const entry = (await inspectApplicationDeliveries(f.peer.db, row.id))
      .reconciliations[0];
    await f
      .http()
      .post(`/applications/${row.id}/delivery-reconciliation`)
      .set(auth())
      .send({
        operationId: randomUUID(),
        kind: 'assignment',
        deliveryId: claim.claimId,
        expectedDeliveryVersion: entry.version,
        basis: 'sender_stopped_no_retry',
      })
      .expect(200);
    const next = {
      operation: randomUUID(),
      state: 'pending',
      dueAt: new Date(Date.now() + 20000),
    };
    await parents().updateOne(
      { _id: row.id },
      { $set: { coordinatorNotice: next }, $inc: { coordinatorRevision: 1 } },
    );
    await assignment.report(claim.claimId, {
      outcome: 'retryable',
      retryAfter: 1,
    });
    expect(
      (await parents().findOne({ _id: row.id })).coordinatorNotice,
    ).toEqual(next);
    for (const state of ['claimed', 'unknown']) {
      const reconciledNotice = { ...next, state, claimId: claim.claimId };
      await parents().updateOne(
        { _id: row.id },
        { $set: { coordinatorNotice: reconciledNotice } },
      );
      // Every other applyReport write condition matches; reconciliation alone
      // must prevent this same-claim notice from becoming retryable.
      expect(
        await parents().countDocuments({
          _id: row.id,
          ...inboxApplication(),
          ...unownedApplication(),
          coordinatorNotice: reconciledNotice,
        }),
      ).toBe(1);
      const delivery = await f.peer
        .collection<any>('applicationassignmentdeliveries')
        .findOne({ _id: claim.claimId });
      expect(delivery).toMatchObject({
        applicationId: String(row.id),
        parts: expect.arrayContaining([
          expect.objectContaining({ duty: 'coordinator' }),
        ]),
        result: { outcome: 'retryable', retryAfter: 1 },
        reconciliation: { basis: 'sender_stopped_no_retry' },
        grantedAt: expect.any(Date),
      });
      await expect(
        assignment.report(claim.claimId, {
          outcome: 'retryable',
          retryAfter: 1,
        }),
      ).resolves.toBe(true);
      expect(
        (await parents().findOne({ _id: row.id })).coordinatorNotice,
      ).toEqual(reconciledNotice);
    }
  });

  it('MSG-04 generic notification backlinks also require a visible, unowned application', async () => {
    const row = await seed(true);
    const data = {
      type: NotificationTypes.MESSAGE,
      message: `https://example.test/ru/admin/applications?applicationId=${row.id}`,
      recipients: [f.actors.admin.id],
      roles: [],
    };
    await expect(notifications.create(data)).rejects.toMatchObject({
      status: 404,
      response: { code: 'application_not_found' },
    });
    const key = randomUUID();
    await parents().updateOne(
      { _id: row.id },
      {
        $unset: { trash: '' },
        $set: { deliveryOperation: { key, uncertain: true } },
      },
    );
    await expect(notifications.create(data)).rejects.toMatchObject({
      status: 409,
      response: { code: 'application_busy', retryable: true },
    });
    expect(
      await f.peer
        .collection('notifications')
        .countDocuments({ message: data.message }),
    ).toBe(0);
    await parents().updateOne(
      { _id: row.id, 'deliveryOperation.key': key },
      { $unset: { deliveryOperation: '' } },
    );
    const created = await notifications.create(data);
    expect(created).toBeTruthy();
    expect(
      (await inspectApplicationDeliveries(f.peer.db, row.id)).ambiguous,
    ).toBe(true);
    await parents().updateOne(
      { _id: row.id },
      { $set: { trash: { at: new Date() } } },
    );
    expect(
      await notifications.addReceived(
        String((created as any)._id),
        f.actors.admin.id,
      ),
    ).toBe(false);
  });

  it('REV-020 неизвестная выдача блокирует прежнее поколение, но не новое и не другую обязанность', async () => {
    const row = await seed();
    const assignment = f.module.get(ApplicationAssignmentDeliveryService);
    const session = { userId: f.actors.admin.id, telegramId: '990000002' };
    const notice = {
      operation: randomUUID(),
      state: 'pending',
      dueAt: new Date(Date.now() - 1000),
    };
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          status: 'in_review',
          assignedTo: new Types.ObjectId(session.userId),
          coordinatorRevision: 1,
          coordinatorNotice: notice,
        },
      },
    );
    const candidate = (await assignment.due([session])).find(
      (item) => item.applicationId === String(row.id),
    );
    const first = await assignment.claim(
      String(row.id),
      candidate.key,
      session,
    );
    expect(first).toBeTruthy();
    await assignment.expire(new Date(Date.now() + 61000));
    // Восстановление частично записанной выдачи не должно разрешать её повтор.
    await parents().updateOne(
      { _id: row.id },
      { $set: { coordinatorNotice: notice } },
    );
    expect(
      (await assignment.due([session])).filter(
        (item) => item.applicationId === String(row.id),
      ),
    ).toEqual([]);
    expect(
      await assignment.claim(String(row.id), candidate.key, session),
    ).toBeNull();
    const inspection = await inspectApplicationDeliveries(f.peer.db, row.id);
    expect(inspection.reconciliations).toHaveLength(1);
    const preview = (
      await f
        .http()
        .get(`/applications/${row.id}/removal-preview`)
        .set(auth())
        .expect(200)
    ).body;
    expect(
      preview.actions.find((action) => action.action === 'trash'),
    ).toMatchObject({
      allowed: false,
      reasons: expect.arrayContaining(['delivery_unresolved']),
    });
    const entry = inspection.reconciliations[0];
    const command = {
      operationId: randomUUID(),
      kind: 'assignment',
      deliveryId: first.claimId,
      expectedDeliveryVersion: entry.version,
      basis: 'sender_stopped_no_retry',
    };
    process.env.APPLICATION_TRASH_ENABLED = 'false';
    try {
      await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth())
        .send(command)
        .expect(403);
      await f
        .http()
        .post(`/applications/${row.id}/delivery-reconciliation`)
        .set(auth('editor'))
        .send(command)
        .expect(403);
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            coordinatorRevision: 2,
            coordinatorNotice: { ...notice, operation: 'общая-выдача' },
            handoff: {
              state: 'needs_psychologist',
              revision: 1,
              followup: { ...notice, operation: 'общая-выдача' },
            },
          },
        },
      );
      const next = (await assignment.due([session])).filter(
        (item) => item.applicationId === String(row.id),
      );
      expect(next).toHaveLength(1);
      const [second] = await Promise.all([
        assignment.claim(String(row.id), next[0].key, session),
        assignment.report(first.claimId, {
          outcome: 'sent',
          messageId: ++serial,
        }),
      ]);
      expect(second).toMatchObject({ duties: ['coordinator', 'followup'] });
      const current = await parents().findOne({ _id: row.id });
      expect(current.coordinatorNotice.claimId).toBe(second.claimId);
      expect(current.handoff.followup.claimId).toBe(second.claimId);
      expect(current.coordinatorNotice.state).toBe('claimed');
      await assignment.report(first.claimId, { outcome: 'retryable' });
      expect(
        (await parents().findOne({ _id: row.id })).coordinatorNotice.claimId,
      ).toBe(second.claimId);
    } finally {
      process.env.APPLICATION_TRASH_ENABLED = 'true';
    }
  });

  it.each(['title', 'message', 'entity'] as const)(
    'REV-014 fences %s links and retains references after editing and closure',
    async (source) => {
      const row = await seed(true);
      const encoded = [...String(row.id).toUpperCase()]
        .map((character) => `%${character.charCodeAt(0).toString(16)}`)
        .join('');
      const url = `https://example.test/ru/admin/applications?source=notification&application%49d=${encoded}`;
      const content =
        source === 'entity'
          ? {
              message: 'Application',
              messageEntities: [
                { type: 'text_link' as const, offset: 0, length: 11, url },
              ],
            }
          : { [source]: `See (${url}). «${url}».` };
      const data = {
        type: NotificationTypes.MESSAGE,
        recipients: [f.actors.admin.id],
        roles: [],
        ...content,
      };
      await expect(notifications.create(data)).rejects.toMatchObject({
        response: { code: 'application_not_found' },
      });
      const editable = (await notifications.create({
        type: NotificationTypes.MESSAGE,
        message: 'Unlinked',
      })) as any;
      await expect(
        notifications.update(String(editable._id), content),
      ).rejects.toMatchObject({
        response: { code: 'application_not_found' },
      });
      expect((await notifications.getById(String(editable._id))).message).toBe(
        'Unlinked',
      );
      const legacy = await f.peer.collection('notifications').insertOne({
        ...data,
        recipients: [new Types.ObjectId(f.actors.admin.id)],
        received: [],
        status: 'active',
      });
      await expect(
        notifications.addReceived(String(legacy.insertedId), f.actors.admin.id),
      ).resolves.toBe(false);
      expect(
        (
          await f.peer
            .collection('notifications')
            .findOne({ _id: legacy.insertedId })
        ).received,
      ).toEqual([]);
      await f.peer
        .collection('notifications')
        .deleteOne({ _id: legacy.insertedId });
      await parents().updateOne({ _id: row.id }, { $unset: { trash: '' } });
      const linked = (await notifications.create(data)) as any;
      await notifications.update(String(editable._id), content);
      for (const notification of [linked, editable]) {
        const stored = await f.peer.collection('notifications').findOne({
          _id: notification._id,
        });
        expect(stored.applicationReferences).toEqual([row.id]);
      }
      // Removing the displayed URL cannot revoke an already loaded payload.
      await notifications.update(String(linked._id), {
        title: 'Updated',
        message: 'Updated',
        messageEntities: [],
      });
      expect(
        (await f.peer.collection('notifications').findOne({ _id: linked._id }))
          .applicationReferences,
      ).toEqual([row.id]);
      expect(
        await inspectApplicationDeliveries(f.peer.db, row.id),
      ).toMatchObject({
        serviceIssues: 2,
      });
      const command = await lifecycleCommand(f, String(row.id), 'trash');
      await sendLifecycle(f, String(row.id), 'trash', command).expect(200);
      for (const notification of [linked, editable]) {
        expect(
          await f.peer
            .collection('notifications')
            .findOne({ _id: notification._id }),
        ).toMatchObject({
          applicationReferences: [row.id],
          dispatchClosed: true,
          status: 'inactive',
        });
        await expect(
          notifications.addReceived(
            String(notification._id),
            f.actors.admin.id,
          ),
        ).resolves.toBe(false);
      }
    },
  );

  it.each(['title', 'message', 'entity'] as const)(
    'REV-014 legacy %s links block purge without being adopted or closed',
    async (source) => {
      const row = await seed();
      await messageRows().deleteMany({ applicationId: row.id });
      const encoded = [...String(row.id)]
        .map((character) => `%${character.charCodeAt(0).toString(16)}`)
        .join('');
      const url = `https://example.test/?applicationId=${encoded}`;
      const collection = f.peer.collection('notifications');
      // The broad prefilter must not turn arbitrary ID mentions into blockers.
      await collection.insertOne({
        title: String(row.id),
        message: `https://example.test/?applicationId=${row.id}0.`,
      });
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            lifecycleOperation: {
              key: 'legacy-link-purge',
              action: 'purge',
              phase: 'issues_closed',
            },
          },
        },
      );
      expect(
        await inspectApplicationDeliveries(f.peer.db, row.id),
      ).toMatchObject({
        history: false,
        ambiguous: false,
        creationCopies: 0,
        serviceIssues: 0,
      });
      await expect(
        removeApplicationNotificationCopies(
          f.peer.db,
          row.id,
          'legacy-link-purge',
        ),
      ).resolves.toBeUndefined();
      const legacy = {
        _id: new Types.ObjectId(),
        status: 'active',
        ...(source === 'entity'
          ? {
              messageEntities: [
                { type: 'text_link', offset: 0, length: 1, url },
              ],
            }
          : { [source]: `See «${url}».` }),
      };
      await collection.insertOne(legacy);
      expect(
        await inspectApplicationDeliveries(f.peer.db, row.id),
      ).toMatchObject({
        history: false,
        ambiguous: true,
        creationCopies: 0,
        serviceIssues: 0,
      });
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            'lifecycleOperation.action': 'trash',
            'lifecycleOperation.phase': 'admitted',
          },
        },
      );
      await closeApplicationDeliveries(f.peer.db, row.id, 'legacy-link-purge');
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            'lifecycleOperation.action': 'purge',
            'lifecycleOperation.phase': 'issues_closed',
          },
        },
      );
      await expect(
        removeApplicationNotificationCopies(
          f.peer.db,
          row.id,
          'legacy-link-purge',
        ),
      ).rejects.toMatchObject({
        response: { code: 'application_removal_forbidden' },
      });
      expect(await collection.findOne({ _id: legacy._id })).toEqual(legacy);
    },
  );

  it.each(['https://example.test/', 'example.test/'])(
    'REV-016/017 hydrated url entity %s alone fences a hidden parent',
    async (prefix) => {
      const row = await seed(true);
      const url = `${prefix}?applicationId=${row.id}`;
      const copy = await f.connection.models.Notification.create({
        type: NotificationTypes.MESSAGE,
        message: `🔗${url}suffix`,
        messageEntities: [{ type: 'url', offset: 2, length: url.length }],
        recipients: [new Types.ObjectId(f.actors.admin.id)],
        roles: [],
      });
      expect(
        await notifications.addReceived(String(copy._id), f.actors.admin.id),
      ).toBe(false);
      expect(
        (await f.peer.collection('notifications').findOne({ _id: copy._id }))
          .received,
      ).toEqual([]);
      expect(
        (await inspectApplicationDeliveries(f.peer.db, row.id)).ambiguous,
      ).toBe(true);
      // Prove the same entity can grant once its parent is visible.
      await parents().updateOne({ _id: row.id }, { $unset: { trash: '' } });
      expect(
        await notifications.addReceived(String(copy._id), f.actors.admin.id),
      ).toBe(true);
    },
  );

  it.each(['creation', 'reply'] as const)(
    'REV-015 real %s formatter display links do not bind another application',
    async (kind) => {
      const row = await seed();
      const other = await seed(true);
      const display = `https://example.test/ru/admin/applications?applicationId=${other.id}`;
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            'applicant.name': display,
            formType: 'program_enrollment',
            initialNotification: {
              state: kind === 'creation' ? 'pending' : 'unavailable',
            },
          },
        },
      );
      if (kind === 'creation') {
        await initializeApplicationNotification(
          f.connection.db,
          row.id,
          notifications,
          routes,
          display,
          'https://example.test',
        );
      } else {
        await postReply(reply(row, false));
        await service.sweep();
      }
      const collection = f.peer.collection('notifications');
      const copy = await collection.findOne({
        'applicationEvent.applicationId': row.id,
        'applicationEvent.kind': kind,
      });
      expect(copy).toBeTruthy();
      expect(copy.message).toContain(`Имя: ${display}`);
      if (kind === 'creation')
        expect(copy.message).toContain(`Программа: ${display}`);
      expect((await parents().findOne({ _id: row.id })).applicant.name).toBe(
        display,
      );
      expect(
        (await inspectApplicationDeliveries(f.peer.db, row.id)).ambiguous,
      ).toBe(false);
      expect(
        (await inspectApplicationDeliveries(f.peer.db, other.id)).ambiguous,
      ).toBe(false);
      expect(
        await notifications.addReceived(String(copy._id), f.actors.admin.id),
      ).toBe(true);

      // A real title or entity link still makes this copy ambiguous. An
      // arbitrary event marker also cannot hide a custom message's links.
      for (const change of [
        { title: display },
        {
          messageEntities: [
            ...copy.messageEntities,
            {
              type: 'text_link',
              offset: 0,
              length: 1,
              url: display,
            },
          ],
        },
        { message: `${copy.message}\nCustom: ${display}` },
        { applicationEvent: null },
        { applicationEvent: { ...copy.applicationEvent, eventId: 'forged' } },
      ]) {
        await collection.updateOne(
          { _id: copy._id },
          {
            $set: {
              title: copy.title,
              message: copy.message,
              applicationEvent: copy.applicationEvent,
              messageEntities: copy.messageEntities,
              received: [],
              ...change,
            },
          },
        );
        expect(
          await notifications.addReceived(String(copy._id), f.actors.admin.id),
        ).toBe(false);
        expect(
          (await inspectApplicationDeliveries(f.peer.db, row.id)).ambiguous,
        ).toBe(true);
        expect(
          (await inspectApplicationDeliveries(f.peer.db, other.id)).ambiguous,
        ).toBe(true);
        await messageRows().deleteMany({ applicationId: other.id });
        await parents().updateOne(
          { _id: other.id },
          {
            $set: {
              lifecycleOperation: {
                key: 'display-link-other',
                action: 'purge',
                phase: 'issues_closed',
              },
            },
          },
        );
        await expect(
          removeApplicationNotificationCopies(
            f.peer.db,
            other.id,
            'display-link-other',
          ),
        ).rejects.toMatchObject({
          response: { code: 'application_removal_forbidden' },
        });
        expect(await collection.findOne({ _id: copy._id })).toBeTruthy();
        await parents().updateOne(
          { _id: other.id },
          { $unset: { lifecycleOperation: '' } },
        );
      }
      await collection.updateOne(
        { _id: copy._id },
        {
          $set: {
            title: copy.title,
            message: copy.message,
            messageEntities: copy.messageEntities,
            applicationEvent: copy.applicationEvent,
          },
        },
      );
      // Purging the unrelated parent never removes this notification.
      await messageRows().deleteMany({ applicationId: other.id });
      await parents().updateOne(
        { _id: other.id },
        {
          $set: {
            lifecycleOperation: {
              key: 'display-link-other',
              action: 'purge',
              phase: 'issues_closed',
            },
          },
        },
      );
      await removeApplicationNotificationCopies(
        f.peer.db,
        other.id,
        'display-link-other',
      );
      expect(await collection.findOne({ _id: copy._id })).toBeTruthy();

      if (kind === 'creation')
        await messageRows().deleteMany({ applicationId: row.id });
      await parents().updateOne(
        { _id: row.id },
        {
          $set: {
            lifecycleOperation: {
              key: 'display-link-own',
              action: 'purge',
              phase: 'admitted',
            },
          },
        },
      );
      if (kind === 'reply') {
        // Reply history remains a purge blocker, even without a foreign link.
        await expect(
          closeApplicationDeliveries(f.peer.db, row.id, 'display-link-own'),
        ).rejects.toMatchObject({
          response: { code: 'application_removal_forbidden' },
        });
        expect(await collection.findOne({ _id: copy._id })).toBeTruthy();
      } else {
        await closeApplicationDeliveries(f.peer.db, row.id, 'display-link-own');
        await parents().updateOne(
          { _id: row.id },
          { $set: { 'lifecycleOperation.phase': 'issues_closed' } },
        );
        await removeApplicationNotificationCopies(
          f.peer.db,
          row.id,
          'display-link-own',
        );
        expect(await collection.findOne({ _id: copy._id })).toBeNull();
      }
    },
  );

  it('REV-014 a trusted creation copy with another application in its title blocks purge', async () => {
    const row = await seed();
    const other = new Types.ObjectId();
    await messageRows().deleteMany({ applicationId: row.id });
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          'initialNotification.audience': { recipients: [], roles: [] },
          lifecycleOperation: {
            key: 'mixed-copy-purge',
            action: 'purge',
            phase: 'issues_closed',
          },
        },
      },
    );
    const copy = await f.peer.collection('notifications').insertOne({
      applicationEvent: {
        version: 1,
        kind: 'creation',
        eventId: String(row.id),
        applicationId: row.id,
      },
      recipients: [],
      roles: [],
      dispatchClosed: true,
    });
    expect(await inspectApplicationDeliveries(f.peer.db, row.id)).toMatchObject(
      {
        history: false,
        ambiguous: false,
        creationCopies: 1,
      },
    );
    await f.peer.collection('notifications').updateOne(
      { _id: copy.insertedId },
      {
        $set: { title: `See (https://example.test/?applicationId=${other}).` },
      },
    );
    expect(await inspectApplicationDeliveries(f.peer.db, row.id)).toMatchObject(
      {
        history: false,
        ambiguous: true,
        creationCopies: 1,
      },
    );
    await expect(
      removeApplicationNotificationCopies(
        f.peer.db,
        row.id,
        'mixed-copy-purge',
      ),
    ).rejects.toMatchObject({
      response: { code: 'application_removal_forbidden' },
    });
    expect(
      await f.peer
        .collection('notifications')
        .findOne({ _id: copy.insertedId }),
    ).toBeTruthy();
  });

  it('REV-022 закрытая рассылка остаётся inactive после возврата и редактирования; чужая не закрывается', async () => {
    const row = await seed();
    const data = {
      type: NotificationTypes.MESSAGE,
      message: `https://example.test/ru/admin/applications?applicationId=${row.id}`,
      recipients: [f.actors.admin.id],
      roles: [],
    };
    const linked = (await notifications.create(data)) as any;
    const unrelated = (await notifications.create({
      ...data,
      message: `Просто текст ${row.id}`,
    })) as any;
    const legacy = await f.peer
      .collection('notifications')
      .insertOne({ ...data, status: 'active' });
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          lifecycleOperation: {
            key: 'закрытие',
            phase: 'admitted',
            action: 'trash',
          },
        },
      },
    );
    await closeApplicationDeliveries(f.peer.db, row.id, 'закрытие');
    await parents().updateOne(
      { _id: row.id },
      {
        $unset: { lifecycleOperation: '' },
        $set: { trash: { at: new Date() } },
      },
    );
    const preview = (
      await f
        .http()
        .get(`/applications/${row.id}/removal-preview`)
        .set(auth())
        .expect(200)
    ).body;
    await f
      .http()
      .post(`/applications/${row.id}/restore`)
      .set(auth())
      .send({
        operationId: randomUUID(),
        expectedVersion: preview.version,
        confirmedEffects: preview.actions.find(
          (action) =>
            action.action === 'restore' &&
            action.registration === 'keep_cancelled',
        ).effects,
        registration: 'keep_cancelled',
      })
      .expect(200);
    await expect(
      notifications.update(String(linked._id), {
        status: NotificationStatuses.ACTIVE,
        message: 'Не применять при отказе',
      }),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        code: 'application_dispatch_closed',
        retryable: false,
      },
    });
    expect((await notifications.getById(String(linked._id))).message).toBe(
      data.message,
    );
    await notifications.update(String(linked._id), {
      message: 'Изменённый текст',
    });
    const visible = await notifications.getById(String(linked._id));
    expect(visible.status).toBe('inactive');
    expect(visible.toJSON()).not.toHaveProperty('dispatchClosed');
    expect(
      await notifications.addReceived(String(linked._id), f.actors.admin.id),
    ).toBe(false);
    expect((await notifications.getById(String(unrelated._id))).status).toBe(
      'active',
    );
    expect(
      (
        await f.peer
          .collection('notifications')
          .findOne({ _id: legacy.insertedId })
      ).dispatchClosed,
    ).toBeUndefined();
  });

  it('REV-022 после допуска purge новая доказанная ссылка отклоняется, простой текст не удерживает fence', async () => {
    const row = await seed();
    await messageRows().deleteMany({ applicationId: row.id });
    await parents().updateOne(
      { _id: row.id },
      {
        $set: {
          lifecycleOperation: {
            key: 'удаление',
            action: 'purge',
            phase: 'admitted',
          },
        },
      },
    );
    const data = {
      type: NotificationTypes.MESSAGE,
      message: `https://example.test/?applicationId=${row.id}`,
    };
    await expect(notifications.create(data)).rejects.toMatchObject({
      response: { statusCode: 409, code: 'application_busy', retryable: true },
    });
    const unrelated = (await notifications.create({
      ...data,
      message: `Произвольный текст ${row.id}`,
    })) as any;
    expect(
      (await inspectApplicationDeliveries(f.peer.db, row.id)).ambiguous,
    ).toBe(false);
    await closeApplicationDeliveries(f.peer.db, row.id, 'удаление');
    await parents().updateOne(
      { _id: row.id },
      { $set: { 'lifecycleOperation.phase': 'issues_closed' } },
    );
    await removeApplicationNotificationCopies(f.peer.db, row.id, 'удаление');
    expect(await notifications.getById(String(unrelated._id))).toBeTruthy();
    await parents().deleteOne({
      _id: row.id,
      'lifecycleOperation.key': 'удаление',
    });
    await expect(notifications.create(data)).rejects.toMatchObject({
      response: { statusCode: 404, code: 'application_not_found' },
    });
  });

  it('REV-019 app.close дренирует выдачу до закрытия Mongo', async () => {
    const isolated = await inboxFixture();
    let release: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    try {
      const assignment = isolated.module.get(
        ApplicationAssignmentDeliveryService,
      );
      const id = new Types.ObjectId();
      await isolated.peer.collection('applications').insertOne({ _id: id });
      let entered: () => void;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const operation = runDeliveryOperation(
        isolated.connection.db,
        id,
        'assignment_claim',
        {},
        async () => {
          entered();
          await barrier;
        },
      );
      (assignment as any).expirySweep = operation.then(() => undefined);
      await inside;
      closing = isolated.app.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(isolated.connection.readyState).toBe(1);
      release();
      await closing;
      expect(
        (await isolated.peer.collection('applications').findOne({ _id: id }))
          .deliveryOperation,
      ).toBeUndefined();
    } finally {
      release?.();
      try {
        await (closing ?? isolated.app.close());
      } finally {
        try {
          await isolated.connection.close(true);
        } finally {
          try {
            await isolated.peer.dropDatabase();
          } finally {
            await isolated.peer.close(true);
          }
        }
      }
    }
  }, 30000);

  it('MSG-05 timer expires without Bot polling and startup diagnoses a missing claim time', async () => {
    const row = await seed();
    const now = new Date();
    const messageId = new Types.ObjectId();
    await messageRows().insertOne({
      ...row.outbound,
      _id: messageId,
      status: 'sending',
      telegramMessageId: undefined,
      claimedAt: now,
    });
    service.setClock(() => now);
    await service.onApplicationBootstrap();
    expect((await messageRows().findOne({ _id: messageId })).status).toBe(
      'sending',
    );
    service.setClock(() => new Date(now.getTime() + 121000));
    const deadline = Date.now() + 10000;
    while (
      (await messageRows().findOne({ _id: messageId })).deliveryErrorCode !==
      'delivery_lease_expired'
    ) {
      if (Date.now() >= deadline)
        throw new Error('MSG-05 timer did not expire the delivery lease');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await service.onApplicationShutdown();
    expect(await messageRows().findOne({ _id: messageId })).toMatchObject({
      status: 'unknown',
      deliveryErrorCode: 'delivery_lease_expired',
    });
    const missingId = new Types.ObjectId();
    await messageRows().insertOne({
      ...row.outbound,
      _id: missingId,
      status: 'sending',
      telegramMessageId: undefined,
    });
    await service.onApplicationBootstrap();
    await service.onApplicationShutdown();
    expect(
      (await messageRows().findOne({ _id: missingId })).deliveryErrorCode,
    ).toBe('delivery_claim_time_missing');
    service.setClock(() => new Date());
  }, 20000);

  it('disabled messaging still finishes a stored reply and retains correspondence as a purge blocker', async () => {
    const row = await seed(true);
    await postReply(reply(row, false));
    const policy = f.module.get(ApplicationMessagingPolicyService);
    Object.defineProperty(policy, 'enabled', {
      value: false,
      configurable: true,
    });
    try {
      await service.onApplicationBootstrap();
      await service.onApplicationShutdown();
      await postReply(reply(row, false), 503);
      expect((await parents().findOne({ _id: row.id })).replyRevision).toBe(1);
      expect(
        (await inspectApplicationDeliveries(f.peer.db, row.id)).history,
      ).toBe(true);
    } finally {
      Object.defineProperty(policy, 'enabled', {
        value: true,
        configurable: true,
      });
    }
  });
});
