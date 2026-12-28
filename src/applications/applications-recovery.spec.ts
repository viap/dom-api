import * as deliveryLifecycle from '@/applications/application-delivery-lifecycle';
import { Error as MongooseError, Mongoose, mongo, Types } from 'mongoose';
import { commandDigest } from '@/applications/application-editor';
import { ApplicationsService } from '@/applications/applications.service';
import {
  Application,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  editorOwnerStopped,
  startEditorExecution,
} from '@/applications/application-write-attempt';
import { EventRegistrationService } from '@/events/event-registration.service';
import { applicationError } from '@/applications/application-inbox-policy';

describe('REV-019/021/026: восстановление редактора', () => {
  it('R34 перечитывает передачу после проигранного CAS обычного архивирования', async () => {
    const service: any = Object.create(ApplicationsService.prototype);
    const id = String(new Types.ObjectId());
    const row: any = {
      _id: id,
      status: 'new',
      editRevision: 0,
      notes: [],
      handoff: { state: 'scheduled', revision: 1 },
    };
    const query = (read) => ({ lean: () => ({ exec: async () => read() }) });
    let raced = false;
    service.applicationModel = {
      findById: jest.fn(() => query(() => ({ ...row }))),
      updateOne: jest.fn((_filter, update) => ({
        exec: async () => {
          if (!update.$set?.writeAttempt) return { modifiedCount: 0 };
          if (!raced) {
            raced = true;
            row.status = 'in_review';
            row.editRevision = 1;
            row.handoff = { state: 'awaiting', revision: 2 };
            return { modifiedCount: 0 };
          }
          row.writeAttempt = update.$set.writeAttempt;
          return { modifiedCount: 1 };
        },
      })),
      findOneAndUpdate: jest.fn((filter, update) =>
        query(() => {
          expect(filter.editRevision).toBe(1);
          expect(filter['writeAttempt.key']).toBe(row.writeAttempt.key);
          Object.assign(row, update.$set);
          delete row.writeAttempt;
          return { ...row };
        }),
      ),
    };
    service.prepareEdit = async (_row, command) => ({
      $set: { status: command.status },
    });
    service.adminProjection = async (rows) => rows;
    service.handoffs = {
      planSave: jest.fn(async (current) => ({
        handoff: {
          state: current.handoff.state === 'awaiting' ? 'revoked' : 'cancelled',
          revision: current.handoff.revision + 1,
        },
      })),
    };
    await expect(
      service.update(id, { status: 'archived' }),
    ).resolves.toMatchObject({
      status: 'archived',
      handoff: { state: 'revoked', revision: 3 },
    });
    expect(service.applicationModel.findById).toHaveBeenCalledTimes(2);
    expect(
      service.handoffs.planSave.mock.calls.map(
        ([current]) => current.handoff.state,
      ),
    ).toEqual(['scheduled', 'awaiting']);
    expect(service.applicationModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it.each(['editor', 'quick_status'])(
    'сохраняет activeSave до записи квитанции %s и восстанавливает тот же результат',
    async (action) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const row = {
        _id: new Types.ObjectId(),
        activeSave: 'editor-save-key',
        updatedAt: new Date(),
      };
      const card = { _id: String(row._id), status: 'archived' };
      const operation: any = { action, operationId: 'save-once' };
      const query = (read) => ({ lean: () => ({ exec: async () => read() }) });
      const failure = new Error('Receipt write unavailable');
      service.adminProjection = jest.fn(async () => [card]);
      service.operations = {
        findOne: jest.fn(() => query(() => operation)),
        findOneAndUpdate: jest
          .fn((_filter, update) =>
            query(() => {
              if (operation.result) return null;
              operation.result = update.$set.result;
              return operation;
            }),
          )
          .mockImplementationOnce(() =>
            query(() => {
              throw failure;
            }),
          ),
      };
      service.applicationModel = {
        updateOne: jest.fn(() => ({
          exec: async () => ({ modifiedCount: 1 }),
        })),
      };
      await expect(service.confirmSave(row)).rejects.toBe(failure);
      expect(service.applicationModel.updateOne).not.toHaveBeenCalled();
      const expected =
        action === 'editor'
          ? card
          : {
              operationId: 'save-once',
              applicationId: String(row._id),
              action: 'quick_status',
              state: 'completed',
            };
      await expect(service.confirmSave(row)).resolves.toEqual(expected);
      expect(service.applicationModel.updateOne).toHaveBeenCalledWith(
        { _id: row._id, activeSave: row.activeSave, reservation: null },
        {
          $unset: { activeSave: 1 },
          $inc: { editRevision: 1 },
          $set: { updatedAt: row.updatedAt },
        },
        { timestamps: false },
      );
      service.adminProjection.mockResolvedValue([
        { ...card, status: 'accepted' },
      ]);
      await expect(service.confirmSave(row)).resolves.toEqual(expected);
    },
  );

  it.each(['reject', 'release'] as const)(
    'REV-050 stale sweep skips %s recorded under the same key, generation and token',
    async (cleanup) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId());
      const actorId = String(new Types.ObjectId());
      const command = { operationId: 'stale-sweep', note: 'Do not reapply' };
      const execution = startEditorExecution();
      const stale = {
        key: commandDigest([actorId, command.operationId]),
        actorId,
        command,
        owner: execution.owner,
        phase: 'reserved',
        generation: 0,
        fingerprint: commandDigest({ applicationId: id, command }),
      };
      const latest = {
        ...stale,
        cleanup,
        ...(cleanup === 'reject'
          ? { rejection: 'coordinator_unavailable', rejectionStatus: 400 }
          : {}),
      };
      execution.finish();
      const query = (value: unknown) => ({
        lean: () => ({ exec: async () => value }),
      });
      service.applicationModel = {
        findById: jest.fn(() => query({ _id: id, writeAttempt: latest })),
        updateOne: jest.fn(),
      };
      service.operations = {
        findOne: jest.fn(() =>
          query({
            applicationId: id,
            action: 'editor',
            fingerprint: stale.fingerprint,
            errorCode: 'coordinator_unavailable',
            errorStatus: 400,
          }),
        ),
      };
      await expect(
        service.saveApplication(id, command, actorId, stale),
      ).resolves.toBeUndefined();
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(1);
      expect(service.applicationModel.updateOne).not.toHaveBeenCalled();
      expect(service.operations.findOne).not.toHaveBeenCalled();
    },
  );

  it.each([
    'request-validation',
    'request-programming',
    'request-transport',
    'recovery-validation',
    'recovery-legacy-notes',
    'recovery-read',
    'recovery-read-transport',
    'recovery-receipt-conflict',
    'recovery-busy',
    'recovery-rejection-receipt',
    'recovery-success',
    'recovery-new-owner',
    'recovery-new-generation',
  ])('REV-002 ограничивает повтор без доказанного исхода: %s', async (mode) => {
    const service: any = Object.create(ApplicationsService.prototype);
    const id = String(new Types.ObjectId());
    const actorId = String(new Types.ObjectId());
    const command = {
      operationId: 'recovery-regression',
      ...(mode === 'recovery-legacy-notes'
        ? { notes: [{ text: 'Existing note' }, { text: 'Test note' }] }
        : { note: 'Test note' }),
    };
    const key = commandDigest([actorId, command.operationId]);
    const fingerprint = commandDigest({ applicationId: id, command });
    const row: any = { _id: id, status: 'new', notes: [], payload: {} };
    // Exercise the actual note comparison on damaged historical BSON, without
    // mocking a throw: noteToAppend reads .text on the null entry after takeover.
    if (mode === 'recovery-legacy-notes') row.notes = [null];
    const recovered = mode.startsWith('recovery');
    if (recovered) {
      const execution = startEditorExecution();
      execution.finish();
      row.writeAttempt = {
        key,
        fingerprint,
        command,
        actorId,
        action: 'editor',
        phase: 'reserved',
        generation: 0,
        owner: execution.owner,
      };
      expect(editorOwnerStopped(row.writeAttempt)).toBe(true);
    }
    const originalOwner = row.writeAttempt?.owner;
    const failure = mode.includes('validation')
      ? new MongooseError.ValidationError()
      : mode.includes('transport')
      ? new mongo.MongoNetworkError('Test transport failure')
      : new TypeError('Test deterministic failure');
    const query = (read) => ({ lean: () => ({ exec: async () => read() }) });
    const snapshot = () => ({
      ...row,
      ...(row.writeAttempt ? { writeAttempt: { ...row.writeAttempt } } : {}),
    });
    service.applicationModel = {
      findById: jest.fn(() => query(snapshot)),
      updateOne: jest.fn((filter, update) => ({
        exec: async () => {
          for (const field of ['phase', 'key', 'generation', 'owner.token']) {
            const expected = filter['writeAttempt.' + field];
            const actual =
              field === 'owner.token'
                ? row.writeAttempt?.owner?.token
                : row.writeAttempt?.[field];
            if (expected !== undefined && expected !== actual)
              return { matchedCount: 0, modifiedCount: 0 };
          }
          if (filter['writeAttempt.uncertain'] && row.writeAttempt?.uncertain)
            return { matchedCount: 0, modifiedCount: 0 };
          for (const [path, value] of Object.entries(update.$set ?? {})) {
            if (path.startsWith('writeAttempt.'))
              row.writeAttempt[path.slice('writeAttempt.'.length)] = value;
            else row[path] = value;
          }
          if (update.$unset?.writeAttempt) delete row.writeAttempt;
          return { matchedCount: 1, modifiedCount: 1 };
        },
      })),
      findOneAndUpdate: jest.fn(() =>
        query(() => {
          delete row.writeAttempt;
          return snapshot();
        }),
      ),
      find: jest.fn((filter) => ({
        sort: () => ({
          lean: () => ({
            cursor: () => ({
              async *[Symbol.asyncIterator]() {
                if (
                  filter['writeAttempt.phase'] === 'reserved' &&
                  row.writeAttempt &&
                  !row.writeAttempt.uncertain
                )
                  yield snapshot();
              },
              close: jest.fn(async () => undefined),
            }),
          }),
        }),
      })),
    };
    let firstRead = true;
    service.operations = {
      findOne: jest.fn(() =>
        query(() => {
          if (mode === 'recovery-read') throw failure;
          if (mode === 'recovery-receipt-conflict')
            return { fingerprint: 'other' };
          if (firstRead) {
            firstRead = false;
            if (mode === 'recovery-read-transport') throw failure;
            if (mode === 'recovery-busy')
              applicationError(409, 'application_busy');
          }
          return null;
        }),
      ),
      findOneAndUpdate: jest.fn(() =>
        query(() => {
          if (
            [
              'recovery-success',
              'recovery-read-transport',
              'recovery-busy',
            ].includes(mode)
          )
            return { fingerprint };
          if (mode === 'recovery-new-owner')
            row.writeAttempt.owner = {
              ...row.writeAttempt.owner,
              token: 'new-owner',
            };
          if (mode === 'recovery-new-generation') row.writeAttempt.generation++;
          throw failure;
        }),
      ),
      updateOne: jest.fn(),
    };
    service.prepareEdit = async () => ({ $set: {} });
    service.handoffs = {
      planSave: jest.fn(async () => {
        if (mode === 'recovery-rejection-receipt')
          applicationError(503, 'application_assignments_disabled');
        return {};
      }),
    };
    service.confirmSave = jest.fn(async () => ({ saved: true }));
    service.logger = { warn: jest.fn() };

    if (recovered) await service.reconcileReceipts();
    else
      await expect(service.update(id, command, actorId)).rejects.toBe(failure);

    if (
      ['recovery-read', 'recovery-read-transport', 'recovery-busy'].includes(
        mode,
      )
    ) {
      expect(row.writeAttempt.owner).toEqual(originalOwner);
      expect(service.applicationModel.updateOne).not.toHaveBeenCalled();
      expect(service.operations.findOneAndUpdate).not.toHaveBeenCalled();
      await service.reconcileReceipts();
    }
    if (
      ['recovery-success', 'recovery-read-transport', 'recovery-busy'].includes(
        mode,
      )
    ) {
      expect(row.writeAttempt).toBeUndefined();
      expect(service.confirmSave).toHaveBeenCalledTimes(1);
      return;
    }
    if (mode === 'recovery-rejection-receipt') {
      expect(row.writeAttempt.cleanup).toBe('reject');
      expect(row.writeAttempt.uncertain).toBeUndefined();
      await service.reconcileReceipts();
      expect(service.handoffs.planSave).toHaveBeenCalledTimes(1);
      expect(service.operations.findOneAndUpdate).toHaveBeenCalledTimes(2);
    }
    const mark = service.applicationModel.updateOne.mock.calls.find(
      ([, update]) => update.$set?.['writeAttempt.uncertain'],
    );
    expect(mark).toMatchObject([
      {
        _id: id,
        'writeAttempt.phase': 'reserved',
        'writeAttempt.key': key,
        'writeAttempt.generation': 0,
        'writeAttempt.owner.token': expect.any(String),
      },
      { $set: { 'writeAttempt.uncertain': true } },
      { timestamps: false },
    ]);
    if (mode === 'recovery-new-owner') {
      expect(row.writeAttempt.uncertain).toBeUndefined();
      expect(row.writeAttempt.owner.token).toBe('new-owner');
      expect(mark[0]['writeAttempt.owner.token']).not.toBe('new-owner');
      return;
    }
    if (mode === 'recovery-new-generation') {
      expect(row.writeAttempt.uncertain).toBeUndefined();
      expect(row.writeAttempt.generation).toBe(1);
      return;
    }
    if (mode === 'recovery-legacy-notes') {
      expect(service.handoffs.planSave).not.toHaveBeenCalled();
      expect(service.operations.findOneAndUpdate).not.toHaveBeenCalled();
    }
    expect(row.writeAttempt).toMatchObject({
      key,
      generation: 0,
      uncertain: true,
    });
    expect(editorOwnerStopped(row.writeAttempt)).toBe(false);
    if (mode === 'recovery-read' || mode === 'recovery-receipt-conflict')
      expect(row.writeAttempt.owner.token).toBe(originalOwner.token);
    else if (recovered)
      expect(row.writeAttempt.owner.token).not.toBe(originalOwner.token);
    if (mode === 'recovery-rejection-receipt')
      expect(row.writeAttempt).toMatchObject({
        rejection: 'application_assignments_disabled',
        rejectionStatus: 503,
      });
    else expect(row.writeAttempt.rejection).toBeUndefined();
    expect(service.applicationModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(service.operations.updateOne).not.toHaveBeenCalled();
    const calls = service.operations.findOneAndUpdate.mock.calls.length;
    const reads = service.operations.findOne.mock.calls.length;
    const warnings = service.logger.warn.mock.calls.length;
    for (let repeat = 0; repeat < 3; repeat++)
      await service.reconcileReceipts();
    expect(service.operations.findOneAndUpdate).toHaveBeenCalledTimes(calls);
    expect(service.operations.findOne).toHaveBeenCalledTimes(reads);
    expect(service.logger.warn).toHaveBeenCalledTimes(warnings);
    // The existing operator protocol clears only uncertainty after evidence.
    // A still-broken command must park again, keeping the same command identity.
    delete row.writeAttempt.uncertain;
    await service.reconcileReceipts();
    if (mode === 'recovery-read') await service.reconcileReceipts();
    expect(row.writeAttempt).toMatchObject({
      key,
      generation: 0,
      uncertain: true,
    });
  });

  it.each(['editor', 'keyless', 'quick'])(
    'REV-037 чужой writeAttempt до конца ожидания: %s возвращает retryable busy',
    async (mode) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId());
      const actorId = String(new Types.ObjectId());
      const row = { _id: id, writeAttempt: { key: 'foreign' } };
      const query = (value) => ({ lean: () => ({ exec: async () => value }) });
      service.applicationModel = {
        findById: jest.fn(() => query(row)),
        updateOne: jest.fn(),
      };
      service.operations = { findOne: jest.fn(() => query(null)) };
      service.handoffs = { planSave: jest.fn() };
      await expect(
        service.saveApplication(
          id,
          mode === 'keyless'
            ? {}
            : {
                operationId: 'waiting',
                ...(mode === 'quick' ? { mode: 'quick_status' } : {}),
              },
          actorId,
        ),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'application_busy', retryable: true },
      });
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(
        mode === 'quick' ? 1 : 25,
      );
      expect(service.applicationModel.updateOne).not.toHaveBeenCalled();
      expect(service.handoffs.planSave).not.toHaveBeenCalled();
      expect(row.writeAttempt).toEqual({ key: 'foreign' });
    },
  );

  it.each(['visibility', 'snapshot'])(
    'REV-037 после освобождения чужого резерва сохраняется конфликт %s',
    async (conflict) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId());
      const row = { _id: id };
      const query = (value) => ({ lean: () => ({ exec: async () => value }) });
      service.applicationModel = {
        findById: jest
          .fn(() =>
            query({
              ...row,
              ...(conflict === 'visibility' ? { visibilityRevision: 1 } : {}),
            }),
          )
          .mockImplementationOnce(() =>
            query({ ...row, writeAttempt: { key: 'foreign' } }),
          ),
        updateOne: jest.fn(() => ({
          exec: async () => ({ modifiedCount: 0 }),
        })),
      };
      service.prepareEdit = async () => ({ $set: {} });
      service.handoffs = { planSave: jest.fn(async () => ({})) };
      await expect(service.update(id, {})).rejects.toMatchObject({
        status: 409,
        response: {
          code:
            conflict === 'visibility'
              ? 'application_version_conflict'
              : 'application_changed',
        },
      });
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(
        conflict === 'visibility' ? 2 : 25,
      );
    },
  );

  it.each(['registrationWrite', 'activeSave', 'reservation'])(
    'REV-029 повтор ключа при %s возвращает busy без горячего цикла',
    async (blocker) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId());
      const actorId = String(new Types.ObjectId());
      const command = { operationId: 'same-key', note: 'Одна заметка' };
      const execution = startEditorExecution();
      execution.finish();
      const row = {
        _id: id,
        [blocker]: { key: 'blocked' },
        writeAttempt: {
          key: commandDigest([actorId, command.operationId]),
          fingerprint: commandDigest({ applicationId: id, command }),
          owner: execution.owner,
          phase: 'reserved',
          generation: 0,
        },
      };
      const query = (value) => ({ lean: () => ({ exec: async () => value }) });
      service.applicationModel = {
        findById: jest.fn(() => query(row)),
        updateOne: jest.fn(),
      };
      service.operations = { findOne: jest.fn(() => query(null)) };
      await expect(service.update(id, command, actorId)).rejects.toMatchObject({
        status: 409,
        response: { code: 'application_busy', retryable: true },
      });
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(1);
      expect(service.applicationModel.updateOne).not.toHaveBeenCalled();
      expect(row.writeAttempt.owner).toBe(execution.owner);
    },
  );

  it('REV-029 проигранный takeover CAS делает паузу перед повторным чтением', async () => {
    const service: any = Object.create(ApplicationsService.prototype);
    const id = String(new Types.ObjectId());
    const actorId = String(new Types.ObjectId());
    const command = { operationId: 'race', note: 'Одна заметка' };
    const execution = startEditorExecution();
    execution.finish();
    const row: any = {
      _id: id,
      writeAttempt: {
        key: commandDigest([actorId, command.operationId]),
        fingerprint: commandDigest({ applicationId: id, command }),
        owner: execution.owner,
        phase: 'reserved',
        generation: 0,
      },
    };
    const query = (value) => ({ lean: () => ({ exec: async () => value }) });
    service.applicationModel = {
      findById: jest.fn(() => query(row)),
      updateOne: jest.fn(() => ({
        exec: async () => {
          row.registrationWrite = { key: 'raced' };
          return { matchedCount: 0 };
        },
      })),
    };
    service.operations = { findOne: () => query(null) };
    jest.useFakeTimers();
    try {
      const result = expect(
        service.update(id, command, actorId),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'application_busy', retryable: true },
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(service.applicationModel.updateOne).toHaveBeenCalledTimes(1);
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(20);
      await result;
      expect(service.applicationModel.findById).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['first', 'receipt', 'rejection'])(
    'REV-030 disabled assignments: %s сохраняет 503 и запрещает повтор ключа',
    async (phase) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId());
      const actorId = String(new Types.ObjectId());
      const command = { operationId: 'disabled', note: 'Заметка' };
      const fingerprint = commandDigest({ applicationId: id, command });
      const execution = startEditorExecution();
      execution.finish();
      const row: any = { _id: id };
      // First rejection of an admitted command, before its outcome is recorded.
      if (phase !== 'receipt')
        row.writeAttempt = {
          key: commandDigest([actorId, command.operationId]),
          fingerprint,
          owner: execution.owner,
          generation: 0,
          ...(phase === 'rejection'
            ? {
                rejection: 'application_assignments_disabled',
                rejectionStatus: 503,
              }
            : {}),
        };
      const query = (value) => ({ lean: () => ({ exec: async () => value }) });
      service.applicationModel = {
        findById: () => query(row),
        updateOne: () => ({ exec: async () => ({ matchedCount: 1 }) }),
      };
      service.operations = {
        findOne: () =>
          query(
            phase === 'receipt'
              ? {
                  applicationId: id,
                  action: 'editor',
                  fingerprint,
                  errorCode: 'application_assignments_disabled',
                  errorStatus: 503,
                }
              : null,
          ),
      };
      service.prepareEdit = async () => ({ $set: {} });
      service.handoffs = {
        planSave: jest.fn(() =>
          applicationError(503, 'application_assignments_disabled'),
        ),
      };
      service.rejectWriteAttempt = jest.fn(
        async (_id, _attempt, code, status) => {
          row.writeAttempt.rejection = code;
          row.writeAttempt.rejectionStatus = status;
        },
      );
      for (let repeat = 0; repeat < 2; repeat++)
        await expect(
          service.update(id, command, actorId),
        ).rejects.toMatchObject({
          status: 503,
          response: {
            statusCode: 503,
            code: 'application_assignments_disabled',
            retryable: false,
          },
        });
      if (phase === 'first') {
        expect(service.rejectWriteAttempt).toHaveBeenCalledWith(
          id,
          expect.any(Object),
          'application_assignments_disabled',
          503,
        );
        expect(row.writeAttempt).toMatchObject({
          rejection: 'application_assignments_disabled',
          rejectionStatus: 503,
        });
        expect(service.handoffs.planSave).toHaveBeenCalledTimes(1);
      } else expect(service.handoffs.planSave).not.toHaveBeenCalled();
    },
  );

  it.each([ApplicationsService, EventRegistrationService])(
    '%p дожидается прохода до закрытия Mongo, повторный shutdown безопасен',
    async (Service) => {
      const service: any = Object.create(Service.prototype);
      let finish: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      service.receiptSweep = service.sweep = pending;
      const timer = setInterval(() => undefined, 10000);
      service.receiptTimer = service.timer = timer;
      let drained = false;
      try {
        const closing = service.beforeApplicationShutdown().then(() => {
          drained = true;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(drained).toBe(false);
        finish();
        await closing;
        await service.onApplicationShutdown();
        expect(drained).toBe(true);
        expect((timer as any)._destroyed).toBe(true);
      } finally {
        clearInterval(timer);
        finish();
        await service.onApplicationShutdown();
      }
    },
  );

  it.each(['507f1f77bcf86cd799439033', 'старый-невалидный-id'])(
    'Mongoose сохраняет BSON снимок без CastError: %s',
    (entityId) => {
      const service = Object.create(ApplicationsService.prototype);
      const model = new Mongoose().model(Application.name, applicationSchema);
      const row: any = {
        source: {
          utm: { z: '$legacy', a: 'first' },
          entityId,
          entityType: 'event',
        },
        applicant: { contacts: [], name: 'Старое имя' },
        notes: [{ createdAt: '2020-01-01', text: 'Заметка' }],
        payload: { z: 1, a: 2 },
      };
      const snapshot = service['saveSnapshot'](row);
      const before = mongo.BSON.serialize(snapshot);
      const query = model.findOneAndUpdate(snapshot, {
        $set: { status: 'archived' },
      });
      const cast = query.cast(model);
      expect(mongo.BSON.serialize(cast)).toEqual(before);
      expect(cast.$expr.$and).toContainEqual({
        $eq: [{ $ifNull: ['$source', null] }, { $literal: row.source }],
      });
    },
  );

  it('проходит 100 недоступных квитанций и 100 неизвестных владельцев, закрывает курсоры', async () => {
    const service: any = Object.create(ApplicationsService.prototype);
    const execution = startEditorExecution();
    execution.finish();
    const attempt = {
      owner: execution.owner,
      phase: 'reserved',
      command: {},
      actorId: 'actor',
    };
    const good = { _id: new Types.ObjectId(), writeAttempt: attempt };
    const batches = [
      [...Array.from({ length: 100 }, () => ({ bad: true })), good],
      [
        ...Array.from({ length: 100 }, () => ({
          writeAttempt: { ...attempt, uncertain: true },
        })),
        good,
      ],
      [
        ...Array.from({ length: 100 }, () => ({ _id: new Types.ObjectId() })),
        good,
      ],
    ];
    const cursors = batches.map((rows) => ({
      async *[Symbol.asyncIterator]() {
        yield* rows;
      },
      close: jest.fn(async () => undefined),
    }));
    let n = 0;
    service.applicationModel = {
      db: { db: {} },
      find: jest.fn(() => ({
        sort: () => ({
          lean: () => ({
            cursor: (options) => {
              expect(options).toEqual({ batchSize: 100 });
              return cursors[n++];
            },
          }),
        }),
      })),
    };
    service.logger = { warn: jest.fn() };
    service.confirmSave = jest.fn(async (row) => {
      if (row.bad) throw new Error('Недоступно');
    });
    service.saveApplication = jest.fn(async () => undefined);
    const notifications = jest
      .spyOn(deliveryLifecycle, 'initializeApplicationNotification')
      .mockImplementation(async (_db, id) => {
        if (id !== good._id) throw new Error('Уведомление недоступно');
      });
    try {
      await service.reconcileReceipts();
      expect(notifications).toHaveBeenCalledTimes(101);
    } finally {
      notifications.mockRestore();
    }
    expect(service.confirmSave).toHaveBeenCalledTimes(101);
    expect(service.applicationModel.find).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        'writeAttempt.phase': 'reserved',
        'writeAttempt.uncertain': { $ne: true },
        registrationWrite: null,
        activeSave: null,
        reservation: null,
      }),
    );
    expect(service.saveApplication).toHaveBeenCalledTimes(1);
    expect(service.saveApplication).toHaveBeenCalledWith(
      String(good._id),
      {},
      'actor',
      attempt,
    );
    for (const cursor of cursors) expect(cursor.close).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 404, 503, undefined])(
    'REV-024 повторяет HTTP статус квитанции %s',
    async (status) => {
      const service: any = Object.create(ApplicationsService.prototype);
      const id = String(new Types.ObjectId()),
        actorId = String(new Types.ObjectId());
      const command = { operationId: 'повтор', note: 'Заметка' };
      const receipt = {
        applicationId: id,
        action: 'editor',
        fingerprint: commandDigest({ applicationId: id, command }),
        errorCode: 'application_command_invalid',
        errorStatus: status,
      };
      const query = (value) => ({ lean: () => ({ exec: async () => value }) });
      service.applicationModel = { findById: () => query({ _id: id }) };
      service.operations = { findOne: () => query(receipt) };
      await expect(service.update(id, command, actorId)).rejects.toMatchObject({
        status: status ?? 409,
        response: {
          code: receipt.errorCode,
          statusCode: status ?? 409,
          retryable: false,
        },
      });
    },
  );

  it('закрывает курсор при ошибке чтения', async () => {
    const service: any = Object.create(ApplicationsService.prototype);
    const failure = new Error('Чтение прервано');
    const cursor = {
      async *[Symbol.asyncIterator]() {
        yield {};
        throw failure;
      },
      close: jest.fn(async () => undefined),
    };
    service.applicationModel = {
      find: () => ({
        sort: () => ({ lean: () => ({ cursor: () => cursor }) }),
      }),
    };
    service.confirmSave = jest.fn(async () => undefined);
    await expect(service.reconcileReceipts()).rejects.toBe(failure);
    expect(cursor.close).toHaveBeenCalledTimes(1);
  });
});
