import {
  DeletionJournal,
  JournalArchive,
  retention,
  sourceIdentity,
  position,
  readPinned,
} from '@/applications/application-deletion-journal';
import { restoreIntegrity } from '@/applications/application-restore-integrity';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationsService } from '@/applications/applications.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { inboxFixture, InboxFixture } from './applications-inbox.fixture';
import {
  applicationRow,
  createInboxApplication,
  lifecycleCommand,
  removalPreview,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';

describe('A2 / DEL-01–04 guarded permanent removal', () => {
  const records = new Map<string, string>();
  const archive: JournalArchive = {
    init: async () => undefined,
    list: async () => Array.from(records.keys()),
    put: async (name, data) => {
      records.set(name, data);
    },
    read: async (name) => records.get(name),
    remove: async (name) => {
      records.delete(name);
    },
  };
  let journal: DeletionJournal;
  let offset = 0;
  const clock = () => Date.now() + offset;
  let f: InboxFixture;
  let service: ApplicationLifecycleService;
  const oid = (id: string) => new Types.ObjectId(id);
  const parent = (id: string) => applicationRow(f, id);
  const copies = (id: string) =>
    f.peer
      .collection('notifications')
      .find({ 'applicationEvent.applicationId': oid(id) })
      .toArray();
  const purge = (id: string, body: object, role = 'admin') =>
    sendLifecycle(f, id, 'purge', body, role);
  const patch = (id: string) =>
    f
      .http()
      .patch('/applications/' + id)
      .auth(f.actors.admin.token, { type: 'bearer' })
      .send({ operationId: randomUUID(), status: 'in_review' });
  const setParent = (id: string, fields: object) =>
    f.peer
      .collection('applications')
      .updateOne({ _id: oid(id) }, { $set: fields });
  const action = async (id: string) =>
    (await removalPreview(f, id)).actions.find((a) => a.action === 'purge');

  beforeAll(async () => {
    f = await inboxFixture();
    service = f.module.get(ApplicationLifecycleService);
    await service.onApplicationShutdown();
    journal = new DeletionJournal(f.peer.db, archive, clock);
    (service as any).journalInstance = journal;
    await journal.initialize(await sourceIdentity(f.peer.db));
    await f.module.get(ApplicationMessagesService).onApplicationShutdown();
    // The reservation races below inject their own competing writer.
    // Do not let the receipt sweep claim a pending intake in the same window.
    await f.module.get(ApplicationsService).onApplicationShutdown();
    await f.connection.models.Notification.createIndexes();
    await f.peer
      .collection('users')
      .updateOne(
        { _id: oid(f.actors.admin.id) },
        { $set: { telegramId: '990000002' } },
      );
  }, 30000);
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    try {
      if (f)
        await f.peer
          .getClient()
          .db('local')
          .collection<{ _id: string }>('application_deletion_journal')
          .deleteOne({ _id: f.peer.db.databaseName });
    } finally {
      await f?.close();
    }
  });

  it.each(['mistake', 'test', 'spam', 'duplicate'])(
    'J1: records only technical fields for %s',
    async (reason) => {
      const id = await createInboxApplication(f);
      const body = { ...(await lifecycleCommand(f, id, 'purge')), reason };
      await purge(id, body, 'editor').expect(403);
      expect(
        (await journal.read()).entries.some((e) => e.applicationId === id),
      ).toBe(false);
      await purge(id, body).expect(200);
      const rows = (await journal.read()).entries.filter(
        (e) => e.applicationId === id,
      );
      expect(rows).toEqual([
        {
          applicationId: id,
          actorId: f.actors.admin.id,
          reason,
          key: expect.stringMatching(/^[0-9a-f]{64}$/),
          phase: 'confirmed',
          startedAt: expect.any(Number),
          readyAt: expect.any(Number),
          deletedAt: expect.any(Number),
          confirmedAt: expect.any(Number),
          expiresAt: expect.any(Number),
        },
      ]);
      expect(rows[0].expiresAt - rows[0].deletedAt).toBe(retention);
      expect(await journal.transition(rows[0], 'confirmed')).toEqual(rows[0]);
    },
  );

  it('J2: unavailable journal blocks only purge before reservation', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    jest.spyOn(archive, 'list').mockRejectedValue(new Error('offline'));
    expect(await action(id)).toMatchObject({
      allowed: false,
      reasons: ['journal_unavailable'],
    });
    const result = await purge(id, body).expect(503);
    expect(result.body).toMatchObject({
      code: 'application_journal_unavailable',
      retryable: false,
    });
    expect((await parent(id)).lifecycleOperation).toBeUndefined();
    expect((await copies(id))[0].dispatchClosed).toBeFalsy();
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(200);
    await sendLifecycle(
      f,
      id,
      'restore',
      await lifecycleCommand(f, id, 'restore'),
    ).expect(200);
    await patch(id).expect(200);
  });

  it.each(['pending', 'ready', 'confirmed'])(
    'J2: lost archive write acknowledgement at %s',
    async (phase) => {
      const id = await createInboxApplication(f);
      const body = await lifecycleCommand(f, id, 'purge');
      const write = archive.put;
      let failed = false;
      jest.spyOn(archive, 'put').mockImplementation(async (name, data) => {
        await write(name, data);
        if (!failed && JSON.parse(data).entries.at(-1).phase === phase) {
          failed = true;
          throw new Error('lost acknowledgement');
        }
      });
      await purge(id, body).expect(202);
      expect(failed).toBe(true);
      expect(await journal.available()).toBe(false);
      if (phase === 'pending') {
        expect((await copies(id))[0].dispatchClosed).toBeFalsy();
        await purge(id, { ...body, reason: 'spam' }).expect(409);
      }
      if (phase === 'confirmed') expect(await parent(id)).toBeNull();
      else expect(await parent(id)).toBeTruthy();
      await Promise.all([service.recover(), service.recover()]);
      await service.recover();
      expect(await parent(id)).toBeNull();
      expect(records.size).toBe(1);
      expect(
        (await journal.read()).entries.filter((e) => e.applicationId === id),
      ).toEqual([
        expect.objectContaining({ phase: 'confirmed', reason: 'mistake' }),
      ]);
    },
  );

  it('J2: restart after physical deletion without confirmation preserves the time interval', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const transition = journal.transition.bind(journal);
    jest
      .spyOn(journal, 'transition')
      .mockImplementation(async (intent, phase) => {
        if (phase === 'confirmed') throw new Error('interrupted after delete');
        return transition(intent, phase);
      });
    await purge(id, body).expect(202);
    expect(await parent(id)).toBeNull();
    expect((await journal.read()).entries.at(-1).phase).toBe('ready');
    journal = new DeletionJournal(f.peer.db, archive, clock);
    (service as any).journalInstance = journal;
    await service.recover();
    const entry = (await journal.read()).entries.at(-1);
    expect(entry).toMatchObject({
      phase: 'confirmed',
      deletedAt: null,
      applicationId: id,
      expiresAt: entry.readyAt + retention,
    });
    await service.recover();
    expect((await journal.read()).entries.at(-1)).toEqual(entry);
  });
  it('J2: detects rollback on each side of every durable phase', async () => {
    const rows = f.peer
      .getClient()
      .db('local')
      .collection<{ _id: string; head: string; snapshot: any }>(
        'application_deletion_journal',
      );
    const key = { _id: f.peer.db.databaseName };
    const intent = {
      applicationId: String(new Types.ObjectId()),
      actorId: f.actors.admin.id,
      reason: 'test' as const,
      key: 'f'.repeat(64),
    };
    for (const phase of ['pending', 'ready', 'confirmed'] as const) {
      const before = await rows.findOne(key);
      await journal.transition(intent, phase);
      const after = await rows.findOne(key);
      await rows.replaceOne(key, before);
      try {
        expect(await journal.available()).toBe(false);
      } finally {
        await rows.replaceOne(key, after);
      }
      records.clear();
      records.set(before.head, JSON.stringify(before.snapshot));
      try {
        expect(await journal.available()).toBe(false);
      } finally {
        records.clear();
        records.set(after.head, JSON.stringify(after.snapshot));
      }
      expect(await journal.available()).toBe(true);
    }
  });
  it('J3: rejects rollback, expires at exactly 90 days and retains no earlier snapshots', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const former = await journal.read();
    await purge(id, body).expect(200);
    const current = await journal.read();
    const entry = current.entries.at(-1);
    const pinned = position(current);
    records.clear();
    records.set(position(former), JSON.stringify(former));
    expect(await journal.available()).toBe(false);
    await expect(readPinned(archive, pinned)).rejects.toThrow();
    records.clear();
    records.set(pinned, JSON.stringify(current));
    try {
      const before = new DeletionJournal(
        f.peer.db,
        archive,
        () => entry.expiresAt - 1,
      );
      await before.maintenance();
      expect((await before.read()).entries).toContainEqual(entry);
      const lastHead = (await before.checkpoint()).head;
      const at = new DeletionJournal(f.peer.db, archive, () => entry.expiresAt);
      expect((await at.read()).entries).toEqual([]);
      expect((await at.checkpoint()).head).toBe(lastHead);
      expect(await at.available()).toBe(true);
      await at.maintenance();
      expect(records.size).toBe(1);
      const snapshot = JSON.parse([...records.values()][0]);
      expect(snapshot.entries).toHaveLength(0);
      expect(snapshot.since).toBeGreaterThan(former.since);
      expect(snapshot.gap).toBeUndefined();
    } finally {
      offset = retention;
    }
  });
  it('J3: expiry during confirmation preserves the exact time and a gap starts only new coverage', async () => {
    let now = clock();
    const offline = new DeletionJournal(f.peer.db, archive, () => now);
    const intent = () => ({
      actorId: f.actors.admin.id,
      applicationId: String(new Types.ObjectId()),
      key: randomUUID().replace(/-/g, '').repeat(2),
      reason: 'test' as const,
    });
    const a = intent(),
      b = intent();
    const start = async (item) => {
      await offline.transition(item, 'pending');
      await offline.transition(item, 'ready');
    };
    await start(a);
    await offline.transition(a, 'confirmed');
    now += 1000;
    await start(b);
    now += retention - 1000;
    expect((await offline.transition(b, 'confirmed')).deletedAt).toBe(now);
    expect((await offline.read()).entries.map((e) => e.applicationId)).toEqual([
      b.applicationId,
    ]);
    await offline.transition(intent(), 'pending');
    now += retention;
    const local = f.peer
      .getClient()
      .db('local')
      .collection<{ _id: string }>('application_deletion_journal');
    const bindingBefore = await sourceIdentity(f.peer.db);
    const restoreLocal = async (pinned: string) => {
      await local.deleteOne({ _id: f.peer.db.databaseName });
      await expect(readPinned(archive, pinned, now)).rejects.toThrow();
      await offline.recoverCopy(
        f.peer.db.databaseName,
        pinned,
        bindingBefore,
        bindingBefore,
      );
      expect(await offline.available()).toBe(false);
      await expect(offline.checkpoint()).rejects.toThrow();
    };
    await restoreLocal(Array.from(records.keys())[0]);
    const write = archive.put;
    let availableDuringGap: boolean;
    jest.spyOn(archive, 'put').mockImplementationOnce(async (name, data) => {
      availableDuringGap = await offline.available();
      await write(name, data);
    });
    await expect(offline.maintenance()).rejects.toThrow();
    expect(availableDuringGap).toBe(false);
    await restoreLocal(Array.from(records.keys())[0]);
    expect(await offline.available()).toBe(false);
    const { head, binding } = await offline.gapPosition();
    const old = await createInboxApplication(f);
    await setParent(old, {
      lifecycleOperation: {
        action: 'purge',
        phase: 'admitted',
        startedAt: new Date(Date.now() - retention - 1000),
        key: 'expired',
        owner: { host: 'unknown' },
      },
    });
    const resolution = 'c'.repeat(64);
    await expect(
      offline.startCoverage('stale', binding, resolution),
    ).rejects.toThrow();
    await expect(offline.startCoverage(head, binding, '')).rejects.toThrow();
    await offline.startCoverage(head, binding, resolution);
    expect(await offline.read()).toMatchObject({
      since: now,
      resolution,
      entries: [],
    });
    await expect(
      offline.startCoverage(head, binding, resolution),
    ).rejects.toThrow();
    offset = now - Date.now();
    await service.recover();
    expect((await parent(old)).lifecycleOperation.phase).toBe('admitted');
  });
  it('J2: availability does not queue behind remote reads in another transition', async () => {
    const first = archive.list;
    let release: () => void;
    let started: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    jest.spyOn(archive, 'list').mockImplementationOnce(async () => {
      started();
      await hold;
      return first();
    });
    const waiting = journal.read();
    await entered;
    try {
      expect(await journal.available()).toBe(true);
    } finally {
      release();
      await waiting;
    }
  });
  it('J2: refuses a dependency after admission before creating a pending entry', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const move = (service as any).phase.bind(service);
    jest
      .spyOn(service as any, 'phase')
      .mockImplementation(async (...args: any[]) => {
        await move(...args);
        if (args[2] === 'admitted')
          await setParent(id, { notes: [{ text: 'added' }] });
      });
    await purge(id, body).expect(409);
    expect((await parent(id)).lifecycleOperation).toBeUndefined();
    expect((await copies(id))[0].dispatchClosed).toBeFalsy();
    expect(
      (await journal.read()).entries.some((e) => e.applicationId === id),
    ).toBe(false);
  });
  it('J2: slow publication returns pending, then the original work settles once', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const write = archive.put;
    let release: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    jest.spyOn(archive, 'put').mockImplementationOnce(async (name, data) => {
      await slow;
      await write(name, data);
    });
    try {
      await purge(id, body).expect(202);
      expect(await journal.available()).toBe(true);
      expect((await parent(id)).lifecycleOperation.phase).toBe('admitted');
      expect((await copies(id))[0].dispatchClosed).toBeFalsy();
    } finally {
      release();
    }
    await service.recover();
    expect(await parent(id)).toBeNull();
    expect(
      (await journal.read()).entries.filter((e) => e.applicationId === id),
    ).toEqual([expect.objectContaining({ phase: 'confirmed' })]);
  }, 15000);
  it('MSG-04: подтверждает остановку всего сообщения A + B и сохраняет независимые выдачи B', async () => {
    const a = await createInboxApplication(f);
    const b = await createInboxApplication(f);
    const recipient = f.actors.admin.id;
    const notifications = f.module.get(NotificationsService);
    const link = (id: string) =>
      'https://example.test/ru/admin/applications?applicationId=' + id;
    const publish = async (ids: string[]) => {
      const response = await f
        .http()
        .post('/notifications')
        .auth(f.actors.admin.token, { type: 'bearer' })
        .send({
          type: 'message',
          message: ids.map(link).join(' '),
          recipients: [recipient],
        })
        .expect(201);
      expect(response.body).not.toHaveProperty('applicationReferences');
      return response.body._id as string;
    };
    const count = (command: Awaited<ReturnType<typeof lifecycleCommand>>) =>
      command.confirmedEffects.find(
        (effect) => effect.code === 'stop_service_issues',
      )?.count ?? 0;
    const old = await lifecycleCommand(f, a, 'trash');
    const shared = await publish([a, b]);
    const independent = await publish([b]);
    const current = await lifecycleCommand(f, a, 'trash');
    expect(current.expectedVersion).not.toBe(old.expectedVersion);
    expect(count(current)).toBe(count(old) + 1);
    await sendLifecycle(f, a, 'trash', old).expect(409);
    const loaded = await notifications.getAllActive();
    expect(loaded.some((item) => String(item._id) === shared)).toBe(true);
    await sendLifecycle(f, a, 'trash', current).expect(200);
    expect(await notifications.addReceived(shared, recipient)).toBe(false);
    expect(await notifications.addReceived(independent, recipient)).toBe(true);
    const replacement = await publish([b]);
    expect(replacement).not.toBe(shared);
    expect(await notifications.addReceived(replacement, recipient)).toBe(true);
    await sendLifecycle(
      f,
      a,
      'restore',
      await lifecycleCommand(f, a, 'restore'),
    ).expect(200);
    expect(await notifications.addReceived(shared, recipient)).toBe(false);
    const history = await f
      .http()
      .get('/notifications')
      .auth(f.actors.editor.token, { type: 'bearer' })
      .expect(200);
    const stopped = history.body.find((item) => item._id === shared);
    expect(stopped).toMatchObject({
      status: 'inactive',
      message: [link(a), link(b)].join(' '),
    });
    expect(stopped).not.toHaveProperty('dispatchClosed');
    expect(stopped).not.toHaveProperty('applicationReferences');
    expect(stopped).not.toHaveProperty('deliveryRestriction');
    const adminHistory = await f
      .http()
      .get('/notifications')
      .auth(f.actors.admin.token, { type: 'bearer' })
      .expect(200);
    const notice = adminHistory.body.find((item) => item._id === shared);
    expect(notice).toMatchObject({
      status: 'inactive',
      deliveryRestriction: {
        code: 'application_dispatch_closed',
        canResume: false,
      },
    });
    for (const key of [
      'dispatchClosed',
      'applicationReferences',
      'applicationEvent',
    ])
      expect(notice).not.toHaveProperty(key);
    expect(
      adminHistory.body.find((item) => item._id === independent),
    ).not.toHaveProperty('deliveryRestriction');
  });

  it('DEL-03: a transient busy reservation is retryable without creating purge history', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const facts = (service as any).facts.bind(service);
    const busy = jest
      .spyOn(service as any, 'facts')
      .mockImplementation(async (row: any) => {
        const result = await facts(row);
        if (row.lifecycleOperation?.phase === 'reserved') {
          result.registration.eventFacts = {
            registrationOperation: { key: 'another-live-writer' },
          };
        }
        return result;
      });
    const refused = await purge(id, body).expect(409);
    expect(refused.body).toMatchObject({
      code: 'application_busy',
      retryable: true,
    });
    busy.mockRestore();
    const saved = await parent(id);
    expect(saved.lifecycleOperation).toBeUndefined();
    expect(saved.lifecycleReceipts ?? []).toHaveLength(0);
    expect(saved.lifecycleGeneration).toBe(1);
    expect((await copies(id))[0].dispatchClosed).toBeFalsy();
    expect((await action(id)).allowed).toBe(true);
    await purge(id, body).expect(200);
    expect(await parent(id)).toBeNull();
    expect(await copies(id)).toHaveLength(0);
  });

  it('DEL-03 / REV-017: HTTP create and service update cannot link a purged parent', async () => {
    const id = await createInboxApplication(f);
    const message = `https://example.test/applications?applicationId=${id}`;
    const notifications = f.module.get(NotificationsService);
    const existing = await notifications.create({
      type: 'message' as any,
      message: 'Synthetic',
    });
    expect(existing).toBeTruthy();
    await purge(id, await lifecycleCommand(f, id, 'purge')).expect(200);
    const rejected = await f
      .http()
      .post('/notifications')
      .auth(f.actors.admin.token, { type: 'bearer' })
      .send({ type: 'message', message })
      .expect(404);
    expect(rejected.body.code).toBe('application_not_found');
    await expect(
      notifications.update(String((existing as any)._id), { message }),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await f.peer.collection('notifications').countDocuments({ message }),
    ).toBe(0);
    expect(
      (
        await f.peer
          .collection('notifications')
          .findOne({ _id: (existing as any)._id })
      ).message,
    ).toBe('Synthetic');
    expect(await parent(id)).toBeNull();
  });

  it('DEL-03: an unavailable first recovery cursor does not prevent the next sweep', async () => {
    let resumed: () => void;
    const nextSweep = new Promise<void>((resolve) => {
      resumed = resolve;
    });
    const recovery = jest
      .spyOn(service, 'recover')
      .mockRejectedValueOnce(new Error('synthetic unavailable cursor'))
      .mockImplementationOnce(async () => resumed());
    try {
      await service.onApplicationBootstrap();
      await nextSweep;
      expect(recovery.mock.calls.length).toBeGreaterThan(1);
    } finally {
      await service.onApplicationShutdown();
    }
  });

  it('deletes only the trusted primary and its owner, never a sibling, person, session or receipt for retry', async () => {
    const id = await createInboxApplication(f);
    const other = await createInboxApplication(f);
    const sibling = await parent(other),
      otherIssues = await copies(other);
    expect((await parent(id)).initialNotification.state).toBe('created');
    expect(await copies(id)).toHaveLength(1);
    expect(otherIssues).toHaveLength(1);
    const check = await removalPreview(f, id);
    expect(check.actions.map((a) => [a.action, a.allowed])).toEqual([
      ['trash', true],
      ['purge', true],
    ]);
    const body = await lifecycleCommand(f, id, 'purge');
    await purge(id, body, 'editor').expect(403);
    await purge(id, { ...body, confirmIrreversible: 'true' }).expect(400);
    await purge(id, { ...body, reason: 'unknown' }).expect(400);
    await purge(id, { ...body, confirmedEffects: [] }).expect(409);
    const r = await purge(id, body).expect(200);
    expect(r.body).toEqual({
      applicationId: id,
      operationId: body.operationId,
      action: 'purge',
      state: 'completed',
    });
    expect(await parent(id)).toBeNull();
    expect(await copies(id)).toHaveLength(0);
    expect(await parent(other)).toEqual(sibling);
    expect(await copies(other)).toEqual(otherIssues);
    await purge(id, body).expect(404);
    expect((await removalPreview(f, id)).state).toBe('absent');
    await patch(id).expect(404);
    expect(
      await f.peer
        .collection('applicationeditoroperations')
        .countDocuments({ applicationId: { $in: [id, oid(id)] } }),
    ).toBe(0);
  });
  it.each([
    { creationProtocolVersion: null },
    { purgePristine: null },
    { status: 'accepted' },
    { initialNotification: { state: 'pending' } },
    { initialNotification: { state: 'cancelled' } },
    { editRevision: 1 },
    { coordinatorRevision: 1 },
    { replyRevision: 1 },
    { visibilityRevision: 2 },
    { notes: [{ text: 'saved' }] },
    { clarifiedContact: { phone: 'synthetic' } },
    { handoff: { state: 'revoked' } },
    { formType: 'event_registration' },
    { registrationCancelledAt: new Date() },
    { activeSave: { key: 'edit' } },
    { writeAttempt: { key: 'attempt' } },
    { reservation: { owner: 'assignment' } },
    { replyOperation: { key: 'reply' } },
    { deliveryOperation: { key: 'delivery' } },
  ])('rejects parent history or a concurrent writer %j', async (fields) => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    await setParent(id, fields);
    expect((await action(id)).allowed).toBe(false);
    await purge(id, body).expect(409);
    expect(await parent(id)).toBeTruthy();
    expect(await copies(id)).toHaveLength(1);
  });
  it.each([
    'applicationeditoroperations',
    'therapyrequests',
    'application_messages',
    'applicationassignmentdeliveries',
    'notifications',
  ])('rechecks %s added between preview and admission', async (collection) => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const original = (service as any).facts.bind(service);
    let raced = false;
    jest.spyOn(service as any, 'facts').mockImplementation(async (row: any) => {
      if (row.lifecycleOperation?.phase === 'reserved' && !raced) {
        raced = true;
        await f.peer
          .collection(collection)
          .insertOne(
            collection === 'notifications'
              ? { applicationReferences: [id] }
              : collection === 'therapyrequests'
              ? { sourceApplicationId: oid(id) }
              : { applicationId: oid(id), status: 'sent' },
          );
      }
      return original(row);
    });
    await purge(id, body).expect(409);
    expect(raced).toBe(true);
    expect((await parent(id)).lifecycleOperation).toBeUndefined();
    expect((await copies(id))[0].dispatchClosed).toBeFalsy();
    expect((await action(id)).allowed).toBe(false);
  });
  it.each(['admitted', 'issues_closed', 'copies_removed', 'absence_verified'])(
    'resumes after durable %s with the same journal and rejects later writers',
    async (phase) => {
      const id = await createInboxApplication(f);
      const body = await lifecycleCommand(f, id, 'purge');
      const original = (service as any).phase.bind(service);
      const spy = jest
        .spyOn(service as any, 'phase')
        .mockImplementation(async (...args: any[]) => {
          await original(...args);
          if (args[2] === phase)
            throw new Error('synthetic lost transition acknowledgement');
        });
      expect((await purge(id, body).expect(202)).body.state).toBe('pending');
      spy.mockRestore();
      expect((await parent(id)).lifecycleOperation.phase).toBe(phase);
      expect(await copies(id)).toHaveLength(
        ['admitted', 'issues_closed'].includes(phase) ? 1 : 0,
      );
      await patch(id).expect(409);
      expect(
        await f.peer
          .collection('applicationeditoroperations')
          .countDocuments({ applicationId: { $in: [id, oid(id)] } }),
      ).toBe(0);
      await service.recover();
      expect(await copies(id)).toHaveLength(0);
      expect(await parent(id)).toBeNull();
      await service.recover();
      expect((await removalPreview(f, id)).state).toBe('absent');
    },
  );
  it.each(['reserved', 'closing', 'removing', 'deleted'])(
    'survives a lost response at %s without a durable copy of the parent',
    async (boundary) => {
      const id = await createInboxApplication(f);
      const body = await lifecycleCommand(f, id, 'purge');
      if (boundary === 'reserved') {
        jest
          .spyOn(service as any, 'finish')
          .mockRejectedValueOnce(
            new Error('Synthetic interruption after reserve'),
          );
      } else if (boundary === 'deleted') {
        const advance = (service as any).advance.bind(service);
        jest
          .spyOn(service as any, 'advance')
          .mockImplementationOnce(async (...args: any[]) => {
            await advance(...args);
            throw new Error('Synthetic loss after parent removal');
          });
      } else {
        const move = (service as any).phase.bind(service);
        jest
          .spyOn(service as any, 'phase')
          .mockImplementation(async (...args: any[]) => {
            if (
              args[2] ===
              (boundary === 'closing' ? 'issues_closed' : 'copies_removed')
            )
              throw new Error(
                'Synthetic interruption after children, before phase CAS',
              );
            await move(...args);
          });
      }
      await purge(id, body).expect(
        ['reserved', 'deleted'].includes(boundary) ? 500 : 202,
      );
      jest.restoreAllMocks();
      if (boundary === 'deleted') {
        expect(await parent(id)).toBeNull();
        await purge(id, body).expect(404);
      } else {
        expect((await parent(id)).lifecycleOperation.action).toBe('purge');
        if (boundary === 'closing')
          expect((await copies(id))[0].dispatchClosed).toBe(true);
        if (boundary === 'removing') expect(await copies(id)).toHaveLength(0);
      }
      await service.recover();
      expect((await removalPreview(f, id)).state).toBe('absent');
      expect(await copies(id)).toHaveLength(0);
    },
  );
  it.each(['issues_closed', 'absence_verified'])(
    'rechecks under the fence and preserves restore integrity after cancellation at %s',
    async (phase) => {
      const before = await restoreIntegrity(f.peer.db);
      const id = await createInboxApplication(f);
      const body = await lifecycleCommand(f, id, 'purge');
      const move = (service as any).phase.bind(service);
      jest
        .spyOn(service as any, 'phase')
        .mockImplementation(async (...args: any[]) => {
          await move(...args);
          if (args[2] === phase)
            await f.peer
              .collection('applicationeditoroperations')
              .insertOne({ applicationId: oid(id), action: 'interrupted' });
        });
      expect((await purge(id, body).expect(202)).body.state).toBe('pending');
      expect((await parent(id)).lifecycleOperation.phase).toBe(phase);
      await service.recover();
      expect(await parent(id)).not.toBeNull();
      expect(
        await f.peer
          .collection('applicationeditoroperations')
          .countDocuments({ applicationId: oid(id) }),
      ).toBe(1);
      // The operator first reconciles the competing writer. Its receipt
      // remains a dependency, but its outcome is no longer unknown.
      await f.peer
        .collection('applicationeditoroperations')
        .updateOne(
          { applicationId: oid(id), action: 'interrupted' },
          { $set: { errorCode: 'application_busy' } },
        );
      const { key } = (await parent(id)).lifecycleOperation;
      const { head } = await journal.checkpoint();
      const binding = await sourceIdentity(f.peer.db);
      const approval = 'e'.repeat(64);
      await expect(
        journal.cancelPurge('wrong', binding, key, approval),
      ).rejects.toThrow();
      await expect(
        journal.cancelPurge(head, binding, key, ''),
      ).rejects.toThrow();
      expect((await parent(id)).lifecycleOperation.key).toBe(key);
      await journal.cancelPurge(head, binding, key, approval);
      expect((await parent(id)).lifecycleOperation).toBeUndefined();
      expect((await parent(id)).purgePristine).toBe(false);
      expect(
        (await journal.read()).entries.some((e) => e.applicationId === id),
      ).toBe(false);
      await journal.cancelPurge(
        (
          await journal.checkpoint()
        ).head,
        binding,
        key,
        approval,
      );
      expect(
        (await parent(id)).lifecycleReceipts.filter((r) => r.key === key),
      ).toHaveLength(1);
      await purge(id, body).expect(409);
      const kept = phase === 'issues_closed';
      expect((await parent(id)).initialNotification.state).toBe(
        kept ? 'created' : 'cancelled',
      );
      expect(await copies(id)).toHaveLength(kept ? 1 : 0);
      if (kept) expect((await copies(id))[0].dispatchClosed).toBe(true);
      expect(await restoreIntegrity(f.peer.db)).toEqual(before);
    },
  );
  it.each([
    'missing',
    'unexpected',
    'audience',
    'foreign',
    'legacy',
    'protocol',
  ])(
    'blocks %s primary evidence instead of assuming it belongs to this source',
    async (variation) => {
      const id = await createInboxApplication(f);
      const [issue] = await copies(id);
      const issues = f.peer.collection('notifications');
      const body = await lifecycleCommand(f, id, 'purge');
      if (variation === 'missing') await issues.deleteOne({ _id: issue._id });
      if (variation === 'unexpected')
        await setParent(id, { initialNotification: { state: 'failed' } });
      if (variation === 'audience')
        await issues.updateOne(
          { _id: issue._id },
          { $set: { recipients: [new Types.ObjectId()] } },
        );
      if (variation === 'foreign')
        await issues.updateOne(
          { _id: issue._id },
          { $set: { applicationReferences: [new Types.ObjectId()] } },
        );
      if (variation === 'protocol')
        await issues.updateOne(
          { _id: issue._id },
          { $set: { 'applicationEvent.version': 0 } },
        );
      if (variation === 'legacy')
        await issues.insertOne({
          messageEntities: [
            { url: 'https://example.test/applications?applicationId=' + id },
          ],
        });
      expect((await action(id)).allowed).toBe(false);
      await purge(id, body).expect(409);
      expect(await parent(id)).not.toBeNull();
    },
  );
  it.each(['unavailable', 'failed'])(
    'allows a terminal %s initialization without a copy',
    async (state) => {
      const id = await createInboxApplication(f);
      await f.peer
        .collection('notifications')
        .deleteMany({ 'applicationEvent.applicationId': oid(id) });
      await setParent(id, { initialNotification: { state } });
      expect((await action(id)).allowed).toBe(true);
      await purge(id, await lifecycleCommand(f, id, 'purge')).expect(200);
      expect(await parent(id)).toBeNull();
    },
  );
  it('avoids expensive reverse lookups on a proven early refusal', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    await setParent(id, { editRevision: 1 });
    const spy = jest.spyOn(service as any, 'facts');
    await purge(id, body).expect(409);
    expect(spy).not.toHaveBeenCalled();
  });
  it('a changed generation never deletes the parent or its technical copies', async () => {
    const id = await createInboxApplication(f);
    const body = await lifecycleCommand(f, id, 'purge');
    const original = (service as any).phase.bind(service);
    jest
      .spyOn(service as any, 'phase')
      .mockImplementation(async (...args: any[]) => {
        await original(...args);
        if (args[2] === 'admitted')
          await f.peer.collection('applications').updateOne(
            { _id: oid(id) },
            {
              $inc: {
                'lifecycleOperation.generation': 1,
                lifecycleGeneration: 1,
              },
            },
          );
      });
    await purge(id, body).expect(409);
    expect((await parent(id)).lifecycleOperation.phase).toBe('admitted');
    expect(await copies(id)).toHaveLength(1);
  });
});
