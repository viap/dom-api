import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  describe as inspectFence,
  resume as resumeFence,
} from '../scripts/application-inbox-recovery';
import { mongo, Types } from 'mongoose';
import { ConflictException } from '@nestjs/common';
import {
  inboxFixture,
  InboxFixture,
  intake,
} from './applications-inbox.fixture';
import { ApplicationsService } from '@/applications/applications.service';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { Application } from '@/applications/schemas/application.schema';
import {
  lifecycleCommand,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { Role } from '@/roles/enums/roles.enum';
import { EventRegistrationService } from '@/events/event-registration.service';
import * as notificationRecovery from '@/applications/application-delivery-lifecycle';
import { EditorWriteAttempt } from '@/applications/application-write-attempt';
import * as editorExecution from '@/applications/application-write-attempt';
import { applicationError } from '@/applications/application-inbox-policy';

describe('A7 inbox archive integration / A1 API-03/04', () => {
  let f: InboxFixture,
    writer: ApplicationsService,
    handoffs: ApplicationHandoffService;
  let actor: { id: string; name: string; admin: boolean };
  beforeAll(async () => {
    f = await inboxFixture();
    writer = f.module.get(ApplicationsService);
    await writer.onApplicationShutdown();
    // Both timers can claim a pending creation notification. Keep the real
    // POST and the explicit sweeps, but don't race fixture setup with a timer.
    await f.module.get(ApplicationMessagesService).onApplicationShutdown();
    handoffs = f.module.get(ApplicationHandoffService);
    actor = { id: f.actors.admin.id, name: 'Synthetic admin', admin: true };
  }, 30000);
  afterAll(async () => {
    await f?.close();
  });
  const read = async (id: string) =>
    (
      await f
        .http()
        .get('/applications/' + id)
        .auth(f.actors.admin.token, { type: 'bearer' })
        .expect(200)
    ).body;
  const patch = (id: string, body: object) =>
    f
      .http()
      .patch('/applications/' + id)
      .auth(f.actors.admin.token, { type: 'bearer' })
      .send(body);
  const raw = (id: string) =>
    f.peer.collection('applications').findOne({ _id: new Types.ObjectId(id) });
  const quick = (row: any, status = 'archived') => ({
    mode: 'quick_status',
    status,
    expectedVersion: row.statusControl.version,
    operationId: randomUUID(),
  });
  const fresh = async (form = 'general') =>
    (await f.http().post('/applications').send(intake(f, form)).expect(201))
      .body._id as string;
  async function resumeStoppedEditor(id: string) {
    const rows = f.peer.collection('applications');
    const args = async () => {
      const [item] = inspectFence(await raw(id));
      expect(item.slot).toBe('writeAttempt');
      return [
        id,
        item.slot,
        item.key,
        item.fingerprint,
        item.phase,
        '--confirmed-writers-and-db-drained',
      ];
    };
    const live = await args();
    expect(await resumeFence(rows, live)).toBe(false);
    const stoppedPid = Number(
      execFileSync(process.execPath, ['-p', 'process.pid']).toString(),
    );
    await rows.updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: {
          'writeAttempt.owner.pid': stoppedPid,
          'writeAttempt.owner.instance': randomUUID(),
        },
      },
    );
    // Even for visibility generation zero, a change of owner invalidates the
    // old inspection. Drain only enables the normal worker to resume.
    expect(await resumeFence(rows, live)).toBe(false);
    const stopped = await args();
    expect(await resumeFence(rows, stopped)).toBe(true);
    expect(await resumeFence(rows, stopped)).toBe(false);
  }
  async function crashEditor(id: string, action: object) {
    // A process killed at the injected cut cannot persist its error handler's
    // marker. Leave exactly the reservation that was durable at the cut.
    const cleanup = jest
      .spyOn(writer as any, 'markWriteAttemptUncertain')
      .mockRejectedValue(new Error('Synthetic process stopped'));
    try {
      await patch(id, action).expect(500);
      expect(cleanup).toHaveBeenCalled();
      expect((await raw(id)).writeAttempt.uncertain).toBeUndefined();
    } finally {
      cleanup.mockRestore();
    }
  }
  async function interruptReservation(id: string, action: object) {
    const collection = f.connection.model(Application.name).collection;
    const original = collection.updateOne.bind(collection);
    const cut = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (...args: any[]) => {
        const result = await original(...(args as Parameters<typeof original>));
        if (String(args[0]._id) === id && args[1]?.$set?.writeAttempt)
          throw new Error('Synthetic stopped editor');
        return result;
      });
    try {
      await crashEditor(id, action);
    } finally {
      cut.mockRestore();
    }
    return (await raw(id)).writeAttempt as EditorWriteAttempt;
  }
  it.each(['partner', 'invalid', 'event', 'ambiguous'])(
    'REV-021 HTTP PATCH сохраняет старый BSON (%s)',
    async (kind) => {
      const id = await fresh();
      const event = kind === 'event' || kind === 'ambiguous';
      const eventId = kind === 'event' ? new Types.ObjectId() : f.eventId;
      if (kind === 'event') {
        const oldEvent = await f.peer
          .collection('events')
          .findOne({ _id: f.eventId });
        await f.peer.collection('events').insertOne({
          ...oldEvent,
          _id: eventId,
          slug: String(eventId),
          status: 'completed',
          startAt: '2020-01-01T10:00:00Z',
          endAt: '2020-01-01T11:00:00Z',
          registration: { isOpen: false },
        });
      }
      const source = {
        utm: { z: 'последний', a: 'первый' },
        entityId: kind === 'invalid' ? 'невалидный-id' : String(eventId),
        entityType: event ? 'event' : 'partner',
      };
      const applicant = { contacts: [], name: 'Старый заявитель' };
      const payload = event
        ? {
            eventId: kind === 'ambiguous' ? 'невалидный-id' : String(eventId),
          }
        : {};
      await f.peer.collection('applications').updateOne(
        { _id: new Types.ObjectId(id) },
        {
          $set: {
            source,
            applicant,
            payload,
            formType: event ? 'event_registration' : 'general',
          },
        },
      );
      const before = await raw(id);
      const registrations = f.module.get(EventRegistrationService);
      const availability = jest.spyOn(registrations, 'availability');
      const count = () =>
        f.peer.collection('applications').countDocuments({
          formType: 'event_registration',
          'source.entityType': 'event',
          'source.entityId': { $in: [eventId, String(eventId)] },
          registrationCancelledAt: null,
          intakePending: { $exists: false },
        });
      const counted = await count();
      try {
        const action = {
          note: 'Заметка к старой заявке',
          status: 'archived',
          operationId: randomUUID(),
        };
        const saved = await patch(id, action).expect(200);
        const after = await raw(id);
        for (const field of ['source', 'applicant', 'payload'])
          expect(mongo.BSON.serialize({ value: after[field] })).toEqual(
            mongo.BSON.serialize({ value: before[field] }),
          );
        expect(after.createdAt).toEqual(before.createdAt);
        expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(
          before.updatedAt.getTime(),
        );
        expect(after.notes).toHaveLength(1);
        expect(after.status).toBe('archived');
        expect(after.registrationCancelledAt).toEqual(
          before.registrationCancelledAt,
        );
        expect(after.writeAttempt).toBeUndefined();
        expect(after.registrationWrite).toBeUndefined();
        expect(await count()).toBe(counted);
        expect(availability).not.toHaveBeenCalled();
        expect((await patch(id, action).expect(200)).body).toEqual(saved.body);
        expect((await raw(id)).notes).toEqual(after.notes);
        expect((await raw(id)).updatedAt).toEqual(after.updatedAt);
        if (kind === 'ambiguous') {
          await patch(id, {
            payload: { eventId: String(eventId) },
            operationId: randomUUID(),
          }).expect(409);
          expect((await raw(id)).payload).toEqual(payload);
        }
      } finally {
        availability.mockRestore();
        if (kind === 'event')
          await f.peer.collection('events').deleteOne({ _id: eventId });
        await f.peer
          .collection('applications')
          .deleteOne({ _id: new Types.ObjectId(id) });
      }
    },
  );

  it('REV-021 BSON CAS повторно читает изменения перед резервом и перед записью', async () => {
    const id = await fresh();
    const rows = f.peer.collection('applications');
    const collection = f.connection.model(Application.name).collection;
    const update = collection.updateOne.bind(collection);
    const save = collection.findOneAndUpdate.bind(collection);
    let reservations = 0,
      writes = 0;
    const reserveSpy = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (...args: any[]) => {
        if (
          String(args[0]._id) === id &&
          args[1]?.$set?.writeAttempt &&
          ++reservations === 1
        )
          await rows.updateOne(
            { _id: new Types.ObjectId(id) },
            {
              $set: {
                source: { entityId: String(f.eventId), entityType: 'partner' },
              },
            },
          );
        return update(...(args as Parameters<typeof update>));
      });
    const writeSpy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (
          String(args[0]._id) === id &&
          args[1]?.$push?.notes &&
          ++writes === 1
        )
          await rows.updateOne(
            { _id: new Types.ObjectId(id) },
            {
              $set: {
                applicant: { contacts: [], name: 'Конкурентное исправление' },
              },
            },
          );
        return save(...(args as Parameters<typeof save>));
      });
    try {
      await patch(id, {
        note: 'После повторного чтения',
        operationId: randomUUID(),
      }).expect(200);
      expect(reservations).toBe(2);
      expect(writes).toBe(2);
      const after = await raw(id);
      expect(after.applicant.name).toBe('Конкурентное исправление');
      expect(typeof after.source.entityId).toBe('string');
      expect(after.notes.map((note) => note.text)).toEqual([
        'После повторного чтения',
      ]);
      expect(after.writeAttempt).toBeUndefined();
    } finally {
      reserveSpy.mockRestore();
      writeSpy.mockRestore();
      await rows.deleteOne({ _id: new Types.ObjectId(id) });
    }
  });

  async function seed(awaiting = false) {
    const id = (
      await f
        .http()
        .post('/applications')
        .send(intake(f, 'specialist_request'))
        .expect(201)
    ).body._id;
    await patch(id, {
      operationId: randomUUID(),
      note: 'Synthetic retained work',
    }).expect(200);
    if (awaiting) {
      const owner = new Types.ObjectId(),
        user = new Types.ObjectId();
      await f.peer.collection('users').insertOne({
        _id: user,
        name: 'Synthetic psychologist',
        roles: ['psychologist'],
        telegramId: String(Date.now()),
      });
      await f.peer
        .collection('psychologists')
        .insertOne({ _id: owner, user, clients: [] });
      await patch(id, {
        operationId: randomUUID(),
        handoffRevision: 0,
        handoff: { action: 'assign', psychologistId: String(owner) },
      }).expect(200);
      const row = await raw(id);
      await handoffs.processDue(row.handoff.notice.dueAt);
      expect((await raw(id)).handoff.state).toBe('awaiting');
    }
    return id;
  }
  it('API-03/04: stale quick status preserves work; legacy R34 closes and replay preserves later edits', async () => {
    const id = await seed();
    const stale = quick(await read(id));
    await patch(id, {
      operationId: randomUUID(),
      note: 'Concurrent retained note',
    }).expect(200);
    const before = await raw(id);
    expect((await patch(id, stale).expect(409)).body.code).toBe(
      'application_version_conflict',
    );
    expect((await raw(id)).status).toBe(before.status);
    expect((await raw(id)).notes).toEqual(before.notes);
    const legacy = { operationId: randomUUID(), status: 'archived' };
    await patch(id, legacy).expect(200);
    expect((await raw(id)).status).toBe('archived');
    await patch(id, { status: 'rejected' }).expect(200);
    await patch(id, { status: 'in_review' }).expect(200);
    await patch(id, {
      operationId: randomUUID(),
      note: 'Retained after reopening',
    }).expect(200);
    const reopened = await raw(id);
    await patch(id, legacy).expect(200);
    const replayed = await raw(id);
    expect(replayed.status).toBe('in_review');
    expect(replayed.notes).toEqual(reopened.notes);
    expect(replayed.editRevision).toBe(reopened.editRevision);
  });
  it.each([500, 409])(
    'INT-01 archive revokes real awaiting handoff, preserves notes and recovers after the committed write returns %s',
    async (failureStatus) => {
      const id = await seed(true);
      const before = await raw(id);
      const card = await read(id);
      const codes = card.statusControl.options
        .find((option) => option.status === 'archived')
        .effects.map((effect) => effect.code);
      expect(codes).toEqual(expect.arrayContaining(['revoke_handoff']));
      const action = quick(card);
      const collection = f.connection.model(Application.name).collection;
      const original = collection.findOneAndUpdate.bind(collection);
      let cut = false;
      const intercept = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementation(async (...args: any[]) => {
          const result = await original(
            ...(args as Parameters<typeof original>),
          );
          if (
            !cut &&
            args[1]?.$set?.status === 'archived' &&
            String(args[0]._id) === id
          ) {
            cut = true;
            if (failureStatus === 409)
              throw new ConflictException({
                code: 'application_version_conflict',
              });
            throw new mongo.MongoNetworkError(
              'Synthetic lost acknowledgement after application CAS',
            );
          }
          return result;
        });
      try {
        await patch(id, action).expect(failureStatus);
      } finally {
        intercept.mockRestore();
      }
      expect(cut).toBe(true);
      const response = await patch(id, action).expect(200);
      expect(response.body).toEqual({
        operationId: action.operationId,
        applicationId: id,
        action: 'quick_status',
        state: 'completed',
      });
      expect((await patch(id, action).expect(200)).body).toEqual(response.body);
      const after = await raw(id);
      expect(after.handoff).toMatchObject({
        state: 'revoked',
        requestId: before.handoff.requestId,
      });
      expect(after.notes).toEqual(before.notes);
      expect(after.activeSave).toBeUndefined();
      expect(after.reservation).toBeUndefined();
      expect(after.writeAttempt).toBeUndefined();
      expect(
        await handoffs.linkedRequest(before.handoff.requestId),
      ).toMatchObject({ websiteHandoff: { state: 'revoked' } });
    },
  );
  it('INT-01 trash revokes awaiting handoff, keeps notes and status, resumes after first dependency write', async () => {
    const lifecycle = f.module.get(ApplicationLifecycleService);
    await lifecycle.onApplicationShutdown();
    const id = await seed(true);
    const before = await raw(id);
    const action = await lifecycleCommand(f, id, 'trash');
    expect(action.confirmedEffects).toContainEqual({ code: 'revoke_handoff' });
    const collection = f.connection.model(Application.name).collection;
    const original = collection.updateOne.bind(collection);
    const fail = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (...args: any[]) => {
        if (
          String(args[0]._id) === id &&
          args[1]?.$set?.handoff?.reason === 'trashed'
        )
          throw new Error('Synthetic lifecycle crash');
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await sendLifecycle(f, id, 'trash', action).expect(202);
    } finally {
      fail.mockRestore();
    }
    await lifecycle.recover();
    await sendLifecycle(f, id, 'trash', action).expect(200);
    const hidden = await raw(id);
    expect(hidden.handoff.state).toBe('revoked');
    expect(hidden.notes).toEqual(before.notes);
    expect(hidden.status).toBe(before.status);
    expect(hidden.visibilityHistory).toHaveLength(1);
    expect(
      (
        await handoffs.linkedRequest(before.handoff.requestId)
      ).handoffHistory.filter((h) => h.reason === 'trashed'),
    ).toHaveLength(1);
    await sendLifecycle(
      f,
      id,
      'restore',
      await lifecycleCommand(f, id, 'restore'),
    ).expect(200);
    expect((await raw(id)).notes).toEqual(before.notes);
  });

  it('INT-01 acceptance wins before trash admission: stale command cannot revoke therapy or discard notes', async () => {
    const id = await seed(true);
    const before = await raw(id);
    const stale = await lifecycleCommand(f, id, 'trash');
    const owner = before.handoff.psychologistId;
    const profile = await f.peer
      .collection('psychologists')
      .findOne({ _id: new Types.ObjectId(owner) });
    const psychologist = {
      owner,
      userId: String(profile.user),
      roles: [Role.Psychologist],
    };
    await handoffs.mutateLinked(
      await handoffs.linkedRequest(before.handoff.requestId),
      psychologist,
      'accept',
      { owner, revision: before.handoff.revision },
    );
    expect(
      (await sendLifecycle(f, id, 'trash', stale).expect(409)).body.code,
    ).toBe('application_version_conflict');
    const accepted = await raw(id);
    expect(accepted.handoff.state).toBe('accepted');
    expect(accepted.notes).toEqual(before.notes);
    expect(accepted.trash).toBeUndefined();
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(200);
    expect((await raw(id)).handoff).toEqual(accepted.handoff);
    expect((await raw(id)).notes).toEqual(before.notes);
    const request = await handoffs.linkedRequest(before.handoff.requestId);
    await expect(
      handoffs.visibleLinked(request, psychologist, {
        owner,
        revision: accepted.handoff.revision,
      }),
    ).resolves.toBeTruthy();
  });

  it('receipt precedes current version, but never current access; key cannot target a different application', async () => {
    const id = await seed();
    const action = quick(await read(id));
    const first = (await patch(id, action).expect(200)).body;
    expect((await patch(id, action).expect(200)).body).toEqual(first);
    const changed = quick(await read(id), 'new');
    await patch(id, changed).expect(200);
    expect(
      (await patch(id, { ...action, status: 'rejected' }).expect(409)).body
        .code,
    ).toBe('application_operation_conflict');
    const second = await seed();
    expect((await patch(second, action).expect(409)).body.code).toBe(
      'application_operation_conflict',
    );
    await f.peer.collection('applications').updateOne(
      { _id: new Types.ObjectId(id) },
      {
        $set: { trash: { at: new Date(), actorId: actor.id } },
        $inc: { visibilityRevision: 1 },
      },
    );
    await patch(id, action).expect(404);
    await patch(id, { status: 'new' }).expect(404);
  });
  it.each([false, true])(
    'R34 CAS race preserves concurrent edits for legacy and rejects quick=%s without closing',
    async (strict) => {
      const id = await seed();
      const action = strict ? quick(await read(id)) : { status: 'archived' };
      const collection = f.connection.model(Application.name).collection;
      const original = collection.findOneAndUpdate.bind(collection);
      let raced = false;
      const intercept = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementation(async (...args: any[]) => {
          if (
            !raced &&
            String(args[0]._id) === id &&
            args[1]?.$set?.status === 'archived'
          ) {
            raced = true;
            await f.peer.collection('applications').updateOne(
              { _id: new Types.ObjectId(id) },
              {
                $set: {
                  'payload.message': 'Concurrent retained correction',
                },
                $inc: { editRevision: 1 },
              },
            );
          }
          return original(...(args as Parameters<typeof original>));
        });
      try {
        await patch(id, action).expect(strict ? 409 : 200);
      } finally {
        intercept.mockRestore();
      }
      expect(raced).toBe(true);
      const result = await raw(id);
      expect(result.status === 'archived').toBe(!strict);
      expect(result.payload.message).toBe('Concurrent retained correction');
      expect(result.notes.map((note) => note.text)).toEqual([
        'Synthetic retained work',
      ]);
      if ('operationId' in action) {
        expect(result.writeAttempt).toBeUndefined();
        const receipt = await f.connection
          .model('ApplicationEditorOperation')
          .findOne({ applicationId: id, operationId: action.operationId })
          .lean();
        expect(receipt).toMatchObject({
          errorCode: 'application_version_conflict',
        });
        expect((await patch(id, action).expect(409)).body.code).toBe(
          'application_version_conflict',
        );
      }
    },
  );
  it('visibility generation change aborts an old editor even after a hide/restore ABA cycle', async () => {
    const id = await seed();
    const collection = f.connection.model(Application.name).collection;
    const original = collection.findOneAndUpdate.bind(collection);
    let raced = false;
    const intercept = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (
          !raced &&
          String(args[0]._id) === id &&
          args[1]?.$set?.status === 'archived'
        ) {
          raced = true;
          await f.peer
            .collection('applications')
            .updateOne(
              { _id: new Types.ObjectId(id) },
              { $inc: { visibilityRevision: 2 } },
            );
        }
        return original(...(args as Parameters<typeof original>));
      });
    try {
      expect(
        (await patch(id, { status: 'archived' }).expect(409)).body.code,
      ).toBe('application_version_conflict');
    } finally {
      intercept.mockRestore();
    }
    expect((await raw(id)).status).toBe('new');
    expect((await raw(id)).notes.map((note) => note.text)).toEqual([
      'Synthetic retained work',
    ]);
  });
  it.each(['before_receipt', 'after_receipt', 'generation_changed'])(
    'recovers %s with the same key without feature configuration; receipt always has applicationId',
    async (boundary) => {
      const id = (
        await f.http().post('/applications').send(intake(f)).expect(201)
      ).body._id;
      const action = quick(await read(id));
      const collection = f.connection.model(
        'ApplicationEditorOperation',
      ).collection;
      const original = collection.findOneAndUpdate.bind(collection);
      let cut = false;
      let reservedBeforeReceipt: unknown;
      const intercept = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementation(async (...args: any[]) => {
          if (!cut && args[1]?.$setOnInsert?.applicationId === id) {
            cut = true;
            reservedBeforeReceipt = (await raw(id)).writeAttempt;
            if (boundary !== 'before_receipt')
              await original(...(args as Parameters<typeof original>));
            throw new Error('Synthetic receipt interruption');
          }
          return original(...(args as Parameters<typeof original>));
        });
      try {
        await crashEditor(id, action);
      } finally {
        intercept.mockRestore();
      }
      expect(cut).toBe(true);
      expect(reservedBeforeReceipt).toMatchObject({
        action: 'quick_status',
        phase: 'reserved',
        generation: 0,
      });
      if (boundary === 'before_receipt')
        expect(await collection.findOne({ applicationId: id })).toBeNull();
      if (boundary !== 'before_receipt') {
        const receipt = await collection.findOne({ applicationId: id });
        expect(receipt).toMatchObject({
          operationId: action.operationId,
          applicationId: id,
          action: 'quick_status',
        });
        expect(receipt.result).toBeUndefined();
      }
      if (boundary === 'generation_changed')
        await f.peer
          .collection('applications')
          .updateOne(
            { _id: new Types.ObjectId(id) },
            { $inc: { visibilityRevision: 2 } },
          );
      await writer['reconcileReceipts']();
      if (boundary === 'generation_changed') {
        expect((await patch(id, action).expect(409)).body.code).toBe(
          'application_version_conflict',
        );
        expect((await raw(id)).status).toBe('new');
      } else
        expect((await patch(id, action).expect(200)).body.state).toBe(
          'completed',
        );
      expect((await raw(id)).writeAttempt).toBeUndefined();
    },
  );
  it('recovers a reserved keyless legacy edit without changing its generation or duplicating work', async () => {
    const id = (
      await f.http().post('/applications').send(intake(f)).expect(201)
    ).body._id;
    await interruptReservation(id, { status: 'in_review' });
    await writer['reconcileReceipts']();
    expect((await raw(id)).status).toBe('in_review');
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });
  it('REV-010 keyed legacy receipts expose the confirmed quick-status version', async () => {
    const id = await fresh();
    const action = { status: 'in_review', operationId: randomUUID() };
    const first = (await patch(id, action).expect(200)).body;
    const replay = (await patch(id, action).expect(200)).body;
    const current = await read(id);
    expect(replay).toEqual(first);
    expect(first.statusControl).toEqual(current.statusControl);
    expect(first.statusControl.options.some((option) => option.allowed)).toBe(
      true,
    );
    expect((await raw(id)).activeSave).toBeUndefined();
    await patch(id, quick(replay)).expect(200);
    expect((await read(id)).status).toBe('archived');
  });

  it('simultaneous identical quick commands return one receipt and apply effects once', async () => {
    const id = await seed(true);
    const before = await raw(id);
    const action = quick(await read(id));
    const [first, second] = await Promise.all([
      patch(id, action).expect(200),
      patch(id, action).expect(200),
    ]);
    expect(first.body).toEqual(second.body);
    const after = await raw(id);
    expect(after.status).toBe('archived');
    // One status write, one handoff finalization and one activeSave release.
    expect(after.editRevision).toBe(before.editRevision + 3);
    expect(after.activeSave).toBeUndefined();
    expect(after.reservation).toBeUndefined();
    expect(after.writeAttempt).toBeUndefined();
    expect(after.notes).toEqual(before.notes);
    expect(after.handoff.state).toBe('revoked');
    const request = await handoffs.linkedRequest(before.handoff.requestId);
    expect(
      request.handoffHistory.filter((entry) => entry.reason === 'closed'),
    ).toHaveLength(1);
    expect(
      await f.connection.model('ApplicationEditorOperation').countDocuments({
        applicationId: id,
        operationId: action.operationId,
      }),
    ).toBe(1);
  });

  it.each([false, true])(
    'REV-003 live and stale sweeps cannot repeat a note, keyed=%s',
    async (keyed) => {
      const id = await fresh();
      const note = 'One synthetic note';
      const action = keyed
        ? { note, operationId: randomUUID() }
        : {
            notes: [
              {
                text: note,
                authorId: actor.id,
                createdAt: new Date().toISOString(),
              },
            ],
          };
      const collection = f.connection.model(Application.name).collection;
      const original = collection.updateOne.bind(collection);
      let entered: () => void, release: () => void;
      const reserved = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = jest
        .spyOn(collection, 'updateOne')
        .mockImplementation(async (...args: any[]) => {
          const result = await original(
            ...(args as Parameters<typeof original>),
          );
          if (
            String(args[0]._id) === id &&
            args[1]?.$set?.writeAttempt &&
            result.modifiedCount
          ) {
            entered();
            await resume;
          }
          return result;
        });
      const first = patch(id, action).then((r) => r);
      let second: Promise<any>;
      let ownerCheck: jest.SpyInstance;
      try {
        await Promise.race([
          reserved,
          first.then((response) => {
            throw new Error(
              'Editor completed before reservation: ' + response.status,
            );
          }),
        ]);
        const snapshot = (await raw(id)).writeAttempt;
        await writer['reconcileReceipts']();
        expect((await raw(id)).notes).toHaveLength(0);
        expect((await raw(id)).writeAttempt).toEqual(snapshot);
        if (keyed) {
          let observed: () => void;
          const checked = new Promise<void>((resolve) => {
            observed = resolve;
          });
          const originalCheck = editorExecution.editorOwnerStopped;
          let stopped: boolean;
          ownerCheck = jest
            .spyOn(editorExecution, 'editorOwnerStopped')
            .mockImplementation((attempt) => {
              const result = originalCheck(attempt);
              if (attempt.key === snapshot.key) {
                stopped = result;
                observed();
              }
              return result;
            });
          second = patch(id, action).then((r) => r);
          await Promise.race([
            checked,
            second.then((response) => {
              throw new Error(
                'Retry completed before owner check: ' + response.status,
              );
            }),
          ]);
          expect(stopped).toBe(false);
          expect((await raw(id)).writeAttempt).toEqual(snapshot);
          expect((await raw(id)).notes).toHaveLength(0);
        }
        release();
        expect((await first).status).toBe(200);
        if (second) expect((await second).status).toBe(200);
        await writer['saveApplication'](id, action, actor.id, snapshot);
        await writer['reconcileReceipts']();
        expect((await raw(id)).notes.map((n) => n.text)).toEqual([note]);
        expect((await raw(id)).writeAttempt).toBeUndefined();
      } finally {
        release();
        await first;
        if (second) await second;
        ownerCheck?.mockRestore();
        hold.mockRestore();
      }
    },
  );

  it('REV-003 two recovery callers fence one stopped keyless reservation', async () => {
    const id = await fresh();
    const action = {
      notes: [
        {
          text: 'Recovered once',
          authorId: actor.id,
          createdAt: new Date().toISOString(),
        },
      ],
    };
    const previous = await interruptReservation(id, action);
    await Promise.all([
      writer['saveApplication'](id, action, actor.id, previous),
      writer['saveApplication'](id, action, actor.id, previous),
    ]);
    expect((await raw(id)).notes.map((n) => n.text)).toEqual([
      'Recovered once',
    ]);
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });

  it('REV-003 stale sweep cannot claim a newer owner with the same key and visibility generation', async () => {
    const id = await fresh();
    const action = {
      note: 'Same operation, newer owner',
      operationId: randomUUID(),
    };
    const previous = await interruptReservation(id, action);
    // Simulate an earlier process with a reused PID: its recorded start predates
    // this process, so the current snapshot is recoverable but the old one is not.
    const next = {
      ...previous,
      owner: {
        ...previous.owner,
        token: randomUUID(),
        instance: randomUUID(),
        startedAt: new Date(0),
      },
    };
    await f.peer
      .collection('applications')
      .updateOne(
        { _id: new Types.ObjectId(id) },
        { $set: { writeAttempt: next } },
      );
    await writer['saveApplication'](id, action, actor.id, previous);
    expect((await raw(id)).writeAttempt).toEqual(next);
    expect((await raw(id)).notes).toHaveLength(0);
    await writer['reconcileReceipts']();
    expect((await raw(id)).notes.map((n) => n.text)).toEqual([action.note]);
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });

  it('REV-037 foreign editor reservation stays retryable and preserves both commands', async () => {
    const id = await fresh();
    const first = { note: 'Reserved note', operationId: randomUUID() };
    const second = { note: 'Waiting note', operationId: randomUUID() };
    await interruptReservation(id, first);
    const before = await raw(id);
    try {
      const busy = await patch(id, second).expect(409);
      expect(busy.body).toMatchObject({
        code: 'application_busy',
        retryable: true,
      });
      const blocked = await raw(id);
      expect(blocked.writeAttempt).toEqual(before.writeAttempt);
      expect(blocked.notes).toEqual(before.notes);
      expect(
        await f.connection.model('ApplicationEditorOperation').countDocuments({
          applicationId: id,
          operationId: second.operationId,
        }),
      ).toBe(0);
    } finally {
      await writer['reconcileReceipts']();
    }
    await patch(id, second).expect(200);
    await patch(id, first).expect(200);
    await patch(id, second).expect(200);
    expect((await raw(id)).notes.map((note) => note.text)).toEqual([
      first.note,
      second.note,
    ]);
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });

  it('REV-029 registration fence keeps the same editor key retryable until recovery', async () => {
    const id = await fresh();
    const action = { note: 'One fenced note', operationId: randomUUID() };
    await interruptReservation(id, action);
    const collection = f.peer.collection('applications');
    const fence = { key: 'synthetic-registration', generation: 1 };
    await collection.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: { registrationWrite: fence } },
    );
    const before = await raw(id);
    const busy = await patch(id, action).expect(409);
    expect(busy.body).toMatchObject({
      code: 'application_busy',
      retryable: true,
    });
    await writer['reconcileReceipts']();
    const blocked = await raw(id);
    expect(blocked.writeAttempt).toEqual(before.writeAttempt);
    expect(blocked.registrationWrite).toEqual(fence);
    expect(blocked.notes).toEqual(before.notes);
    await collection.updateOne(
      { _id: new Types.ObjectId(id), 'registrationWrite.key': fence.key },
      { $unset: { registrationWrite: 1 } },
    );
    await writer['reconcileReceipts']();
    await patch(id, action).expect(200);
    expect((await raw(id)).notes.map((note) => note.text)).toEqual([
      action.note,
    ]);
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });

  it('REV-030 terminal assignment 503 remains non-retryable under the same key', async () => {
    const id = await fresh();
    const action = { note: 'Rejected note', operationId: randomUUID() };
    await interruptReservation(id, action);
    const disabled = jest.spyOn(handoffs, 'planSave').mockImplementation(() => {
      applicationError(503, 'application_assignments_disabled');
    });
    try {
      const first = await patch(id, action).expect(503);
      expect(first.body).toMatchObject({
        code: 'application_assignments_disabled',
        retryable: false,
      });
    } finally {
      disabled.mockRestore();
    }
    const receipt = await f.connection
      .model('ApplicationEditorOperation')
      .findOne({ applicationId: id })
      .lean();
    expect(receipt).toMatchObject({
      operationId: action.operationId,
      errorCode: 'application_assignments_disabled',
      errorStatus: 503,
    });
    const replay = await patch(id, action).expect(503);
    expect(replay.body).toMatchObject({
      code: 'application_assignments_disabled',
      retryable: false,
    });
    await writer['reconcileReceipts']();
    expect((await raw(id)).notes).toHaveLength(0);
    expect((await raw(id)).writeAttempt).toBeUndefined();
    await patch(id, { ...action, operationId: randomUUID() }).expect(200);
    expect((await raw(id)).notes.map((note) => note.text)).toEqual([
      action.note,
    ]);
  });

  it('REV-003 legacy reservations without owner evidence are never restarted', async () => {
    const id = await fresh();
    const action = { note: 'Legacy reserved', operationId: randomUUID() };
    await interruptReservation(id, action);
    await f.peer
      .collection('applications')
      .updateOne(
        { _id: new Types.ObjectId(id) },
        { $unset: { 'writeAttempt.owner': 1 } },
      );
    const before = await raw(id);
    await writer['reconcileReceipts']();
    await patch(id, action).expect(409);
    expect((await raw(id)).writeAttempt).toEqual(before.writeAttempt);
    expect((await raw(id)).notes).toHaveLength(0);
    await f.peer
      .collection('applications')
      .deleteOne({ _id: new Types.ObjectId(id) });
  });

  it.each([false, true])(
    'REV-002 closing the target Event after reservation rejects and releases, keyed=%s',
    async (keyed) => {
      const id = await fresh('event_registration');
      const target = new Types.ObjectId();
      const event = await f.peer
        .collection('events')
        .findOne({ _id: f.eventId });
      await f.peer
        .collection('events')
        .insertOne({ ...event, _id: target, slug: String(target) });
      const action = {
        payload: { eventId: String(target) },
        ...(keyed ? { operationId: randomUUID() } : {}),
      };
      const registrations = f.module.get(EventRegistrationService);
      const original = registrations.edit.bind(registrations);
      const close = jest
        .spyOn(registrations, 'edit')
        .mockImplementation(async (...args) => {
          const result = await original(...args);
          if (String(args[0]._id) === id && args[4])
            await f.peer
              .collection('events')
              .updateOne(
                { _id: target },
                { $set: { 'registration.isOpen': false } },
              );
          return result;
        });
      try {
        await patch(id, action).expect(400);
      } finally {
        close.mockRestore();
      }
      expect((await raw(id)).payload.eventId).toBe(String(f.eventId));
      expect((await raw(id)).writeAttempt).toBeUndefined();
      if (keyed) {
        const receipt = await f.connection
          .model('ApplicationEditorOperation')
          .findOne({ applicationId: id })
          .lean();
        expect(receipt).toMatchObject({
          errorCode: 'application_command_invalid',
          errorStatus: 400,
        });
        await f.peer
          .collection('events')
          .updateOne(
            { _id: target },
            { $set: { 'registration.isOpen': true } },
          );
        await patch(id, action).expect(400);
      }
      await patch(id, { note: 'Unblocked', operationId: randomUUID() }).expect(
        200,
      );
      await writer['reconcileReceipts']();
      expect((await raw(id)).notes).toHaveLength(1);
    },
  );

  it('REV-002 recovery records a deactivated coordinator rejection before release', async () => {
    const id = await fresh();
    const coordinator = new Types.ObjectId();
    await f.peer.collection('users').insertOne({
      _id: coordinator,
      name: 'Synthetic coordinator',
      roles: ['editor'],
    });
    const action = {
      assignedTo: String(coordinator),
      coordinatorRevision: 0,
      operationId: randomUUID(),
    };
    await interruptReservation(id, action);
    await f.peer
      .collection('users')
      .updateOne({ _id: coordinator }, { $set: { roles: ['user'] } });
    await writer['reconcileReceipts']();
    expect((await raw(id)).writeAttempt).toBeUndefined();
    const receipt = await f.connection
      .model('ApplicationEditorOperation')
      .findOne({ applicationId: id })
      .lean();
    expect(receipt).toMatchObject({
      errorCode: 'coordinator_unavailable',
      errorStatus: 400,
      operationId: action.operationId,
    });
    await f.peer
      .collection('users')
      .updateOne({ _id: coordinator }, { $set: { roles: ['editor'] } });
    const replay = await patch(id, action).expect(400);
    expect(replay.body.code).toBe('coordinator_unavailable');
    expect((await raw(id)).assignedTo).toBeFalsy();
    await patch(id, { note: 'Unblocked', operationId: randomUUID() }).expect(
      200,
    );
  });

  it('REV-002 interrupted rejection publication cannot later apply the rejected coordinator command', async () => {
    const id = await fresh();
    const coordinator = new Types.ObjectId();
    await f.peer.collection('users').insertOne({
      _id: coordinator,
      name: 'Synthetic coordinator',
      roles: ['editor'],
    });
    const action = {
      assignedTo: String(coordinator),
      coordinatorRevision: 0,
      operationId: randomUUID(),
    };
    await interruptReservation(id, action);
    await f.peer
      .collection('users')
      .updateOne({ _id: coordinator }, { $set: { roles: ['user'] } });
    const collection = f.connection.model(
      'ApplicationEditorOperation',
    ).collection;
    const original = collection.findOneAndUpdate.bind(collection);
    const cut = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (args[1]?.$setOnInsert?.applicationId === id)
          throw new Error('Synthetic receipt publication failure');
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await writer['reconcileReceipts']();
    } finally {
      cut.mockRestore();
    }
    expect((await raw(id)).writeAttempt.rejection).toBe(
      'coordinator_unavailable',
    );
    expect((await raw(id)).writeAttempt.rejectionStatus).toBe(400);
    expect(await collection.findOne({ applicationId: id })).toBeNull();
    await f.peer
      .collection('users')
      .updateOne({ _id: coordinator }, { $set: { roles: ['editor'] } });
    const pending = (await raw(id)).writeAttempt;
    expect(pending.cleanup).toBe('reject');
    expect(pending.uncertain).toBeUndefined();
    expect((await patch(id, action).expect(400)).body.code).toBe(
      'coordinator_unavailable',
    );
    expect((await raw(id)).writeAttempt).toEqual(pending);
    expect(await collection.findOne({ applicationId: id })).toBeNull();
    // A sweep may already hold the pre-decision cursor row with the same
    // owner. Neither a stale replay nor a late failure may park this cleanup.
    const stale = { ...pending };
    delete stale.cleanup;
    delete stale.rejection;
    delete stale.rejectionStatus;
    await writer['saveApplication'](id, action, actor.id, stale);
    await writer['markWriteAttemptUncertain'](id, stale);
    expect((await raw(id)).writeAttempt).toEqual(pending);
    await writer['reconcileReceipts']();
    expect((await raw(id)).writeAttempt).toBeUndefined();
    expect((await raw(id)).assignedTo).toBeFalsy();
    expect(await collection.findOne({ applicationId: id })).toMatchObject({
      errorCode: 'coordinator_unavailable',
      errorStatus: 400,
    });
    const replay = await patch(id, action).expect(400);
    expect(replay.body.code).toBe('coordinator_unavailable');
  });

  it('REV-002 parks a pre-takeover receipt conflict without changing the winning receipt', async () => {
    const id = await fresh();
    const other = await fresh();
    const action = { operationId: randomUUID(), note: 'First application' };
    const previous = await interruptReservation(id, action);
    const winning = { ...action, note: 'Other application' };
    await patch(other, winning).expect(200);
    const receipts = f.connection.model(
      'ApplicationEditorOperation',
    ).collection;
    const receipt = await receipts.findOne({ applicationId: other });
    expect(receipt._id).toBe(previous.key);
    await writer['reconcileReceipts']();
    const parked = (await raw(id)).writeAttempt;
    expect(parked).toEqual({ ...previous, uncertain: true });
    await writer['reconcileReceipts']();
    expect((await raw(id)).writeAttempt).toEqual(parked);
    expect((await raw(id)).notes).toHaveLength(0);
    expect(await receipts.findOne({ applicationId: other })).toEqual(receipt);
    await patch(other, winning).expect(200);
    expect((await raw(other)).notes).toHaveLength(1);
  });

  it('REV-002 retries one failed receipt read before takeover on the next sweep', async () => {
    const id = await fresh();
    const action = {
      operationId: randomUUID(),
      note: 'Recovered after read failure',
    };
    const previous = await interruptReservation(id, action);
    const receipts = f.connection.model(
      'ApplicationEditorOperation',
    ).collection;
    const original = receipts.findOne.bind(receipts);
    let failures = 0;
    const fault = jest
      .spyOn(receipts, 'findOne')
      .mockImplementation(async (...args: any[]) => {
        if (args[0]._id === previous.key) {
          failures++;
          throw new mongo.MongoNetworkError('Synthetic receipt read failure');
        }
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await writer['reconcileReceipts']();
      expect(failures).toBe(1);
      expect((await raw(id)).writeAttempt).toEqual(previous);
      expect((await raw(id)).notes).toHaveLength(0);
    } finally {
      fault.mockRestore();
    }
    await writer['reconcileReceipts']();
    expect((await raw(id)).writeAttempt).toBeUndefined();
    await patch(id, action).expect(200);
    expect((await raw(id)).notes.map((n) => n.text)).toEqual([action.note]);
  });

  it.each(['stored-success', 'busy', 'persistent-busy', 'marker-failure'])(
    'REV-050 release failure preserves %s and retries only cleanup',
    async (mode) => {
      const id = await fresh();
      const action = quick(await read(id));
      const stored = mode === 'stored-success';
      const persistent = mode === 'persistent-busy';
      const markerFailure = mode === 'marker-failure';
      const collection = f.connection.model(Application.name).collection;
      const original = collection.updateOne.bind(collection);
      const save = collection.findOneAndUpdate.bind(collection);
      if (stored) {
        // A recovered reservation can encounter a receipt already completed.
        const attempt = await interruptReservation(id, action);
        await writer['reconcileReceipts']();
        await f.peer
          .collection('applications')
          .updateOne(
            { _id: new Types.ObjectId(id) },
            { $set: { writeAttempt: attempt } },
          );
      }
      let releases = 0;
      let saves = 0;
      const edit = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementation(async (...args: any[]) => {
          if (String(args[0]._id) === id && args[1]?.$set?.status) {
            saves++;
            throw new ConflictException({ code: 'application_busy' });
          }
          return save(...(args as Parameters<typeof save>));
        });
      const release = jest
        .spyOn(collection, 'updateOne')
        .mockImplementation(async (...args: any[]) => {
          if (
            markerFailure &&
            String(args[0]._id) === id &&
            args[1]?.$set?.['writeAttempt.cleanup'] &&
            !args[1].$set['writeAttempt.uncertain']
          )
            throw new Error('Synthetic cleanup marker failure');
          if (String(args[0]._id) === id && args[1]?.$unset?.writeAttempt) {
            releases++;
            if (persistent || releases === 1)
              throw new Error('Synthetic release failure');
          }
          return original(...(args as Parameters<typeof original>));
        });
      try {
        const status = stored ? 200 : 409;
        const response = await patch(id, action).expect(status);
        const pending = (await raw(id)).writeAttempt;
        expect(pending.cleanup).toBe('release');
        expect(pending.uncertain).toBe(markerFailure ? true : undefined);
        const replay = await patch(id, action).expect(status);
        if (stored) {
          expect(response.body.state).toBe('completed');
          expect(replay.body).toEqual(response.body);
        } else expect(replay.body.code).toBe('application_busy');
        await writer['reconcileReceipts']();
        await writer['reconcileReceipts']();
        expect(releases).toBe(markerFailure ? 1 : 2);
        expect(saves).toBe(stored ? 0 : 1);
        expect((await raw(id)).status).toBe(stored ? action.status : 'new');
        if (persistent || markerFailure) {
          expect((await raw(id)).writeAttempt).toEqual({
            ...pending,
            uncertain: true,
          });
          await resumeStoppedEditor(id);
        } else expect((await raw(id)).writeAttempt).toBeUndefined();
      } finally {
        release.mockRestore();
        edit.mockRestore();
      }
      await writer['reconcileReceipts']();
      expect((await raw(id)).writeAttempt).toBeUndefined();
      expect((await raw(id)).status).toBe(stored ? action.status : 'new');
      await patch(id, action).expect(200);
      expect((await raw(id)).status).toBe(action.status);
    },
  );

  it('a failed keyless PATCH permanently revokes pristine evidence at reservation', async () => {
    const id = await fresh();
    const before = await read(id);
    expect((await raw(id)).purgePristine).toBe(true);
    expect(before).not.toHaveProperty('purgePristine');
    const collection = f.connection.model(Application.name).collection;
    const original = collection.findOneAndUpdate.bind(collection);
    let reserved = false;
    const busy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (String(args[0]._id) === id && args[1]?.$set?.status) {
          const row = await raw(id);
          expect(row.writeAttempt.action).toBe('editor');
          expect(row.purgePristine).toBe(false);
          reserved = true;
          throw new ConflictException({ code: 'application_busy' });
        }
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await patch(id, { status: 'in_review' }).expect(409);
    } finally {
      busy.mockRestore();
    }
    expect(reserved).toBe(true);
    expect((await raw(id)).purgePristine).toBe(false);
    expect((await raw(id)).writeAttempt).toBeUndefined();
    expect((await raw(id)).status).toBe(before.status);
    expect((await read(id)).statusControl.version).toBe(
      before.statusControl.version,
    );
    await patch(id, { status: 'in_review' }).expect(200);
    expect((await raw(id)).purgePristine).toBe(false);
  });

  it('REV-002 temporary busy keeps the quick-status key retryable', async () => {
    const id = await fresh();
    const before = await read(id);
    const action = quick(before);
    const collection = f.connection.model(Application.name).collection;
    const original = collection.findOneAndUpdate.bind(collection);
    const busy = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (String(args[0]._id) === id && args[1]?.$set?.status)
          throw new ConflictException({ code: 'application_busy' });
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await patch(id, action).expect(409);
    } finally {
      busy.mockRestore();
    }
    expect((await raw(id)).writeAttempt).toBeUndefined();
    const receipt = await f.connection
      .model('ApplicationEditorOperation')
      .findOne({ applicationId: id })
      .lean();
    expect(receipt).toMatchObject({
      action: 'quick_status',
      operationId: action.operationId,
    });
    expect(receipt).not.toHaveProperty('errorCode');
    expect(receipt).not.toHaveProperty('result');
    await writer['reconcileReceipts']();
    expect((await raw(id)).status).toBe(before.status);
    expect((await patch(id, action).expect(200)).body.state).toBe('completed');
    expect((await raw(id)).status).toBe(action.status);
    expect((await raw(id)).writeAttempt).toBeUndefined();
  });

  it.each(['transport', 'validation', 'programming'])(
    'REV-002 %s failure blocks automatic retries until verified operator resume',
    async (kind) => {
      const id = await fresh();
      const action = quick(await read(id));
      const collection = f.connection.model(Application.name).collection;
      const original = collection.findOneAndUpdate.bind(collection);
      const failure =
        kind === 'transport'
          ? new mongo.MongoNetworkError('Synthetic network loss')
          : kind === 'validation'
          ? new mongo.MongoServerError({
              code: 121,
              message: 'Validation failed',
            })
          : new TypeError('Synthetic editor failure');
      const fault = jest
        .spyOn(collection, 'findOneAndUpdate')
        .mockImplementation(async (...args: any[]) => {
          if (String(args[0]._id) === id && args[1]?.$set?.status)
            throw failure;
          return original(...(args as Parameters<typeof original>));
        });
      try {
        await patch(id, action).expect(500);
      } finally {
        fault.mockRestore();
      }
      expect((await raw(id)).writeAttempt.uncertain).toBe(true);
      await writer['reconcileReceipts']();
      await patch(id, action).expect(409);
      expect((await raw(id)).status).toBe('new');
      expect((await raw(id)).writeAttempt.uncertain).toBe(true);
      expect(
        await f.connection
          .model('ApplicationEditorOperation')
          .findOne({ applicationId: id })
          .lean(),
      ).not.toHaveProperty('errorCode');
      await resumeStoppedEditor(id);
      expect((await raw(id)).status).toBe('new');
      await writer['reconcileReceipts']();
      expect((await raw(id)).writeAttempt).toBeUndefined();
      expect((await raw(id)).status).toBe(action.status);
      expect((await patch(id, action).expect(200)).body.state).toBe(
        'completed',
      );
    },
  );

  it('REV-002 a stale failing owner cannot release another token or generation', async () => {
    const id = await fresh();
    const action = quick(await read(id));
    const collection = f.connection.model(Application.name).collection;
    const original = collection.findOneAndUpdate.bind(collection);
    let replacement: any;
    const race = jest
      .spyOn(collection, 'findOneAndUpdate')
      .mockImplementation(async (...args: any[]) => {
        if (String(args[0]._id) === id && args[1]?.$set?.status) {
          const row = await raw(id);
          replacement = {
            ...row.writeAttempt,
            generation: row.writeAttempt.generation + 1,
            owner: { ...row.writeAttempt.owner, token: randomUUID() },
          };
          await f.peer
            .collection('applications')
            .updateOne(
              { _id: row._id },
              { $set: { writeAttempt: replacement } },
            );
          throw new ConflictException({ code: 'application_version_conflict' });
        }
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await patch(id, action).expect(409);
    } finally {
      race.mockRestore();
    }
    expect((await raw(id)).writeAttempt).toEqual(replacement);
    expect(
      await f.connection
        .model('ApplicationEditorOperation')
        .findOne({ applicationId: id })
        .lean(),
    ).not.toHaveProperty('errorCode');
    await f.peer
      .collection('applications')
      .deleteOne({ _id: new Types.ObjectId(id) });
  });

  it('REV-004 confirmation, editor and notification failures are isolated per row without logging personal data', async () => {
    const badConfirm = await fresh(),
      goodConfirm = await fresh();
    for (const id of [badConfirm, goodConfirm])
      await f.peer
        .collection('applications')
        .updateOne(
          { _id: new Types.ObjectId(id) },
          { $set: { activeSave: 'synthetic:' + id } },
        );
    const badEdit = await fresh(),
      goodEdit = await fresh();
    await interruptReservation(badEdit, {
      note: 'Bad synthetic',
      operationId: randomUUID(),
    });
    await interruptReservation(goodEdit, {
      note: 'Good synthetic',
      operationId: randomUUID(),
    });
    const badNotice = await fresh(),
      goodNotice = await fresh();
    for (const id of [badNotice, goodNotice])
      await f.peer
        .collection('applications')
        .updateOne(
          { _id: new Types.ObjectId(id) },
          { $set: { 'initialNotification.state': 'pending' } },
        );
    const seen: string[] = [];
    const confirm = jest
      .spyOn(writer as any, 'confirmSave')
      .mockImplementation(async (row: any) => {
        if (String(row._id) === badConfirm)
          throw new Error('PRIVATE_SYNTHETIC');
        seen.push(String(row._id));
      });
    const prepare = writer['prepareEdit'].bind(writer);
    const edit = jest
      .spyOn(writer as any, 'prepareEdit')
      .mockImplementation(async (row: any, cmd: any) => {
        if (String(row._id) === badEdit) throw new Error('PRIVATE_SYNTHETIC');
        return prepare(row, cmd);
      });
    const notification = jest
      .spyOn(notificationRecovery, 'initializeApplicationNotification')
      .mockImplementation(async (_db, id) => {
        if (String(id) === badNotice)
          throw new ConflictException({
            code: 'application_operation_conflict',
            message: 'PRIVATE_SYNTHETIC',
          });
        seen.push(String(id));
      });
    const log = jest
      .spyOn(writer['logger'], 'warn')
      .mockImplementation(() => undefined);
    try {
      await expect(writer['reconcileReceipts']()).resolves.toBeUndefined();
      expect(seen).toEqual(expect.arrayContaining([goodConfirm, goodNotice]));
      expect((await raw(goodEdit)).notes.map((n) => n.text)).toEqual([
        'Good synthetic',
      ]);
      expect(log.mock.calls).toHaveLength(3);
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_SYNTHETIC');
    } finally {
      confirm.mockRestore();
      edit.mockRestore();
      notification.mockRestore();
      log.mockRestore();
      await f.peer.collection('applications').deleteMany({
        _id: {
          $in: [
            badConfirm,
            goodConfirm,
            badEdit,
            goodEdit,
            badNotice,
            goodNotice,
          ].map((id) => new Types.ObjectId(id)),
        },
      });
    }
  });

  it('REV-026 восстанавливает после первых 100 недоступных строк каждого прохода без повтора команды', async () => {
    const id = await fresh();
    const action = {
      note: 'Восстановлено один раз',
      operationId: randomUUID(),
    };
    const attempt = await interruptReservation(id, action);
    const confirmationId = await fresh();
    const confirmationAction = {
      note: 'Квитанция после сотни',
      operationId: randomUUID(),
    };
    const cutConfirmation = jest
      .spyOn(writer as any, 'confirmSave')
      .mockRejectedValueOnce(new Error('Прервано до квитанции'));
    try {
      await patch(confirmationId, confirmationAction).expect(500);
    } finally {
      cutConfirmation.mockRestore();
    }
    expect((await raw(confirmationId)).activeSave).toBeTruthy();
    const template = await raw(id);
    const blockerExecution = editorExecution.startEditorExecution();
    const blockers = Array.from({ length: 100 }, (_, i) => ({
      ...template,
      _id: new Types.ObjectId((i + 1).toString(16).padStart(24, '0')),
      writeAttempt: {
        ...attempt,
        uncertain: false,
        owner: blockerExecution.owner,
      },
    }));
    const confirmations = Array.from({ length: 100 }, (_, i) => ({
      ...template,
      _id: new Types.ObjectId((i + 101).toString(16).padStart(24, '0')),
      writeAttempt: undefined,
      activeSave: 'недоступная-квитанция-' + i,
    }));
    const all = [...blockers, ...confirmations];
    const collection = f.peer.collection('applications');
    const warning = jest
      .spyOn(writer['logger'], 'warn')
      .mockImplementation(() => undefined);
    try {
      await collection.insertMany(all);
      await writer['reconcileReceipts']();
      const confirmed = await raw(confirmationId);
      expect(confirmed.activeSave).toBeUndefined();
      expect(confirmed.notes.map((note) => note.text)).toEqual([
        confirmationAction.note,
      ]);
      await patch(confirmationId, confirmationAction).expect(200);
      expect((await raw(confirmationId)).notes).toEqual(confirmed.notes);
      const after = await raw(id);
      expect(after.writeAttempt).toBeUndefined();
      expect(after.notes.map((note) => note.text)).toEqual([action.note]);
      expect(
        await collection.countDocuments({
          _id: { $in: blockers.map((row) => row._id) },
          'writeAttempt.uncertain': { $ne: true },
          'writeAttempt.owner.token': blockerExecution.owner.token,
        }),
      ).toBe(100);
      await writer['reconcileReceipts']();
      expect((await raw(id)).notes).toEqual(after.notes);
      expect((await raw(id)).updatedAt).toEqual(after.updatedAt);
      await patch(id, action).expect(200);
      expect((await raw(id)).notes).toEqual(after.notes);
    } finally {
      blockerExecution.finish();
      warning.mockRestore();
      await collection.deleteMany({
        _id: {
          $in: [
            ...all.map((row) => row._id),
            new Types.ObjectId(id),
            new Types.ObjectId(confirmationId),
          ],
        },
      });
    }
  });

  it('REV-004 failed startup sweep still installs background recovery', async () => {
    let tick: () => void;
    const recovered = new Promise<void>((resolve) => {
      tick = resolve;
    });
    const sweep = jest
      .spyOn(writer as any, 'reconcileReceipts')
      .mockRejectedValueOnce(new Error('PRIVATE_SYNTHETIC'))
      .mockImplementation(async () => tick());
    const log = jest
      .spyOn(writer['logger'], 'warn')
      .mockImplementation(() => undefined);
    try {
      await expect(writer.onApplicationBootstrap()).resolves.toBeUndefined();
      await recovered;
      expect(sweep).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith('application_recovery_scan_failed');
    } finally {
      await writer.onApplicationShutdown();
      sweep.mockRestore();
      log.mockRestore();
    }
  });
});
