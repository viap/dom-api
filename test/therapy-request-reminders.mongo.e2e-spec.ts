import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mongo } from 'mongoose';
import {
  reminderFixture,
  ReminderFixture,
  reminderMongoDescribe,
} from './therapy-request-reminders.fixture';
import { oid, newId } from '@/psychologists/course-records';
import { hour } from '@/therapy-requests/therapy-request-clock';
import {
  systemArchiveActor,
  continuationFor,
  isLinkedArchivedRequest,
  isSystemArchivedRequest,
} from '@/therapy-requests/therapy-request-assignment';
import { RequestAcceptance } from '@/therapy-requests/request-acceptance';
import { CourseArchive } from '@/psychologists/course-archive';
import { TherapyReminderImport } from '@/therapy-requests/therapy-reminder-import';
import { TherapyRequestRelations } from '@/therapy-requests/therapy-request-relations';
import { inspectApplicationDeliveries } from '@/applications/application-delivery-lifecycle';
import { restoreIntegrity } from '@/applications/application-restore-integrity';
import { therapyReverseLookupCursor } from '@/applications/application-lifecycle.service';
import { snapshot } from '@/psychologists/course-migration-snapshot';
import { runtimeInvariants } from '@/psychologists/course-migration';
import { useLegacyCourseSchema } from '@/psychologists/course-runtime';
import { Role } from '@/roles/enums/roles.enum';

