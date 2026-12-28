import {
  activeRegistrations,
  newRegistrationKey,
  registrationOwner,
  registrationEnded,
  registrationOwnerStopped,
  RegistrationOperation,
  withoutRegistrationInternals,
} from '@/events/registration-operation';
import { EventRegistrationService } from '@/events/event-registration.service';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';

describe('review regressions: counted registration', () => {
  it.each([true, false])(
    'REV-035: checks the snapshot again after claim (matches=%s)',
    async (matches) => {
      const row: any = {
        _id: new Types.ObjectId(),
        formType: 'event_registration',
        source: { entityId: String(new Types.ObjectId()), entityType: 'event' },
      };
      const query: any = {
        select: () => query,
        lean: () => query,
        exec: async () => (matches ? row : null),
      };
      const write = jest.fn(() => query);
      const release = jest.fn(() => ({
        exec: async () => ({ matchedCount: 1 }),
      }));
      const service = new EventRegistrationService({
        applications: { findOneAndUpdate: write, updateOne: release },
      } as any);
      const lease = {
        key: 'synthetic',
        generation: 3,
        applicationId: String(row._id),
      };
      jest
        .spyOn(service, 'run')
        .mockImplementation(async (_ids, _id, _kind, work) =>
          work(lease, (prepare) => prepare()),
        );
      jest.spyOn(service, 'inspect').mockResolvedValue({} as any);
      jest.spyOn(service, 'claimApplication').mockResolvedValue(undefined);
      const filter = {
        registrationWrite: null,
        lifecycleOperation: null,
        $expr: { $eq: ['$source', { $literal: row.source }] },
      };
      const result = service.reserveLifecycle(
        row,
        { key: 'lifecycle', generation: 1, phase: 'reserved' } as any,
        filter,
        {} as any,
      );
      if (matches) await expect(result).resolves.toBe(row);
      else await expect(result).rejects.toMatchObject({ status: 409 });
      expect(service.run).toHaveBeenCalledWith(
        expect.any(Array),
        String(row._id),
        'visibility',
        expect.any(Function),
        false,
        false,
        { key: 'lifecycle', generation: 1, phase: 'reserved' },
      );
      expect(write).toHaveBeenCalledWith(
        expect.objectContaining({
          ...filter,
          registrationWrite: lease,
          ...service.applicationFence(lease),
        }),
        expect.any(Object),
        expect.any(Object),
      );
      expect(release).toHaveBeenCalledTimes(matches ? 0 : 1);
      if (!matches)
        expect(release).toHaveBeenCalledWith(
          { _id: row._id, ...service.applicationFence(lease) },
          { $unset: { registrationWrite: 1 } },
          expect.any(Object),
        );
    },
  );
  it('continues Event recovery after one marker fails', async () => {
    const applicationId = String(new Types.ObjectId());
    const rows = [0, 1].map(() => ({
      _id: new Types.ObjectId(),
      registrationOperation: {
        key: newRegistrationKey(),
        generation: 1,
        kind: 'edit',
        applicationId,
      },
    }));
    const cursor = (values: any[]) => ({
      async *[Symbol.asyncIterator]() {
        yield* values;
      },
      close: async () => undefined,
    });
    const query: any = {};
    for (const method of ['select', 'sort', 'maxTimeMS', 'lean'])
      query[method] = () => query;
    query.cursor = () => cursor(rows);
    const updateOne = jest.fn((filter: any) => ({
      exec: async () => {
        if (String(filter._id) === String(rows[0]._id))
          throw new ConflictException();
        return { matchedCount: 1 };
      },
    }));
    const service: any = new EventRegistrationService({
      events: { find: () => query, updateOne },
      applications: {
        updateOne: () => ({ exec: async () => ({ matchedCount: 1 }) }),
      },
      connection: {
        db: {
          collection: () => ({
            find: () => ({
              sort: () => ({ batchSize: () => cursor([]) }),
              batchSize: () => cursor([]),
            }),
          }),
        },
      },
    } as any);
    service.stoppedLongEnough = () => true;
    await service.recover();
    expect(service.dependencyFailures).toBe(1);
    expect(updateOne).toHaveBeenCalledTimes(3);
    expect(updateOne).toHaveBeenLastCalledWith(
      expect.objectContaining({ _id: String(rows[1]._id) }),
      {
        $unset: { registrationOperation: 1 },
        $inc: { registrationRevision: 1 },
      },
      expect.any(Object),
    );
  });
  it.each(['reserved', 'admitted', undefined])(
    'only clears uncertainty in the recorded lifecycle phase (%s)',
    async (phase) => {
      const applicationId = String(new Types.ObjectId());
      const cursor = (rows: any[]) => ({
        async *[Symbol.asyncIterator]() {
          yield* rows;
        },
        close: async () => undefined,
      });
      const query: any = {};
      for (const method of ['select', 'sort', 'maxTimeMS', 'lean'])
        query[method] = () => query;
      query.cursor = () =>
        cursor([
          {
            _id: new Types.ObjectId(),
            registrationOperation: {
              key: newRegistrationKey(),
              generation: 1,
              kind: 'visibility',
              applicationId,
              applicationOperation: { key: 'lifecycle', generation: 2, phase },
            },
          },
        ]);
      const updateOne = jest.fn<
        { exec: () => Promise<{ matchedCount: number }> },
        [
          Record<string, unknown>,
          { $unset?: Record<string, unknown>; $inc?: Record<string, number> },
          Record<string, unknown>,
        ]
      >(() => ({ exec: async () => ({ matchedCount: 1 }) }));
      const service: any = new EventRegistrationService({
        events: { find: () => query, updateOne },
        applications: { updateOne },
        connection: {
          db: {
            collection: () => ({
              find: () => ({
                sort: () => ({ batchSize: () => cursor([]) }),
                batchSize: () => cursor([]),
              }),
            }),
          },
        },
      } as any);
      service.stoppedLongEnough = () => true;
      await service.recover();
      const clears = updateOne.mock.calls.filter(
        (args) => args[1].$unset?.['lifecycleOperation.uncertain'],
      );
      expect(clears).toHaveLength(phase ? 1 : 0);
      if (phase)
        expect(clears[0][0]).toEqual({
          _id: applicationId,
          registrationWrite: null,
          'lifecycleOperation.uncertain': true,
          'lifecycleOperation.key': 'lifecycle',
          'lifecycleOperation.generation': 2,
          'lifecycleOperation.phase': phase,
        });
    },
  );
  it('recovers orphan claims only after owner proof and drain, with generation CAS and per-row isolation', async () => {
    const make = () => ({
      _id: new Types.ObjectId(),
      registrationGeneration: 7,
      registrationWrite: { key: newRegistrationKey(), generation: 7 },
    });
    const [live, young, unknown, marked, failed, late, crashed] = Array.from(
      { length: 7 },
      make,
    );
    unknown.registrationWrite.key = 'unknown';
    activeRegistrations.add(live.registrationWrite.key);
    for (const row of [live, marked, failed, late, crashed])
      registrationEnded.set(row.registrationWrite.key, Date.now() - 6000);
    const cursor = (values: any[]) => ({
      async *[Symbol.asyncIterator]() {
        yield* values;
      },
      close: jest.fn(async () => undefined),
    });
    const claims = cursor([
      live,
      young,
      unknown,
      marked,
      failed,
      late,
      crashed,
    ]);
    const pending = cursor(
      [failed, crashed].map((row) => ({
        _id: row._id,
        intakePending: row.registrationWrite,
      })),
    );
    const empty = cursor([]);
    const query: any = {};
    for (const method of ['select', 'sort', 'maxTimeMS', 'lean'])
      query[method] = () => query;
    query.cursor = () => empty;
    const updates = jest.fn((filter: any) => ({
      exec: async () => {
        if (String(filter._id) === String(failed._id))
          throw new Error('synthetic');
        return { matchedCount: 1 };
      },
    }));
    const deleted = jest.fn(async (filter: any) => {
      if (String(filter._id) === String(failed._id))
        throw new Error('synthetic');
      return { deletedCount: 1 };
    });
    const service: any = new EventRegistrationService({
      events: {
        find: () => query,
        exists: (filter: any) => ({
          maxTimeMS: async () =>
            filter['registrationOperation.applicationId'] ===
            String(marked._id),
        }),
      },
      applications: { updateOne: updates },
      connection: {
        db: {
          collection: () => ({
            find: () => ({
              batchSize: () => claims,
              sort: () => ({ batchSize: () => pending }),
            }),
            deleteOne: deleted,
          }),
        },
      },
    } as any);
    try {
      await service.recover();
      expect(updates).toHaveBeenCalledTimes(3);
      for (const row of [failed, late, crashed])
        expect(updates).toHaveBeenCalledWith(
          {
            _id: row._id,
            'registrationWrite.key': row.registrationWrite.key,
            'registrationWrite.generation': 7,
            registrationGeneration: 7,
          },
          {
            $unset: { registrationWrite: 1 },
            $inc: { registrationGeneration: 1 },
          },
          expect.any(Object),
        );
      expect(deleted).toHaveBeenCalledTimes(2);
      expect(service.dependencyFailures).toBe(2);
      expect(claims.close).toHaveBeenCalled();
      expect(pending.close).toHaveBeenCalled();
    } finally {
      activeRegistrations.delete(live.registrationWrite.key);
      for (const row of [live, marked, failed, late, crashed])
        registrationEnded.delete(row.registrationWrite.key);
    }
  });
  it('keeps startup recovery failure isolated but readiness mandatory', async () => {
    const service: any = new EventRegistrationService({
      assertReady: async () => undefined,
    } as any);
    service.recover = jest.fn().mockRejectedValue(new Error('synthetic'));
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
    await service.onApplicationShutdown();
    const unavailable = new EventRegistrationService({
      assertReady: async () => {
        throw new Error('not ready');
      },
    } as any);
    await expect(unavailable.onApplicationBootstrap()).rejects.toThrow(
      'not ready',
    );
  });
  it('releases an Application claim after a failed write with no Event marker', async () => {
    const updateOne = jest.fn(() => ({
      exec: async () => ({ matchedCount: 1 }),
    }));
    const service = new EventRegistrationService({
      assertReady: async () => undefined,
      applications: { updateOne },
    } as any);
    const id = String(new Types.ObjectId());
    const failure = Object.assign(new Error('timeout'), {
      name: 'MongoNetworkError',
    });
    let key: string;
    await expect(
      service.run([], id, 'edit', async (lease) => {
        key = lease.key;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: id, 'registrationWrite.key': key },
      { $unset: { registrationWrite: 1 }, $inc: { registrationGeneration: 1 } },
      expect.any(Object),
    );
  });
  it('checks availability before promoting a payload-only registration on a closed Event', async () => {
    const service = new EventRegistrationService({} as any);
    const eventId = String(new Types.ObjectId());
    const row: any = {
      _id: new Types.ObjectId(),
      domainId: new Types.ObjectId(),
      formType: 'event_registration',
      payload: { eventId },
    };
    jest
      .spyOn(service, 'run')
      .mockImplementation(async (_ids, _id, _kind, work) =>
        work({} as any, (prepare) => prepare()),
      );
    const full = new BadRequestException('Event registration is closed');
    jest.spyOn(service, 'availability').mockRejectedValue(full);
    const claim = jest.spyOn(service, 'claimApplication');
    await expect(
      service.edit(
        row,
        { ...row, source: { entityType: 'event', entityId: eventId } },
        {},
        {},
      ),
    ).rejects.toBe(full);
    expect(service.availability).toHaveBeenCalledWith(
      eventId,
      String(row.domainId),
      false,
    );
    expect(claim).not.toHaveBeenCalled();
  });
});

describe('REV-021: неоднозначная старая регистрация', () => {
  it('разрешает заметку под BSON CAS, не меняет регистрацию и запрещает смену источника', async () => {
    const row: any = {
      _id: new Types.ObjectId(),
      formType: 'event_registration',
      payload: { eventId: 'старый-id' },
    };
    const query = {
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(row),
    };
    const write = jest.fn().mockReturnValue(query);
    const service = new EventRegistrationService({
      applications: { findOneAndUpdate: write },
    } as any);
    const run = jest.spyOn(service, 'run');
    const filter = {
      _id: row._id,
      $expr: {
        $eq: [{ $ifNull: ['$payload', null] }, { $literal: row.payload }],
      },
    };
    const update = { $push: { notes: { text: 'Заметка' } } };
    await expect(service.edit(row, row, filter, update)).resolves.toBe(row);
    expect(write).toHaveBeenCalledWith(
      { ...filter, registrationWrite: null },
      update,
      expect.objectContaining({ timestamps: true }),
    );
    expect(run).not.toHaveBeenCalled();
    await expect(
      service.edit(
        row,
        {
          ...row,
          source: { entityType: 'event', entityId: new Types.ObjectId() },
        },
        filter,
        update,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('Event owner proof', () => {
  const operation = (): RegistrationOperation => ({
    key: newRegistrationKey(),
    owner: registrationOwner,
    generation: 1,
    phase: 'writing',
    startedAt: new Date(),
    applicationId: 'synthetic',
    kind: 'intake',
  });
  it('does not take over a live local key, regardless of elapsed time', () => {
    const op = operation();
    op.startedAt = new Date(0);
    activeRegistrations.add(op.key);
    try {
      expect(registrationOwnerStopped(op)).toBe(false);
    } finally {
      activeRegistrations.delete(op.key);
    }
    expect(registrationOwnerStopped(op)).toBe(true);
  });
  it('a different instance alone is insufficient; same PID needs a provably older process start', () => {
    const op = operation();
    op.owner = {
      ...registrationOwner,
      instanceId: '00000000-0000-4000-a000-000000000001',
    };
    expect(registrationOwnerStopped(op)).toBe(false);
    op.owner.startedAt = new Date(+registrationOwner.startedAt - 1000);
    expect(registrationOwnerStopped(op)).toBe(true);
    op.owner.host = 'another-host';
    expect(registrationOwnerStopped(op)).toBe(false);
  });
  it('only ESRCH proves a different PID has stopped, never EPERM', () => {
    const op = operation();
    op.owner = { ...registrationOwner, pid: registrationOwner.pid + 1 };
    const kill = jest.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'EPERM' });
      });
      expect(registrationOwnerStopped(op)).toBe(false);
      kill.mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'ESRCH' });
      });
      expect(registrationOwnerStopped(op)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
  it('strips both private fields before copying any Event projection', () => {
    expect(
      withoutRegistrationInternals({
        title: 'synthetic',
        registrationOperation: operation(),
        registrationRevision: 4,
      }),
    ).toEqual({ title: 'synthetic' });
  });
});
