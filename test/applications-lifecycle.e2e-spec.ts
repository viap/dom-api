import { Types } from 'mongoose';
import { inboxFixture, InboxFixture } from './applications-inbox.fixture';
import {
  applicationRow,
  createInboxApplication,
  lifecycleCommand,
  removalPreview,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  Application,
  ApplicationDocument,
} from '@/applications/schemas/application.schema';
import { ConfigService } from '@nestjs/config';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationsService } from '@/applications/applications.service';
import { applyPendingApplicationReply } from '@/applications/application-message-recovery';
import { inspectApplicationRegistration } from '@/applications/application-registration';

describe('A2 lifecycle HTTP / API-01/02 / DEL-02/03/04 (positive purge excluded)', () => {
  const savedFlags = Object.fromEntries(
    [
      'APPLICATION_TRASH_ENABLED',
      'APPLICATION_PURGE_ENABLED',
      'APPLICATION_REGISTRATION_RESTORE_ENABLED',
    ].map((key) => [key, process.env[key]]),
  );
  let f: InboxFixture;
  let lifecycle: ApplicationLifecycleService;
  beforeAll(async () => {
    process.env.APPLICATION_TRASH_ENABLED = 'true';
    process.env.APPLICATION_PURGE_ENABLED = 'false';
    process.env.APPLICATION_REGISTRATION_RESTORE_ENABLED = 'false';
    f = await inboxFixture();
    lifecycle = f.module.get(ApplicationLifecycleService);
    await lifecycle.onApplicationShutdown();
    await f.module.get(ApplicationsService).onApplicationShutdown();
    await f.module.get(ApplicationMessagesService).onApplicationShutdown();
  }, 30000);
  afterAll(async () => {
    try {
      await f?.close();
    } finally {
      for (const [key, value] of Object.entries(savedFlags)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  const get = (path: string, role = 'admin') =>
    f.http().get(path).auth(f.actors[role].token, { type: 'bearer' });

  it.each(['trash', 'restore'])(
    'REV-039: ambiguous registration blocks %s with removal_forbidden',
    async (action: 'trash' | 'restore') => {
      const id = await createInboxApplication(f);
      if (action === 'restore')
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(200);
      await f.peer.collection('applications').updateOne(
        { _id: new Types.ObjectId(id) },
        {
          $set: {
            formType: 'event_registration',
            source: { entityType: 'event', entityId: 'legacy-invalid' },
            payload: {},
          },
        },
      );
      const before = await applicationRow(f, id);
      const preview = await removalPreview(f, id);
      expect(preview.actions.find((a) => a.action === action)).toMatchObject({
        allowed: false,
        reasons: expect.arrayContaining(['dependency_present']),
      });
      const response = await sendLifecycle(
        f,
        id,
        action,
        await lifecycleCommand(f, id, action),
      ).expect(409);
      expect(response.body.code).toBe('application_removal_forbidden');
      expect(await applicationRow(f, id)).toEqual(before);
    },
  );
  it.each(['new', 'in_review', 'accepted', 'rejected', 'archived'])(
    'preserves %s through trash and explicit visibility restore; internal lifecycle state stays private',
    async (status) => {
      const id = await createInboxApplication(f);
      await f.peer
        .collection('applications')
        .updateOne({ _id: new Types.ObjectId(id) }, { $set: { status } });
      const command = await lifecycleCommand(f, id, 'trash');
      const before = await applicationRow(f, id);
      const preview = await removalPreview(f, id);
      expect(preview.actions[0].allowed).toBe(true);
      expect(await applicationRow(f, id)).toEqual(before); // preview is read-only
      const receipt = (await sendLifecycle(f, id, 'trash', command).expect(200))
        .body;
      expect(receipt).toMatchObject({
        state: 'completed',
        operationId: command.operationId,
        action: 'trash',
      });
      const hidden = await applicationRow(f, id);
      expect(hidden.status).toBe(status);
      expect(hidden.visibilityRevision).toBe(1);
      expect(hidden.visibilityHistory).toHaveLength(1);
      await get('/applications/' + id).expect(404);
      await get('/applications/' + id + '/handoff-summary').expect(404);
      const card = (await get('/applications/trash/' + id).expect(200)).body;
      expect(card.trash.by).toBe('Synthetic admin');
      expect(card.visibilityHistory[0].by).toBe('Synthetic admin');
      expect(card).not.toHaveProperty('lifecycleReceipts');
      expect(card).not.toHaveProperty('lifecycleOperation');
      expect(
        (await sendLifecycle(f, id, 'trash', command).expect(200)).body,
      ).toEqual(receipt);
      const restore = await lifecycleCommand(f, id, 'restore');
      await sendLifecycle(f, id, 'restore', restore).expect(200);
      expect((await get('/applications/' + id).expect(200)).body.status).toBe(
        status,
      );
      expect((await applicationRow(f, id)).visibilityHistory).toHaveLength(2);
      await sendLifecycle(f, id, 'trash', command).expect(200);
      expect((await applicationRow(f, id)).trash).toBeUndefined();
      expect(
        (
          await sendLifecycle(f, id, 'trash', {
            ...command,
            expectedVersion: 'changed',
          }).expect(409)
        ).body.code,
      ).toBe('application_operation_conflict');
    },
  );

  it('disables quick status in both trash projections until restore', async () => {
    const key = 'APPLICATION_QUICK_STATUS_ENABLED';
    const saved = process.env[key];
    process.env[key] = 'true';
    try {
      const id = await createInboxApplication(f);
      await sendLifecycle(
        f,
        id,
        'trash',
        await lifecycleCommand(f, id, 'trash'),
      ).expect(200);
      const card = (await get('/applications/trash/' + id).expect(200)).body;
      const list = (await get('/applications/trash').expect(200)).body;
      for (const row of [card, list.find((item) => item._id === id)]) {
        expect(row.statusControl.options).toHaveLength(5);
        for (const option of row.statusControl.options) {
          expect(option.allowed).toBe(false);
          expect(option.reasons).toEqual(['application_trashed']);
        }
      }
      await sendLifecycle(
        f,
        id,
        'restore',
        await lifecycleCommand(f, id, 'restore'),
      ).expect(200);
      const visible = (await get('/applications/' + id).expect(200)).body;
      for (const option of visible.statusControl.options) {
        expect(option.allowed).toBe(true);
        expect(option.reasons).toEqual([]);
      }
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  });

  it('checks real roles before flags and receipts; ordinary hidden PATCH remains 404', async () => {
    const id = await createInboxApplication(f);
    const cmd = await lifecycleCommand(f, id, 'trash');
    await sendLifecycle(f, id, 'trash', cmd).expect(200);
    process.env.APPLICATION_TRASH_ENABLED = 'false';
    try {
      await sendLifecycle(f, id, 'trash', cmd).expect(200);
      for (const role of ['editor', 'user']) {
        for (const path of [
          '/applications/trash',
          `/applications/trash/${id}`,
          `/applications/${id}/removal-preview`,
          `/applications/trash/${id}/messages`,
        ])
          await get(path, role).expect(403);
        for (const action of ['trash', 'restore', 'purge'])
          await sendLifecycle(f, id, action, cmd, role).expect(403);
      }
      await f
        .http()
        .patch('/applications/' + id)
        .auth(f.actors.admin.token, { type: 'bearer' })
        .send({ status: 'new' })
        .expect(404);
      const next = await lifecycleCommand(f, id, 'restore');
      expect(
        (await sendLifecycle(f, id, 'restore', next).expect(403)).body.code,
      ).toBe('application_feature_disabled');
      await f.peer
        .collection('users')
        .updateOne(
          { _id: new Types.ObjectId(f.actors.admin.id) },
          { $set: { roles: ['editor'] } },
        );
      try {
        await sendLifecycle(f, id, 'trash', cmd).expect(403);
      } finally {
        await f.peer
          .collection('users')
          .updateOne(
            { _id: new Types.ObjectId(f.actors.admin.id) },
            { $set: { roles: ['admin'] } },
          );
      }
    } finally {
      process.env.APPLICATION_TRASH_ENABLED = 'true';
    }
  });

  it('uses fresh versions and exact effects; rejects client private fields', async () => {
    const id = await createInboxApplication(f);
    const cmd = await lifecycleCommand(f, id, 'trash');
    expect(
      (
        await sendLifecycle(f, id, 'trash', {
          ...cmd,
          confirmedEffects: [
            ...cmd.confirmedEffects,
            { code: 'cancel_handoff' },
          ],
        }).expect(409)
      ).body.code,
    ).toBe('application_effects_changed');
    await sendLifecycle(f, id, 'trash', {
      ...cmd,
      actorId: f.actors.admin.id,
    }).expect(400);
    await f
      .http()
      .patch('/applications/' + id)
      .auth(f.actors.admin.token, { type: 'bearer' })
      .send({ status: 'in_review' })
      .expect(200);
    expect(
      (await sendLifecycle(f, id, 'trash', cmd).expect(409)).body.code,
    ).toBe('application_version_conflict');
    expect((await applicationRow(f, id)).trash).toBeUndefined();
  });

  it.each([
    'activeSave',
    'reservation',
    'writeAttempt',
    'replyOperation',
    'deliveryOperation',
    'registrationWrite',
  ])('blocks a live %s before lifecycle effects', async (field) => {
    const id = await createInboxApplication(f);
    const cmd = await lifecycleCommand(f, id, 'trash');
    await f.peer.collection('applications').updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: {
          [field]:
            field === 'activeSave'
              ? 'synthetic-owner'
              : { key: 'synthetic-owner' },
        },
      },
    );
    try {
      expect((await removalPreview(f, id)).actions[0].allowed).toBe(false);
      expect(
        (await sendLifecycle(f, id, 'trash', cmd).expect(409)).body.code,
      ).toBe('application_busy');
      expect((await applicationRow(f, id)).trash).toBeUndefined();
    } finally {
      await f.peer
        .collection('applications')
        .updateOne(
          { _id: new Types.ObjectId(id) },
          { $unset: { [field]: '' } },
        );
    }
  });

  it.each([
    ['old creation', { creationProtocolVersion: 0 }, 'history_unverifiable'],
    [
      'notes',
      {
        notes: [
          {
            text: 'Synthetic',
            authorId: new Types.ObjectId(),
            createdAt: new Date().toISOString(),
          },
        ],
      },
      'history_present',
    ],
    ['former edit', { editRevision: 2 }, 'history_present'],
    [
      'pending initialization',
      { initialNotification: { state: 'pending' } },
      'creation_pending',
    ],
    ['past visibility', { visibilityRevision: 2 }, 'history_present'],
  ])('DEL-02/04 refuses purge for %s', async (_label, patch, reason) => {
    const id = await createInboxApplication(f);
    await f.peer
      .collection('applications')
      .updateOne({ _id: new Types.ObjectId(id) }, { $set: patch as object });
    const preview = await removalPreview(f, id);
    expect(preview.actions.find((a) => a.action === 'purge').reasons).toContain(
      reason,
    );
    const cmd = await lifecycleCommand(f, id, 'purge');
    expect(
      (await sendLifecycle(f, id, 'purge', cmd).expect(403)).body.code,
    ).toBe('application_feature_disabled');
    expect(await applicationRow(f, id)).not.toBeNull();
  });

  it('event registration with source removed still blocks purge and cancels participation atomically', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    await f.peer
      .collection('applications')
      .updateOne({ _id: new Types.ObjectId(id) }, { $unset: { source: '' } });
    expect(
      (await removalPreview(f, id)).actions.find((a) => a.action === 'purge')
        .reasons,
    ).toContain('event_registration');
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(200);
    const cancelled = (await applicationRow(f, id)).registrationCancelledAt;
    expect(cancelled).toBeInstanceOf(Date);
    const preview = await removalPreview(f, id);
    expect(preview.actions[0].retained).toContain('registration_cancelled');
    const restore = await lifecycleCommand(f, id, 'restore', 'restore');
    expect(
      (await sendLifecycle(f, id, 'restore', restore).expect(403)).body.code,
    ).toBe('application_feature_disabled');
    await sendLifecycle(
      f,
      id,
      'restore',
      await lifecycleCommand(f, id, 'restore'),
    ).expect(200);
    expect((await applicationRow(f, id)).registrationCancelledAt).toEqual(
      cancelled,
    );
  });

  it('returns 202 after admitted failure, startup recovery completes under disabled flag exactly once', async () => {
    const id = await createInboxApplication(f);
    const cmd = await lifecycleCommand(f, id, 'trash');
    const handoffs = f.module.get(ApplicationHandoffService);
    const fail = jest
      .spyOn(handoffs, 'applyLifecycleTrash')
      .mockRejectedValue(new Error('Synthetic interrupted dependency'));
    try {
      expect(
        (await sendLifecycle(f, id, 'trash', cmd).expect(202)).body.state,
      ).toBe('pending');
      expect((await applicationRow(f, id)).lifecycleOperation.phase).toBe(
        'issues_closed',
      );
    } finally {
      fail.mockRestore();
    }
    const savedTrashFlag = process.env.APPLICATION_TRASH_ENABLED;
    process.env.APPLICATION_TRASH_ENABLED = 'false';
    const restarted = new ApplicationLifecycleService(
      f.connection.model<ApplicationDocument>(Application.name),
      handoffs,
      f.module.get(ConfigService),
    );
    try {
      await restarted.onApplicationBootstrap();
      expect((await applicationRow(f, id)).visibilityHistory).toHaveLength(1);
      expect((await applicationRow(f, id)).lifecycleOperation).toBeUndefined();
      await sendLifecycle(f, id, 'trash', cmd).expect(200);
    } finally {
      try {
        await restarted.onApplicationShutdown();
      } finally {
        if (savedTrashFlag === undefined)
          delete process.env.APPLICATION_TRASH_ENABLED;
        else process.env.APPLICATION_TRASH_ENABLED = savedTrashFlag;
      }
    }
  });

  it('only Admin preview proves absence; private responses cannot be cached', async () => {
    const id = new Types.ObjectId().toString();
    expect(
      (await get('/applications/' + id + '/removal-preview').expect(200)).body,
    ).toEqual({ applicationId: id, state: 'absent', actions: [] });
    const response = await get('/applications/trash').expect(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(Array.isArray(response.body)).toBe(true);
  });

  it('does not admit a broken personal claim and does not misreport pending intake as absence', async () => {
    const id = await createInboxApplication(f);
    await f.peer.collection('applications').updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: {
          coordinatorNotice: {
            state: 'claimed',
            claimId: 'missing-delivery',
          },
        },
      },
    );
    const preview = await removalPreview(f, id);
    expect(preview.actions[0].reasons).toContain('delivery_unresolved');
    expect(
      (
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(409)
      ).body.code,
    ).toBe('application_delivery_unresolved');
    expect((await applicationRow(f, id)).lifecycleOperation).toBeUndefined();
    await f.peer
      .collection('applications')
      .updateOne(
        { _id: new Types.ObjectId(id) },
        { $set: { intakePending: { key: 'synthetic-intake' } } },
      );
    await get('/applications/' + id).expect(404);
    expect(
      (await get('/applications/' + id + '/removal-preview').expect(409)).body
        .code,
    ).toBe('application_busy');
  });

  it('reconciles a legacy active editor save before allowing visibility changes', async () => {
    const id = await createInboxApplication(f);
    const key = new Types.ObjectId().toString().repeat(2);
    await f.peer.collection('applicationeditoroperations').insertOne({
      _id: key as any,
      fingerprint: 'legacy',
      result: { _id: id, status: 'new' },
    });
    await f.peer
      .collection('applications')
      .updateOne(
        { _id: new Types.ObjectId(id) },
        { $set: { activeSave: key } },
      );
    expect((await removalPreview(f, id)).actions[0].reasons).toContain(
      'operation_pending',
    );
    await (f.module.get(ApplicationsService) as any).reconcileReceipts();
    expect((await applicationRow(f, id)).activeSave).toBeUndefined();
    const preview = await removalPreview(f, id);
    expect(preview.actions[0].allowed).toBe(true);
    expect(
      preview.actions.find((action) => action.action === 'purge').reasons,
    ).toContain('history_present');
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(200);
  });

  it.each([
    'reserved',
    'admitted',
    'issues_closed',
    'dependencies_applied',
    'visibility_applied',
    'completed',
  ])(
    'resumes after a crash at %s and publishes one visibility entry',
    async (phase) => {
      const id = await createInboxApplication(f);
      const cmd = await lifecycleCommand(f, id, 'trash');
      const method =
        phase === 'reserved'
          ? 'finish'
          : phase === 'completed'
          ? 'advance'
          : phase === 'visibility_applied'
          ? 'applyVisibility'
          : 'phase';
      const original = (lifecycle as any)[method].bind(lifecycle);
      let cut = false;
      const fail = jest
        .spyOn(lifecycle as any, method)
        .mockImplementation(async (...args: any[]) => {
          if (method === 'finish') {
            cut = true;
            throw new Error('Synthetic crash at reserved');
          }
          const result = await original(...args);
          if (!cut && (method !== 'phase' || args[2] === phase)) {
            cut = true;
            throw new Error('Synthetic crash after ' + phase);
          }
          return result;
        });
      try {
        await sendLifecycle(f, id, 'trash', cmd).expect(
          ['reserved', 'completed'].includes(phase) ? 500 : 202,
        );
      } finally {
        fail.mockRestore();
      }
      expect(cut).toBe(true);
      process.env.APPLICATION_TRASH_ENABLED = 'false';
      try {
        await lifecycle.recover();
        await sendLifecycle(f, id, 'trash', cmd).expect(200);
        const row = await applicationRow(f, id);
        expect(row.visibilityHistory).toHaveLength(1);
        expect(
          row.lifecycleReceipts.filter(
            (r) => r.operationId === cmd.operationId,
          ),
        ).toHaveLength(1);
        expect(row.lifecycleOperation).toBeUndefined();
      } finally {
        process.env.APPLICATION_TRASH_ENABLED = 'true';
      }
    },
  );

  it('a reply committed before final admission rejects trash durably without applying effects', async () => {
    const id = await createInboxApplication(f);
    const cmd = await lifecycleCommand(f, id, 'trash');
    const original = (lifecycle as any).facts.bind(lifecycle);
    const insert = jest
      .spyOn(lifecycle as any, 'facts')
      .mockImplementation(async (row: any) => {
        const result = await original(row);
        if (
          String(row._id) === id &&
          row.lifecycleOperation?.phase === 'reserved'
        ) {
          await f.peer.collection('application_messages').insertOne({
            _id: new Types.ObjectId(),
            applicationId: row._id,
            telegramIdentityId: new Types.ObjectId(),
            telegramMessageId: 'synthetic-before',
            direction: 'inbound',
            status: 'received',
            replyEffect: 'pending',
            createdAt: new Date(),
          });
        }
        return result;
      });
    try {
      expect(
        (await sendLifecycle(f, id, 'trash', cmd).expect(409)).body.code,
      ).toBe('application_reply_pending');
    } finally {
      insert.mockRestore();
    }
    expect((await applicationRow(f, id)).trash).toBeUndefined();
    expect((await applicationRow(f, id)).lifecycleOperation).toBeUndefined();
    await applyPendingApplicationReply(f.peer.db, new Types.ObjectId(id));
    expect((await applicationRow(f, id)).replyRevision).toBe(1);
    expect(
      (await sendLifecycle(f, id, 'trash', cmd).expect(409)).body.code,
    ).toBe('application_reply_pending');
  });

  it('replies after admission wait; two answers restore one visibility generation and preserve cancellation/status', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    const cmd = await lifecycleCommand(f, id, 'trash');
    const original = (lifecycle as any).phase.bind(lifecycle);
    const inject = jest
      .spyOn(lifecycle as any, 'phase')
      .mockImplementation(async (row: any, op: any, phase: any) => {
        await original(row, op, phase);
        if (String(row._id) === id && phase === 'admitted') {
          for (const telegramMessageId of [
            'synthetic-after-1',
            'synthetic-after-2',
          ])
            await f.peer.collection('application_messages').insertOne({
              _id: new Types.ObjectId(),
              applicationId: row._id,
              telegramIdentityId: new Types.ObjectId(),
              telegramMessageId,
              direction: 'inbound',
              status: 'received',
              replyEffect: 'pending',
              createdAt: new Date(),
            });
          await applyPendingApplicationReply(f.peer.db, row._id);
          expect((await applicationRow(f, id)).replyRevision).toBeUndefined();
        }
      });
    try {
      await sendLifecycle(f, id, 'trash', cmd).expect(200);
    } finally {
      inject.mockRestore();
    }
    const hidden = await applicationRow(f, id);
    expect(hidden.trash).toBeTruthy();
    await applyPendingApplicationReply(f.peer.db, hidden._id);
    await applyPendingApplicationReply(f.peer.db, hidden._id);
    const after = await applicationRow(f, id);
    expect(after.replyRevision).toBe(2);
    expect(after.visibilityRevision).toBe(2);
    expect(after.visibilityHistory.map((entry) => entry.action)).toEqual([
      'trash',
      'reply_restore',
    ]);
    expect(after.visibilityHistory[1].by).toBe('telegram');
    expect(after.registrationCancelledAt).toEqual(
      hidden.registrationCancelledAt,
    );
    expect(after.status).toBe(hidden.status);
    const next = await lifecycleCommand(f, id, 'trash');
    await sendLifecycle(f, id, 'trash', next).expect(200);
    await applyPendingApplicationReply(f.peer.db, hidden._id);
    expect((await applicationRow(f, id)).trash).toBeTruthy();
  });

  it('REV-047: HTTP registration restore takes the last place once and preserves visibility-only cancellation', async () => {
    const config = f.module.get(ConfigService);
    const flag = 'APPLICATION_REGISTRATION_RESTORE_ENABLED';
    const saved = config.get(flag);
    // Use a separate event so earlier lifecycle cases cannot occupy its place.
    const eventId = new Types.ObjectId();
    const event = await f.peer.collection('events').findOne({ _id: f.eventId });
    await f.peer.collection('events').insertOne({
      ...event,
      _id: eventId,
      slug: String(eventId),
      capacity: 1,
    });
    const scoped = { ...f, eventId };
    try {
      const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const id = await createInboxApplication(scoped, 'event_registration');
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(200);
        ids.push(id);
      }
      const [id, otherId] = ids;
      const hidden = await applicationRow(f, id);
      const otherHidden = await applicationRow(f, otherId);
      const eventBefore = await f.peer
        .collection('events')
        .findOne({ _id: eventId });
      const facts = () =>
        inspectApplicationRegistration(f.peer.db, hidden as any);
      expect(await facts()).toMatchObject({ canRestore: true, activeCount: 0 });
      expect(
        await f.peer.collection('events').findOne({ _id: eventId }),
      ).toEqual(eventBefore);

      config.set(flag, 'false');
      expect(
        (
          await sendLifecycle(
            f,
            id,
            'restore',
            await lifecycleCommand(f, id, 'restore', 'restore'),
          ).expect(403)
        ).body.code,
      ).toBe('application_feature_disabled');
      expect(await applicationRow(f, id)).toEqual(hidden);
      config.set(flag, 'true');
      const command = await lifecycleCommand(f, id, 'restore', 'restore');
      expect(command.confirmedEffects).toContainEqual({
        code: 'restore_registration',
      });
      const receipt = (
        await sendLifecycle(f, id, 'restore', command).expect(200)
      ).body;
      expect(receipt).toMatchObject({
        state: 'completed',
        action: 'restore',
        operationId: command.operationId,
      });
      const restored = await applicationRow(f, id);
      expect(restored.trash).toBeUndefined();
      expect(restored.registrationCancelledAt).toBeUndefined();
      expect(restored.lifecycleOperation).toBeUndefined();
      expect(restored.registrationWrite).toBeUndefined();
      expect(restored.status).toBe(hidden.status);
      expect(restored.notes).toEqual(hidden.notes);
      expect(restored.visibilityRevision).toBe(hidden.visibilityRevision + 1);
      expect(restored.visibilityHistory.map((entry) => entry.action)).toEqual([
        'trash',
        'restore',
      ]);
      expect(await facts()).toMatchObject({
        activeCount: 1,
        canRestore: false,
      });
      const eventAfter = await f.peer
        .collection('events')
        .findOne({ _id: eventId });
      expect(eventAfter.registrationOperation).toBeUndefined();
      expect(eventAfter.registrationRevision).toBeGreaterThan(
        eventBefore.registrationRevision,
      );
      expect(
        (await sendLifecycle(f, id, 'restore', command).expect(200)).body,
      ).toEqual(receipt);
      expect(await applicationRow(f, id)).toEqual(restored);
      expect(
        await f.peer.collection('events').findOne({ _id: eventId }),
      ).toEqual(eventAfter);

      // The occupied place cannot turn a restore into a waitlist registration.
      expect(
        (
          await sendLifecycle(
            f,
            otherId,
            'restore',
            await lifecycleCommand(f, otherId, 'restore', 'restore'),
          ).expect(409)
        ).body.code,
      ).toBe('application_registration_unavailable');
      expect(await applicationRow(f, otherId)).toEqual(otherHidden);
      await sendLifecycle(
        f,
        otherId,
        'restore',
        await lifecycleCommand(f, otherId, 'restore', 'keep_cancelled'),
      ).expect(200);
      const visible = await applicationRow(f, otherId);
      expect(visible.trash).toBeUndefined();
      expect(visible.registrationCancelledAt).toEqual(
        otherHidden.registrationCancelledAt,
      );
      expect(visible.status).toBe(otherHidden.status);
      expect(await facts()).toMatchObject({ activeCount: 1 });
      expect(await applicationRow(f, id)).toEqual(restored);

      // Inspecting an ended event must not rewrite its stored lifecycle status.
      await f.peer
        .collection('events')
        .updateOne(
          { _id: eventId },
          { $set: { endAt: '2000-01-01T00:00:00Z' } },
        );
      expect((await facts()).availability).toBe('closed');
      expect(
        (await f.peer.collection('events').findOne({ _id: eventId })).status,
      ).toBe(eventBefore.status);
    } finally {
      config.set(flag, saved);
    }
  });
});