reminderMongoDescribe('therapy reminders on isolated MongoDB', () => {
  let f: ReminderFixture;
  const at = new Date('2026-12-01T11:00:00Z');
  const originalBot = process.env.BOT_CLIENT_NAME;
  beforeAll(async () => {
    f = await reminderFixture();
    process.env.BOT_CLIENT_NAME = f.actor.clientName;
  }, 10000);
  beforeEach(async () => {
    await f.seed();
    useLegacyCourseSchema(false);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (originalBot === undefined) delete process.env.BOT_CLIENT_NAME;
    else process.env.BOT_CLIENT_NAME = originalBot;
    await f?.close();
  });
  const candidate = async (stage = 'psychologist7') =>
    (await f.reminders.due(f.sessions)).find((key) => key.stage === stage);
  const claim = async (stage = 'psychologist7') => {
    const key = await candidate(stage);
    expect(key).toBeDefined();
    return { key, grant: await f.reminders.claim(key, key, 'socket-1') };
  };
  const app = () =>
    f.connection.db
      .collection('applications')
      .findOne({ _id: oid(f.ids.application) });
  const age = (hours: number, extra = 0) =>
    f.setNow(new Date(at.getTime() + hours * hour + extra));

  it.each(['staff', 'psychologist', 'self', 'dual-role', 'other-owner'])(
    'creates an ordinary return duty only for another author: %s',
    async (actor) => {
      if (actor === 'self')
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $set: { createdBy: f.ids.ownerUser } },
        );
      const staff = actor === 'staff' || actor === 'other-owner';
      const combined = {
        ...f.actor,
        roles: [...f.actor.roles, ...f.admin.roles],
      };
      const current =
        actor === 'staff'
          ? f.admin
          : actor === 'other-owner'
          ? { ...combined, userId: f.ids.otherUser, owner: f.ids.otherOwner }
          : actor === 'dual-role'
          ? combined
          : f.actor;
      await f.service.rejectRequest(
        f.ids.request,
        current,
        staff || actor === 'dual-role' ? undefined : f.ids.owner,
        staff ? undefined : await f.selection(),
      );
      const row = await f.read();
      expect(row.psychologist).toBeUndefined();
      if (actor === 'psychologist' || actor === 'dual-role')
        expect(row.returnNotifications).toEqual([
          expect.objectContaining({ authorId: f.ids.admin, state: 'pending' }),
        ]);
      else expect(row.returnNotifications).toBeUndefined();
    },
  );

  it('does not create a self-return duty or suppress the linked author followup', async () => {
    await f.seed(true);
    await f.records.requests.updateOne(
      { _id: oid(f.ids.request) },
      { $set: { createdBy: f.ids.ownerUser } },
    );
    await f.service.linkedMutation(f.ids.request, f.actor, {
      ...(await f.selection()),
      owner: f.ids.owner,
      revision: 1,
      action: 'decline',
    });
    expect((await f.read()).returnNotifications).toBeUndefined();
    expect((await app()).handoff.followup.returnAuthorId).toBeNull();
  });

  const manage = async (
    action: 'edit' | 'transfer' | 'close' | 'delete',
    patch = {},
    actor = f.admin,
  ) =>
    f.service.manageLinked(f.ids.request, actor, {
      ...(await f.selection()),
      context: 'general',
      handoffRevision: (await f.read()).websiteHandoff.revision,
      action,
      ...patch,
    });

  it('keeps edited values, snapshot and deadlines through website reassignment and explicit text clearing', async () => {
    await f.seed(true);
    const before = await f.read(),
      source = await app();
    await manage('edit', { name: 'Edited name', descr: '' });
    expect(await f.read()).toMatchObject({
      assignedAt: before.assignedAt,
      assignmentRevision: 1,
      handoffSnapshot: before.handoffSnapshot,
    });
    expect((await app()).applicant).toEqual(source.applicant);
    await manage('transfer', { psychologist: f.ids.otherOwner });
    const current = await f.read();
    expect(current).toMatchObject({
      name: 'Edited name',
      descr: '',
      assignmentRevision: 2,
      createdBy: f.ids.admin,
    });
    const personal = await f.service.linkedDetail(
      f.ids.request,
      { ...f.actor, userId: f.ids.otherUser, owner: f.ids.otherOwner },
      { owner: f.ids.otherOwner, revision: current.websiteHandoff.revision },
    );
    expect(personal).toMatchObject({
      name: 'Edited name',
      descr: '',
      contacts: [],
    });
    expect((await f.service.detail(f.ids.request, f.admin)).descr).toBe('');
  });

  it.each(['needs_psychologist', 'revoked'])(
    'manages a proven unassigned %s pair and rejects the earlier assigned form',
    async (state) => {
      await f.seed(true);
      const stale = {
        ...(await f.selection()),
        context: 'general' as const,
        handoffRevision: 1,
        action: 'close' as const,
      };
      await f.service.linkedMutation(f.ids.request, f.actor, {
        ...(await f.selection()),
        owner: f.ids.owner,
        revision: 1,
        action: 'decline',
      });
      if (state === 'revoked') {
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $set: { 'websiteHandoff.state': state } },
        );
        await f.connection.db
          .collection('applications')
          .updateOne(
            { _id: oid(f.ids.application) },
            { $set: { 'handoff.state': state, 'handoff.reason': 'revoked' } },
          );
      }
      const before = await f.read();
      await expect(
        f.service.manageLinked(f.ids.request, f.admin, stale),
      ).rejects.toThrow();
      expect(await f.read()).toEqual(before);
      const card = await f.service.detail(f.ids.request, f.admin);
      expect(card).toMatchObject({
        psychologistId: null,
        management: { actions: ['transfer', 'edit', 'close', 'delete'] },
      });
      expect(card).not.toHaveProperty('handoffSelection');
      await manage('transfer', { psychologist: f.ids.otherOwner });
      expect(await f.read()).toMatchObject({
        psychologist: oid(f.ids.otherOwner),
        assignmentRevision: 2,
        assignedAt: f.clock.now(),
      });
      expect((await f.read()).returnNotifications).toEqual(
        before.returnNotifications,
      );
    },
  );

  it('closes reversibly with a real actor, preserves the website and validates manual archive integrity', async () => {
    await f.seed(true);
    const source = await app();
    await manage('close', { comment: 'Manual closure' });
    const archived = await f.read();
    expect(isLinkedArchivedRequest(archived)).toBe(true);
    expect(isSystemArchivedRequest(archived)).toBe(false);
    expect(archived.history.at(-1)).toMatchObject({
      by: f.ids.admin,
      reason: 'manual',
      operationId: expect.any(String),
      comment: 'Manual closure',
    });
    expect(archived).not.toHaveProperty('assignedAt');
    expect(archived).not.toHaveProperty('returnNotifications');
    expect(await app()).toMatchObject({
      status: source.status,
      applicant: source.applicant,
      handoff: { state: 'revoked' },
    });
    expect(await restoreIntegrity(f.connection.db)).toEqual({});
    const projected = await therapyReverseLookupCursor(
      f.connection.db,
      oid(f.ids.application),
      f.ids.request,
    ).toArray();
    expect(isLinkedArchivedRequest(projected[0])).toBe(true);
    const image = await snapshot(f.connection.db, 'synthetic-key', true);
    expect(() => runtimeInvariants(image, 'synthetic-key', [])).not.toThrow();
    const operation = {
      key: randomUUID(),
      generation: 1,
      phase: 'issues_closed',
      actorId: f.ids.admin,
      startedAt: f.clock.now(),
      handoff: (await app()).handoff,
    };
    await f.connection.db
      .collection('applications')
      .updateOne(
        { _id: oid(f.ids.application) },
        { $set: { lifecycleOperation: operation } },
      );
    await f.handoffs.applyLifecycleTrash(f.ids.application, operation as any);
    await f.connection.db.collection('applications').updateOne(
      { _id: oid(f.ids.application) },
      {
        $set: {
          trash: {
            at: f.clock.now(),
            actorId: f.ids.admin,
            operationId: operation.key,
          },
        },
        $unset: { lifecycleOperation: '' },
      },
    );
    expect(await f.read()).toEqual(archived);
    expect(await restoreIntegrity(f.connection.db)).toEqual({});
    expect(
      await f.handoffs.restorePermission(await f.read(), f.admin),
    ).toBeNull();
    await f.connection.db
      .collection('applications')
      .updateOne({ _id: oid(f.ids.application) }, { $unset: { trash: '' } });
    const card = await f.service.detail(f.ids.request, f.admin);
    expect(card.archive).not.toHaveProperty('reason');
    const command = { ...card.linkedRestore, operationId: randomUUID() };
    await f.service.restore(f.ids.request, f.admin, command);
    expect(await f.read()).toMatchObject({
      status: 'pending',
      psychologist: oid(f.ids.owner),
      assignmentRevision: 2,
    });
    await manage('close');
    const application = await app();
    const patch = await f.handoffs.planSave(
      application as any,
      application as any,
      {
        handoff: { action: 'assign', psychologistId: f.ids.otherOwner },
        handoffRevision: application.handoff.revision,
      } as any,
      f.ids.admin,
      randomUUID(),
      f.clock.now(),
    );
    const reserved = await f.handoffs.changeApplication(
      application as any,
      patch,
    );
    await f.handoffs.finish(reserved);
    expect(await f.read()).toMatchObject({
      status: 'pending',
      psychologist: oid(f.ids.otherOwner),
      assignmentRevision: 3,
    });
    expect(await restoreIntegrity(f.connection.db)).toEqual({});
  });

  it.each(['edit', 'close', 'return'] as const)(
    'recovers the same %s reservation after the request write',
    async (action) => {
      await f.seed(true);
      const applications = (f.handoffs as any).applications;
      const write = applications.updateOne.bind(applications);
      const hook = jest
        .spyOn(applications, 'updateOne')
        .mockImplementation((...args: any[]) => {
          if (args[1].$set?.handoff) {
            hook.mockRestore();
            return {
              exec: async () => {
                throw new Error('after request write');
              },
            } as any;
          }
          return write(...args);
        });
      const command =
        action === 'return'
          ? () =>
              f.service.linkedMutation(f.ids.request, f.actor, {
                ...selection,
                owner: f.ids.owner,
                revision: 1,
                action: 'decline',
              })
          : () => manage(action, action === 'edit' ? { descr: '' } : {});
      const selection = await f.selection();
      await expect(command()).rejects.toThrow('after request write');
      const written = await f.read();
      expect((await app()).reservation).toBeDefined();
      await f.handoffs.processDue();
      expect(await f.read()).toEqual(written);
      expect((await app()).reservation).toBeUndefined();
      if (action === 'return') {
        expect(written.returnNotifications).toHaveLength(1);
        expect((await app()).handoff.followup.returnAuthorId).toBe(f.ids.admin);
      }
    },
  );

  it('rejects management after acceptance, conflicting links, hidden source and lost author rights', async () => {
    for (const failure of ['accepted', 'duplicate', 'hidden', 'roles']) {
      await f.seed(true);
      const command = {
        ...(await f.selection()),
        context: 'general' as const,
        handoffRevision: 1,
        action: 'close' as const,
      };
      if (failure === 'accepted')
        await f.service.linkedMutation(f.ids.request, f.actor, {
          ...(await f.selection()),
          owner: f.ids.owner,
          revision: 1,
          action: 'accept',
        });
      if (failure === 'duplicate')
        await f.records.requests.insertOne({
          ...(await f.read()),
          _id: oid(newId()),
        });
      if (failure === 'hidden')
        await f.connection.db.collection('applications').updateOne(
          { _id: oid(f.ids.application) },
          {
            $set: {
              trash: {
                at: f.clock.now(),
                actorId: f.ids.admin,
                operationId: randomUUID(),
              },
            },
          },
        );
      if (failure === 'roles')
        await f.records.users.updateOne(
          { _id: oid(f.ids.admin) },
          { $set: { roles: [Role.User] } },
        );
      const before = await f.read(),
        application = await app();
      await expect(
        f.service.manageLinked(f.ids.request, f.admin, command),
      ).rejects.toThrow();
      expect(await f.read()).toEqual(before);
      expect(await app()).toEqual(application);
    }
  });

  it.each([false, true])(
    'observes 72/168/720 hours and independent stages linked=%s',
    async (linked) => {
      await f.seed(linked, at);
      age(72, -1);
      expect(await f.reminders.due(f.sessions)).toEqual([]);
      age(72);
      expect(
        (await f.reminders.due(f.sessions)).map((key) => key.stage),
      ).toEqual(['psychologist3']);
      const first = await claim('psychologist3');
      expect(first.grant.expiresAt).toEqual(
        new Date(at.getTime() + 72 * hour + 60000),
      );
      expect(
        await f.reminders.report(first.key, first.grant.claimId, {
          outcome: 'sent',
          messageId: 1,
        }),
      ).toBe(true);
      expect(await candidate('psychologist3')).toBeUndefined();
      age(168, -1);
      expect(await f.reminders.due(f.sessions)).toEqual([]);
      age(168);
      expect(
        (await f.reminders.due(f.sessions)).map((key) => key.stage),
      ).toEqual(['psychologist7', 'creator7']);
      const second = await claim(),
        author = await claim('creator7');
      expect(author.key.userId).toBe(f.ids.admin);
      await f.reminders.report(second.key, second.grant.claimId, {
        outcome: 'sent',
        messageId: 2,
      });
      await f.reminders.report(author.key, author.grant.claimId, {
        outcome: 'sent',
        messageId: 3,
      });
      age(720, -1);
      await f.reminders.processDue();
      expect((await f.read()).status).not.toBe('archived');
      age(720);
      expect(await f.reminders.due(f.sessions)).toEqual([]);
      await f.reminders.processDue();
      await f.reminders.processDue();
      expect((await f.read()).history).toHaveLength(1);
      expect((await f.read()).history[0]).toMatchObject({
        action: 'archive',
        reason: 'assignment_timeout',
        by: systemArchiveActor,
      });
      expect(f.notifications.create).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    'after downtime selects only the current window linked=%s',
    async (linked) => {
      await f.seed(linked, at);
      age(192);
      expect(
        (await f.reminders.due(f.sessions)).map((key) => key.stage),
      ).toEqual(['psychologist7', 'creator7']);
      age(744);
      expect(await f.reminders.due(f.sessions)).toEqual([]);
      await f.reminders.processDue();
      expect((await f.read()).status).toBe('archived');
    },
  );
  it.each([false, true])(
    'marks waiting once without changing any deadline or version linked=%s',
    async (linked) => {
      await f.seed(linked);
      const before = await f.read(),
        selection = await f.selection();
      const mark = () =>
        linked
          ? f.service.linkedMutation(f.ids.request, f.actor, {
              ...selection,
              owner: f.ids.owner,
              revision: 1,
              action: 'waiting',
            })
          : f.service.markWaiting(f.ids.request, f.actor, selection);
      await mark();
      const first = await f.read();
      f.setNow(new Date(f.clock.now().getTime() + hour));
      await mark();
      expect((await f.read()).waitingForClientAt).toEqual(
        first.waitingForClientAt,
      );
      expect(first.assignedAt).toEqual(before.assignedAt);
      expect(first.assignmentRevision).toBe(before.assignmentRevision);
      expect(first.courseRevision).toBe(before.courseRevision);
      expect(await f.records.sessions.countDocuments()).toBe(0);
      expect(
        (await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).clients,
      ).toEqual([]);
      if (linked) expect((await app()).handoff.revision).toBe(1);
    },
  );
  it('does not restart assignment or send a primary signal when saving the same owner', async () => {
    const before = await f.read();
    await f.service.update(f.ids.request, {
      psychologist: f.ids.owner,
      descr: 'Changed',
    });
    const after = await f.read();
    expect(after.assignedAt).toEqual(before.assignedAt);
    expect(after.assignmentRevision).toBe(before.assignmentRevision);
    expect(after.createdBy).toBe(before.createdBy);
    expect(f.notifications.create).not.toHaveBeenCalled();
  });
  it('does not undo a concurrent transfer on a same-owner admin save', async () => {
    const get = f.service.getById.bind(f.service);
    let winner: mongo.Document;
    jest.spyOn(f.service, 'getById').mockImplementationOnce(async (id) => {
      const card = await get(id);
      await f.service.update(id, { psychologist: f.ids.otherOwner });
      winner = await f.read();
      return card;
    });
    await expect(
      f.service.update(f.ids.request, {
        psychologist: f.ids.owner,
        descr: 'Outdated form',
      }),
    ).rejects.toMatchObject({ response: { code: 'VERSION_STALE' } });
    expect(await f.read()).toEqual(winner);
    expect(String(winner.psychologist)).toBe(f.ids.otherOwner);
    expect(winner.assignmentRevision).toBe(2);
    expect(f.notifications.create).toHaveBeenCalledTimes(1);
  });
  it.each(['accept', 'reject', 'waiting', 'transfer'])(
    'rejects the original %s choice after A to B to A',
    async (action) => {
      const selection = await f.selection();
      await f.service.update(f.ids.request, { psychologist: f.ids.otherOwner });
      await f.service.update(f.ids.request, { psychologist: f.ids.owner });
      const before = await f.read();
      const call =
        action === 'accept'
          ? () => f.service.acceptRequest(f.ids.request, f.ids.owner, selection)
          : action === 'reject'
          ? () =>
              f.service.rejectRequest(
                f.ids.request,
                f.actor,
                f.ids.owner,
                selection,
              )
          : action === 'waiting'
          ? () => f.service.markWaiting(f.ids.request, f.actor, selection)
          : () =>
              f.service.update(
                f.ids.request,
                { ...selection, psychologist: f.ids.otherOwner },
                f.ids.owner,
              );
      await expect(call()).rejects.toThrow();
      expect(await f.read()).toEqual(before);
    },
  );
  it('fences an acceptance paused immediately before capture and resumes only its own operation', async () => {
    const original = f.records.requests.updateOne.bind(f.records.requests);
    const stale = await f.selection();
    const hook = jest
      .spyOn(f.records.requests, 'updateOne')
      .mockImplementation(async (...args) => {
        if ((args[1] as mongo.Document).$set?.acceptance) {
          hook.mockRestore();
          await f.service.update(f.ids.request, {
            psychologist: f.ids.otherOwner,
          });
        }
        return original(...args);
      });
    await expect(
      new RequestAcceptance(f.records).accept(
        f.ids.request,
        f.ids.owner,
        stale,
      ),
    ).rejects.toThrow();
    expect(
      (await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).clients,
    ).toEqual([]);
    expect((await f.read()).accepted).toBe(false);
  });
  it('resumes after capture with a distinct continuation and does not accept after cancellation', async () => {
    const acceptance = new RequestAcceptance(f.records);
    const selection = await f.selection();
    jest
      .spyOn(acceptance as any, 'resume')
      .mockRejectedValueOnce(new Error('synthetic crash'));
    await expect(
      acceptance.accept(f.ids.request, f.ids.owner, selection),
    ).rejects.toThrow('synthetic crash');
    const row = await f.read(),
      continuation = continuationFor(row);
    expect(continuation.operationId).toBe(row.acceptance.id);
    await expect(
      new RequestAcceptance(f.records).accept(f.ids.request, f.ids.owner, {
        continuation: { ...continuation, operationId: newId() },
      }),
    ).rejects.toThrow();
    await expect(
      new RequestAcceptance(f.records).accept(f.ids.request, f.ids.owner, {
        continuation,
      }),
    ).resolves.toBe(true);
    expect((await f.read()).assignedAt).toBeUndefined();
    await expect(
      new RequestAcceptance(f.records).accept(
        f.ids.request,
        f.ids.owner,
        selection,
      ),
    ).resolves.toBe(true);
    expect(
      (await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).clients,
    ).toHaveLength(1);
  });
  it.each([false, true])(
    'allows one grant and no automatic repeat of unknown linked=%s',
    async (linked) => {
      await f.seed(linked);
      const key = await candidate();
      const grants = await Promise.all([
        f.reminders.claim(key, key, 'socket-1'),
        f.reminders.claim(key, key, 'socket-2'),
      ]);
      expect(grants.filter(Boolean)).toHaveLength(1);
      f.setNow(new Date(f.clock.now().getTime() + 60001));
      await f.reminders.expire();
      expect((await f.read()).reminders.psychologist7.state).toBe('unknown');
      expect(await candidate()).toBeUndefined();
      const grant = grants.find(Boolean);
      expect(
        await f.reminders.report({ ...key, stage: 'creator7' }, grant.claimId, {
          outcome: 'sent',
          messageId: 12,
        }),
      ).toBe(false);
      expect(
        await f.reminders.report(key, grant.claimId, {
          outcome: 'sent',
          messageId: 12,
        }),
      ).toBe(true);
    },
  );
  it.each([false, true])(
    'bounds delayed revalidation to the original connection, address and window linked=%s',
    async (linked) => {
      await f.seed(linked, at);
      age(168, -1000);
      const { key, grant } = await claim('psychologist3');
      expect(grant.expiresAt).toEqual(new Date(at.getTime() + 168 * hour));
      expect(
        await f.reminders.claim(key, key, 'socket-2', grant.claimId),
      ).toBeNull();
      expect(
        await f.reminders.claim(
          key,
          { ...key, telegramId: '555' },
          'socket-1',
          grant.claimId,
        ),
      ).toBeNull();
      expect(
        await f.reminders.claim(key, key, 'socket-1', grant.claimId),
      ).toMatchObject({ claimId: grant.claimId, expiresAt: grant.expiresAt });
      age(168);
      expect(
        await f.reminders.claim(key, key, 'socket-1', grant.claimId),
      ).toBeNull();
    },
  );
  it.each([false, true])(
    'retries only proven non-delivery after delay linked=%s',
    async (linked) => {
      await f.seed(linked);
      const { key, grant } = await claim();
      await f.reminders.report(key, grant.claimId, {
        outcome: 'retryable',
        retryAfter: 5,
      });
      expect(await candidate()).toBeUndefined();
      f.setNow(new Date(f.clock.now().getTime() + 5000));
      const next = await claim();
      expect(next.grant.claimId).not.toBe(grant.claimId);
      await f.reminders.report(next.key, next.grant.claimId, {
        outcome: 'failed',
      });
      expect(await candidate()).toBeUndefined();
    },
  );
  it.each([false, true])(
    'replays a result saved before its stage was applied linked=%s',
    async (linked) => {
      await f.seed(linked);
      const { key, grant } = await claim();
      jest
        .spyOn(f.reminders as any, 'applyCurrent')
        .mockRejectedValueOnce(new Error('after persisted result'));
      await expect(
        f.reminders.report(key, grant.claimId, {
          outcome: 'retryable',
          retryAfter: 1,
        }),
      ).rejects.toThrow('after persisted result');
      await f.reminders.expire();
      expect((await f.read()).reminders.psychologist7.state).toBe('retryable');
      f.setNow(new Date(f.clock.now().getTime() + 1000));
      expect((await claim()).grant.claimId).not.toBe(grant.claimId);
    },
  );
  it.each(['accept', 'decline', 'waiting', 'redirect'] as const)(
    'rejects the original linked %s choice after A to B to A',
    async (action) => {
      await f.seed(true);
      const original = {
        ...(await f.selection()),
        owner: f.ids.owner,
        revision: 1,
      };
      await f.service.linkedMutation(f.ids.request, f.actor, {
        ...original,
        action: 'redirect',
        target: f.ids.otherOwner,
      });
      await f.service.linkedMutation(
        f.ids.request,
        { ...f.actor, owner: f.ids.otherOwner, userId: f.ids.otherUser },
        {
          ...(await f.selection()),
          owner: f.ids.otherOwner,
          revision: 2,
          action: 'redirect',
          target: f.ids.owner,
        },
      );
      const before = await f.read();
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, {
          ...original,
          action,
          ...(action === 'redirect' ? { target: f.ids.otherOwner } : {}),
        }),
      ).rejects.toThrow();
      expect(await f.read()).toEqual(before);
    },
  );
  it.each(['request', 'handoff'] as const)(
    'resumes only the captured acceptance after its %s write',
    async (boundary) => {
      await f.seed(true);
      jest
        .spyOn(f.handoffs as any, 'records', 'get')
        .mockReturnValue(f.records);
      const command = {
        ...(await f.selection()),
        owner: f.ids.owner,
        revision: 1,
        action: 'accept' as const,
      };
      const applications = (f.handoffs as any).applications;
      if (boundary === 'handoff') {
        const write = applications.updateOne.bind(applications);
        const hook = jest
          .spyOn(applications, 'updateOne')
          .mockImplementation((...args: any[]) => {
            if (args[1].$set?.handoff?.state === 'accepted') {
              hook.mockRestore();
              return {
                exec: async () => {
                  throw new Error('captured crash');
                },
              } as any;
            }
            return write(...args);
          });
      } else {
        const write = f.records.requests.updateOne.bind(f.records.requests);
        const hook = jest
          .spyOn(f.records.requests, 'updateOne')
          .mockImplementation(async (...args) => {
            if (
              (args[1] as mongo.Document).$set?.websiteHandoff?.state ===
              'accepted'
            ) {
              hook.mockRestore();
              throw new Error('captured crash');
            }
            return write(...args);
          });
      }
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, command),
      ).rejects.toThrow('captured crash');
      const pending = await f.service.linkedDetail(
        f.ids.request,
        f.actor,
        command,
      );
      expect(pending).toMatchObject({ caseCode: 'ACCEPTANCE_PENDING' });
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, {
          owner: f.ids.owner,
          revision: 1,
          action: 'accept',
          continuation: {
            ...pending.acceptanceContinuation,
            operationId: randomUUID(),
          },
        }),
      ).rejects.toThrow();
      const resume = {
        owner: f.ids.owner,
        revision: 1,
        action: 'accept' as const,
        continuation: pending.acceptanceContinuation,
      };
      await f.service.linkedMutation(f.ids.request, f.actor, resume);
      const committed = await f.read();
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, resume),
      ).resolves.toBe(true);
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, {
          ...resume,
          continuation: { ...resume.continuation, operationId: randomUUID() },
        }),
      ).rejects.toThrow();
      expect(await f.read()).toEqual(committed);
      expect((await app()).handoff.state).toBe('accepted');
      expect((await f.read()).websiteHandoff.state).toBe('accepted');
      expect(
        (await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).clients,
      ).toHaveLength(1);
      await expect(
        f.service.linkedMutation(f.ids.request, f.actor, command),
      ).resolves.toBe(true);
    },
  );
  it('keeps unknown linked grants across reassignment, blocks trash and preserves reconciliation after a late report', async () => {
    await f.seed(true);
    const { key, grant } = await claim();
    await f.service.linkedMutation(f.ids.request, f.actor, {
      ...(await f.selection()),
      owner: f.ids.owner,
      revision: 1,
      action: 'redirect',
      target: f.ids.otherOwner,
    });
    const assigned = await f.read();
    let inspection = await inspectApplicationDeliveries(
      f.connection.db,
      oid(f.ids.application),
    );
    expect(inspection.reconciliations).toHaveLength(1);
    f.setNow(new Date(f.clock.now().getTime() + 60001));
    await f.reminders.expire();
    inspection = await inspectApplicationDeliveries(
      f.connection.db,
      oid(f.ids.application),
    );
    expect(inspection.reconciliations[0].state).toBe('unknown');
    const attempts = f.connection.db.collection<any>(
      'applicationassignmentdeliveries',
    );
    await attempts.updateOne(
      { _id: grant.claimId },
      {
        $set: { reconciliation: { outcome: 'not_sent', actorId: f.ids.admin } },
      },
    );
    await f.reminders.report(key, grant.claimId, {
      outcome: 'sent',
      messageId: 7,
    });
    expect(
      (await attempts.findOne({ _id: grant.claimId })).reconciliation,
    ).toBeDefined();
    expect((await f.read()).assignmentRevision).toBe(
      assigned.assignmentRevision,
    );
    expect(
      (
        await inspectApplicationDeliveries(
          f.connection.db,
          oid(f.ids.application),
        )
      ).reconciliations,
    ).toEqual([]);
  });
  it('retains a verified deletion proof for old reports and rejects invented revisions', async () => {
    await f.seed(true);
    const { key, grant } = await claim();
    await manage('delete');
    expect(await f.read()).toBeNull();
    expect((await app()).handoff.deletedRequest.deliveries).toHaveLength(1);
    expect(
      await f.reminders.report(
        { ...key, assignmentRevision: key.assignmentRevision + 1 },
        grant.claimId,
        { outcome: 'sent', messageId: 8 },
      ),
    ).toBe(false);
    expect(
      await f.reminders.report(key, grant.claimId, {
        outcome: 'sent',
        messageId: 8,
      }),
    ).toBe(true);
    expect(await f.read()).toBeNull();
  });
  it.each([false, true])(
    'applies author access independently of sessions linked=%s',
    async (linked) => {
      await f.seed(linked);
      await f.records.requests.updateOne(
        { _id: oid(f.ids.request) },
        { $set: { createdBy: f.ids.editor } },
      );
      const due = await f.reminders.due(f.sessions);
      expect(due.some((key) => key.stage === 'creator7')).toBe(true);
      {
        await f.records.users.updateOne(
          { _id: oid(f.ids.editor) },
          { $set: { roles: [Role.User] } },
        );
        expect(await candidate('creator7')).toBeUndefined();
        expect((await f.read()).reminders.creator7.state).toBe('skipped');
        await f.records.users.updateOne(
          { _id: oid(f.ids.editor) },
          { $set: { roles: [Role.Editor] } },
        );
        expect(await candidate('creator7')).toBeUndefined();
      }
    },
  );
  it.each([false, true])(
    'retries an unavailable known creator only in the current window linked=%s',
    async (linked) => {
      await f.seed(linked, at);
      age(168);
      const user = await f.records.users.findOneAndDelete({
        _id: oid(f.ids.admin),
      });
      expect(await candidate('creator7')).toBeUndefined();
      expect((await f.read()).reminders.creator7.state).toBe('pending');
      await f.records.users.insertOne(user);
      age(720, -1);
      expect(await candidate('creator7')).toMatchObject({
        userId: f.ids.admin,
      });
      age(720);
      expect(await candidate('creator7')).toBeUndefined();
    },
  );
  it('filters attention before counting and never exposes linked psychologist contacts', async () => {
    await f.seed(true);
    const editor = { ...f.admin, userId: f.ids.editor, roles: [Role.Editor] };
    expect(await f.service.attention(editor, { limit: 20, offset: 0 })).toEqual(
      { rows: [], total: 0 },
    );
    const attention = await f.service.attention(f.admin, {
      limit: 20,
      offset: 0,
    });
    expect(attention.total).toBe(1);
    const card = await f.service.reminderCard(f.ids.request, f.admin, {
      route: 'm',
      assignmentRevision: 1,
    });
    expect(card.psychologist).toEqual({
      _id: f.ids.owner,
      user: { name: 'Owner' },
    });
    await expect(
      f.service.reminderCard(f.ids.request, editor, {
        route: 'm',
        assignmentRevision: 1,
      }),
    ).rejects.toThrow();
  });
  it.each(['string', 'mixed_duplicate', 'reverse_only'])(
    'does not send or mutate an ambiguous %s link',
    async (kind) => {
      await f.seed(true);
      if (kind === 'string')
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $set: { sourceApplicationId: f.ids.application } },
        );
      if (kind === 'mixed_duplicate')
        await f.records.requests.insertOne({
          _id: oid(newId()),
          sourceApplicationId: f.ids.application,
        });
      if (kind === 'reverse_only')
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $unset: { sourceApplicationId: '', websiteHandoff: '' } },
        );
      const before = await f.read();
      expect(
        (await new TherapyRequestRelations(f.connection.db).classify(before))
          .kind,
      ).toBe('conflict');
      expect(await f.reminders.due(f.sessions)).toEqual([]);
      f.setNow(new Date('2027-03-01'));
      await f.reminders.processDue();
      expect(await f.read()).toEqual(before);
    },
  );
  it.each(['awaiting', 'revoked', 'needs_psychologist'])(
    'archives and restores the linked %s pair with exact replay',
    async (state) => {
      await f.seed(true, at);
      if (state !== 'awaiting') {
        await f.connection.db.collection('applications').updateOne(
          { _id: oid(f.ids.application) },
          {
            $set: {
              'handoff.state': state,
              ...(state === 'needs_psychologist'
                ? {
                    'handoff.followup': {
                      operation: 'existing-followup',
                      state: 'sent',
                      dueAt: at,
                    },
                  }
                : {}),
            },
            $unset: {
              'handoff.psychologistId': '',
              'handoff.recipientId': '',
            },
          },
        );
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          {
            $set: { 'websiteHandoff.state': state },
            $unset: {
              psychologist: '',
              assignmentRevision: '',
              assignedAt: '',
              reminders: '',
            },
          },
        );
      }
      const before = await app();
      if (state === 'awaiting') {
        age(720);
        await f.reminders.processDue();
      } else
        await f.handoffs.systemArchive(
          await f.read(),
          'initial_cleanup',
          new Date('2027-01-05'),
          {
            cutoverAt: new Date('2027-01-05'),
            monthStart: new Date('2026-12-31T20:00:00Z'),
          },
        );
      expect((await f.read()).status).toBe('archived');
      if (state !== 'awaiting')
        expect((await app()).handoff).toEqual(before.handoff);
      const permission = await f.handoffs.restorePermission(
        await f.read(),
        f.admin,
      );
      expect(permission.targetOwner).toBe(
        state === 'awaiting' ? f.ids.owner : null,
      );
      const command = { ...permission, operationId: randomUUID() };
      const restored = await f.service.restore(f.ids.request, f.admin, command);
      expect(await f.service.restore(f.ids.request, f.admin, command)).toEqual(
        restored,
      );
      await expect(
        f.service.restore(f.ids.request, f.admin, {
          ...command,
          targetOwner: command.targetOwner ? null : f.ids.owner,
        }),
      ).rejects.toThrow();
      expect((await f.read()).history).toHaveLength(2);
      expect(f.notifications.create).not.toHaveBeenCalled();
    },
  );
  it('resumes the exact restore after the request write and before the website commit', async () => {
    await f.seed(true, at);
    age(720);
    await f.reminders.processDue();
    const permission = await f.handoffs.restorePermission(
      await f.read(),
      f.admin,
    );
    const command = { ...permission, operationId: randomUUID() };
    const applications = (f.handoffs as any).applications;
    const write = applications.updateOne.bind(applications);
    const hook = jest
      .spyOn(applications, 'updateOne')
      .mockImplementation((...args: any[]) => {
        if (args[1].$set?.handoff?.state === 'awaiting') {
          hook.mockRestore();
          return {
            exec: async () => {
              throw new Error('interrupted restore');
            },
          } as any;
        }
        return write(...args);
      });
    await expect(
      f.service.restore(f.ids.request, f.admin, command),
    ).rejects.toThrow('interrupted restore');
    const afterWrite = await f.read();
    expect(afterWrite.status).toBe('pending');
    expect((await app()).reservation.id).toEqual(command.operationId);
    await expect(
      f.service.restore(f.ids.request, f.admin, {
        ...command,
        operationId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect((await app()).reservation.id).toEqual(command.operationId);
    const receipt = await f.service.restore(f.ids.request, f.admin, command);
    expect(receipt).toMatchObject({
      operationId: command.operationId,
      psychologistId: f.ids.owner,
    });
    expect(await f.service.restore(f.ids.request, f.admin, command)).toEqual(
      receipt,
    );
    expect((await app()).handoff.revision).toBe(
      afterWrite.websiteHandoff.revision,
    );
    expect(await f.read()).toEqual(afterWrite);
    expect(f.notifications.create).not.toHaveBeenCalled();
  });
  it('keeps a hidden revoked source hidden during cleanup and completes after the first write', async () => {
    await f.seed(true, at);
    const trash = { at, actorId: f.ids.admin, operationId: randomUUID() };
    await f.connection.db.collection('applications').updateOne(
      { _id: oid(f.ids.application) },
      {
        $set: { trash, 'handoff.state': 'revoked' },
        $unset: { 'handoff.psychologistId': '', 'handoff.recipientId': '' },
      },
    );
    await f.records.requests.updateOne(
      { _id: oid(f.ids.request) },
      {
        $set: { 'websiteHandoff.state': 'revoked' },
        $unset: {
          psychologist: '',
          assignmentRevision: '',
          assignedAt: '',
          reminders: '',
        },
      },
    );
    const applications = (f.handoffs as any).applications;
    const write = applications.updateOne.bind(applications);
    const hook = jest
      .spyOn(applications, 'updateOne')
      .mockImplementation((...args: any[]) => {
        if (args[1].$set?.handoff) {
          hook.mockRestore();
          return {
            exec: async () => {
              throw new Error('after request archive');
            },
          } as any;
        }
        return write(...args);
      });
    await expect(
      f.handoffs.systemArchive(
        await f.read(),
        'initial_cleanup',
        new Date('2027-01-05'),
        {
          cutoverAt: new Date('2027-01-05'),
          monthStart: new Date('2026-12-31T20:00:00Z'),
        },
      ),
    ).rejects.toThrow('after request archive');
    expect((await f.read()).history).toHaveLength(1);
    expect((await app()).reservation.kind).toBe('system_archive');
    await f.handoffs.processDue();
    await f.handoffs.processDue();
    expect((await f.read()).history).toHaveLength(1);
    expect((await app()).reservation).toBeUndefined();
    expect((await app()).trash).toEqual(trash);
    expect((await f.read()).status).toBe('archived');
    expect((await app()).handoff.state).toBe('revoked');
    expect((await restoreIntegrity(f.connection.db)).handoff).toBeUndefined();
  });
  it.each(['assignment_timeout', 'initial_cleanup'] as const)(
    'preserves snapshot/runtime invariants for %s without migration',
    async (reason) => {
      await f.seed(false, at);
      if (reason === 'initial_cleanup')
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $unset: { assignmentRevision: '' } },
        );
      await new CourseArchive(f.records).archivePending(
        await f.read(),
        reason,
        new Date('2027-02-01'),
        {
          cutoverAt: new Date('2027-02-01'),
          monthStart: new Date('2027-01-31T20:00:00Z'),
        },
      );
      const image = await snapshot(f.connection.db, 'synthetic-key', true);
      expect(() => runtimeInvariants(image, 'synthetic-key', [])).not.toThrow();
    },
  );
  it('has a partial index matching the timed scan and excludes accepted KPI data', async () => {
    await f.records.requests.createIndex(
      { assignedAt: 1, _id: 1 },
      {
        name: 'therapy_assignment_due',
        partialFilterExpression: { assignedAt: { $type: 'date' } },
      },
    );
    const query = { assignedAt: { $type: 'date', $lte: f.clock.now() } };
    const explain = await f.records.requests
      .find(query)
      .sort({ assignedAt: 1, _id: 1 })
      .hint('therapy_assignment_due')
      .explain('executionStats');
    expect(JSON.stringify(explain)).toContain('therapy_assignment_due');
    await new RequestAcceptance(f.records).accept(
      f.ids.request,
      f.ids.owner,
      await f.selection(),
    );
    const before = await f.read(),
      clients = await f.records.profiles.findOne({ _id: oid(f.ids.owner) });
    f.setNow(new Date('2030-01-01'));
    await f.reminders.processDue();
    expect(await f.read()).toEqual(before);
    expect(await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).toEqual(
      clients,
    );
  });
  it('does not archive an unprepared course schema', async () => {
    useLegacyCourseSchema(true);
    f.setNow(new Date('2027-03-01'));
    await f.reminders.processDue();
    expect((await f.read()).status).not.toBe('archived');
    useLegacyCourseSchema(false);
  });
  it('runs the real calculation command read-only, then applies and resumes the same boundary', async () => {
    const importer = new TherapyReminderImport(f.connection.db, f.handoffs);
    await f.records.requests.updateOne(
      { _id: oid(f.ids.request) },
      {
        $unset: { assignmentRevision: '', assignedAt: '', reminders: '' },
        $set: {
          createdAt: new Date('2026-11-01'),
          waitingForClientAt: new Date('2026-12-29'),
        },
      },
    );
    await importer.fixBoundary(f.clock.now());
    const before = mongo.BSON.serialize({
      rows: await f.records.requests.find({}).toArray(),
      progress: await f.connection.db
        .collection('therapyReminderImports')
        .find({})
        .toArray(),
    });
    const source =
      "const {reminderImportCli}=require('./src/therapy-requests/therapy-reminder-import-cli');const commands=[];reminderImportCli([],e=>commands.push(e.commandName)).then(result=>console.log(JSON.stringify({result,commands}))).catch(()=>process.exit(1));";
    const child = await promisify(execFile)(
      process.execPath,
      ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register', '-e', source],
      {
        cwd: process.cwd(),
        env: { ...process.env, MONGO_TEST_URL: f.reminderTestUrl },
      },
    );
    const calculated = JSON.parse(child.stdout.trim());
    expect(calculated.result.viewed).toBe(1);
    expect(calculated.result.groups.old).toBe(1);
    expect(
      calculated.commands.some((name: string) =>
        [
          'insert',
          'update',
          'delete',
          'create',
          'createIndexes',
          'findAndModify',
        ].includes(name),
      ),
    ).toBe(false);
    expect(
      mongo.BSON.serialize({
        rows: await f.records.requests.find({}).toArray(),
        progress: await f.connection.db
          .collection('therapyReminderImports')
          .find({})
          .toArray(),
      }),
    ).toEqual(before);
    await f.connection.db.collection<any>('schemaMigrations').insertOne({
      _id: 'therapy-course-identity',
      version: 1,
      completedAt: new Date(),
      release: 'synthetic',
      evidenceSha256: 'a'.repeat(64),
    });
    expect((await importer.apply(() => true)).applied).toBe(0);
    expect((await importer.apply()).applied).toBe(1);
    expect((await importer.apply()).applied).toBe(0);
    expect((await f.read()).history).toHaveLength(1);
    expect(f.notifications.create).not.toHaveBeenCalled();
  }, 30000);
  it('advances past a full unclaimed page with identical timestamps, then wraps', async () => {
    await f.seed(false, at);
    age(73);
    const row = await f.read();
    await f.records.requests.insertMany(
      Array.from({ length: 100 }, () => ({ ...row, _id: oid(newId()) })),
    );
    const first = await f.reminders.due(f.sessions);
    expect(first).toHaveLength(100);
    const second = await f.reminders.due(f.sessions);
    expect(second).toHaveLength(1);
    expect(new Set([...first, ...second].map((k) => k.requestId)).size).toBe(
      101,
    );
    expect(await f.reminders.due(f.sessions)).toEqual(first);
    await f.reminders.due(f.sessions);
  }, 20000);
  it.each([
    { linked: false, mode: 'attach' },
    { linked: false, mode: 'separate' },
    { linked: true, mode: 'attach' },
    { linked: true, mode: 'separate' },
  ] as const)(
    'keeps the assignment choice independent from $mode course selection linked=$linked',
    async ({ linked, mode }) => {
      await f.seed(linked);
      const manual = newId();
      await f.records.profiles.updateOne(
        { _id: oid(f.ids.owner) },
        {
          $push: {
            clients: {
              clientEntryId: manual,
              user: oid(f.ids.client),
              revision: 0,
              descr: 'Manual',
            },
          },
        },
      );
      const selection = await f.selection();
      let choice: any;
      try {
        if (linked)
          await f.service.linkedMutation(f.ids.request, f.actor, {
            ...selection,
            action: 'accept',
            owner: f.ids.owner,
            revision: 1,
          });
        else
          await f.service.acceptRequest(f.ids.request, f.ids.owner, selection);
        throw new Error('Expected a course choice');
      } catch (error) {
        choice = error.getResponse?.();
      }
      expect(choice).toMatchObject({
        code: 'CHOICE_REQUIRED',
        clientEntryIds: [manual],
      });
      const course = {
        mode,
        expectedVersion: choice.expectedVersion,
        ...(mode === 'attach' ? { clientEntryId: manual } : {}),
      };
      if (linked)
        await f.service.linkedMutation(f.ids.request, f.actor, {
          ...selection,
          action: 'accept',
          owner: f.ids.owner,
          revision: 1,
          choice: course,
        });
      else
        await f.service.acceptRequest(f.ids.request, f.ids.owner, {
          ...selection,
          ...course,
        });
      const row = await f.read();
      expect(row.accepted).toBe(true);
      expect(row.acceptance.selection.expectedCourseVersion).toBe(
        selection.expectedCourseVersion,
      );
      expect(row.acceptance.version).toBe(choice.expectedVersion);
      expect(row.clientEntryId === manual).toBe(mode === 'attach');
      expect(
        (await f.records.profiles.findOne({ _id: oid(f.ids.owner) })).clients,
      ).toHaveLength(mode === 'attach' ? 1 : 2);
      expect(await f.records.sessions.countDocuments()).toBe(0);
    },
  );
  it('restores the ordinary system archive once with a new timer and no primary signal', async () => {
    await f.seed(false, at);
    age(720);
    await f.reminders.processDue();
    const archive = new CourseArchive(f.records, () => f.clock.now());
    const detail = await archive.detail({ requestId: f.ids.request }, f.admin);
    const command = { expectedVersion: detail.expectedVersion };
    const first = await archive.transition(
      { requestId: f.ids.request },
      f.admin,
      'restore',
      command,
    );
    expect(
      await archive.transition(
        { requestId: f.ids.request },
        f.admin,
        'restore',
        command,
      ),
    ).toEqual(first);
    expect((await f.read()).assignmentRevision).toBe(2);
    expect((await f.read()).assignedAt).toEqual(f.clock.now());
    await f.reminders.processDue();
    expect((await f.read()).status).not.toBe('archived');
    expect((await f.read()).history).toHaveLength(2);
    expect(f.notifications.create).not.toHaveBeenCalled();
  });
  it('keeps a valid creator pending without a session and isolates two requests by author', async () => {
    const row = await f.read();
    const other = newId();
    await f.records.requests.insertOne({
      ...row,
      _id: oid(other),
      createdBy: f.ids.editor,
    });
    const withoutAdmin = f.sessions.filter(
      (session) => session.userId !== f.ids.admin,
    );
    let due = await f.reminders.due(withoutAdmin);
    expect(due.filter((key) => key.stage === 'creator7')).toEqual([
      expect.objectContaining({ requestId: other, userId: f.ids.editor }),
    ]);
    expect((await f.read()).reminders.creator7.state).toBe('pending');
    due = await f.reminders.due(f.sessions);
    expect(due.filter((key) => key.stage === 'creator7')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: f.ids.request,
          userId: f.ids.admin,
        }),
        expect.objectContaining({ requestId: other, userId: f.ids.editor }),
      ]),
    );
  });
  it('advances past a full conflict page without blocking a later due or archive row', async () => {
    await f.seed(false, at);
    age(169);
    const row = await f.read();
    await f.records.requests.insertMany(
      Array.from({ length: 100 }, (_, index) => ({
        ...row,
        _id: oid((index + 1).toString(16).padStart(24, '0')),
        sourceApplicationId: 'unsupported',
      })),
    );
    expect(await f.reminders.due(f.sessions)).toEqual([]);
    expect(await f.reminders.due(f.sessions)).toHaveLength(2);
    age(720);
    await f.reminders.processDue();
    expect((await f.read()).status).toBe('archived');
    expect(
      await f.records.requests.countDocuments({ status: 'archived' }),
    ).toBe(1);
  });
});
