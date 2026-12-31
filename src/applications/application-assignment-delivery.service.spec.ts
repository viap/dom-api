import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { Application } from '@/applications/schemas/application.schema';
import { ApplicationAssignmentDelivery } from '@/applications/schemas/application-assignment-delivery.schema';
import { UsersService } from '@/users/users.service';
import { Role } from '@/roles/enums/roles.enum';
import { ConflictException } from '@nestjs/common';
import {
  runDeliveryOperation,
  recoverDeliveryOperations,
} from '@/applications/application-delivery-operation';

describe('review regressions: delivery recovery', () => {
  it.each(['http', 'ordinary', 'transport', 'concern'])(
    'classifies recovery failures: %s',
    async (kind) => {
      const id = new Types.ObjectId();
      let operation: any;
      const updateOne = jest.fn(async (_filter: any, update: any) => {
        if (update.$set?.deliveryOperation)
          operation = update.$set.deliveryOperation;
        return { matchedCount: 1 };
      });
      const collection = {
        updateOne,
        find: () => ({
          sort() {
            return this;
          },
          batchSize() {
            return this;
          },
          async *[Symbol.asyncIterator]() {
            yield {
              _id: id,
              deliveryOperation: { ...operation, uncertain: false },
            };
          },
          close: async () => undefined,
        }),
      };
      const db: any = { collection: () => collection };
      await runDeliveryOperation(db, id, 'test', {}, async () => undefined);
      updateOne.mockClear();
      const error =
        kind === 'http'
          ? new ConflictException()
          : Object.assign(new Error(), {
              name:
                kind === 'transport'
                  ? 'MongoNetworkError'
                  : kind === 'concern'
                  ? 'MongoWriteConcernError'
                  : 'Error',
            });
      await recoverDeliveryOperations(db, ['test'], async () => {
        throw error;
      });
      if (kind === 'transport' || kind === 'concern')
        expect(updateOne).toHaveBeenCalledTimes(1);
      else
        expect(updateOne).toHaveBeenLastCalledWith(
          { _id: id, 'deliveryOperation.key': expect.any(String) },
          kind === 'http'
            ? { $unset: { deliveryOperation: '' } }
            : { $set: { 'deliveryOperation.uncertain': false } },
        );
    },
  );
});

describe('ApplicationAssignmentDeliveryService recovery', () => {
  let service: ApplicationAssignmentDeliveryService;
  let applications: any;
  let deliveries: any;
  const id = new Types.ObjectId();
  const userId = new Types.ObjectId();
  const notice = {
    operation: 'synthetic-operation',
    state: 'pending',
    dueAt: new Date(0),
  };
  const application = {
    _id: id,
    formType: 'general',
    status: 'new',
    assignedTo: userId,
    coordinatorRevision: 1,
    coordinatorNotice: notice,
  };
  const query = (value) => ({
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(value),
    cursor: () => ({
      async *[Symbol.asyncIterator]() {
        yield* value;
      },
      close: async () => undefined,
    }),
  });

  beforeEach(async () => {
    const collection = {
      updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
      find: jest.fn(() => ({
        sort() {
          return this;
        },
        batchSize() {
          return this;
        },
        async *[Symbol.asyncIterator]() {
          return;
        },
        close: async () => undefined,
      })),
    };
    applications = {
      findOne: jest.fn().mockReturnValue(query(application)),
      db: { db: { collection: () => collection } },
    };
    deliveries = {
      findOne: jest.fn().mockReturnValue(query(null)),
      create: jest.fn().mockResolvedValue({}),
      updateOne: jest.fn().mockReturnValue(query({ matchedCount: 1 })),
      find: jest.fn(),
    };
    const module = await Test.createTestingModule({
      providers: [
        ApplicationAssignmentDeliveryService,
        { provide: getModelToken(Application.name), useValue: applications },
        {
          provide: getModelToken(ApplicationAssignmentDelivery.name),
          useValue: deliveries,
        },
        { provide: ApplicationHandoffService, useValue: { enabled: true } },
        {
          provide: UsersService,
          useValue: {
            getByRolesOrIds: async () => [
              { _id: userId, telegramId: 'synthetic', roles: [Role.Admin] },
            ],
          },
        },
        {
          provide: ConfigService,
          useValue: { get: () => 'https://example.test' },
        },
      ],
    }).compile();
    service = module.get(ApplicationAssignmentDeliveryService);
  });

  it('keeps a concurrent claim when psychologist eligibility is revoked', async () => {
    const snapshot = {
      ...application,
      handoff: { revision: 1, psychologistId: userId, notice },
    };
    const claimed = { ...notice, state: 'claimed', claimId: 'other-claim' };
    let current = claimed;
    applications.findOne.mockReturnValue(query(snapshot));
    applications.updateOne = jest.fn((filter, update) => {
      if (
        filter['handoff.notice'] === undefined ||
        filter['handoff.notice'] === current
      )
        current = { ...current, state: update.$set['handoff.notice.state'] };
      return query({ matchedCount: 0 });
    });
    (service as any).handoffs.eligiblePsychologist = jest
      .fn()
      .mockResolvedValue(null);
    jest
      .spyOn(service as any, 'groups')
      .mockReturnValue([
        { key: 'notice', parts: [{ duty: 'psychologist', notice }] },
      ]);
    await expect(
      service.claim(String(id), 'notice', {
        userId: String(userId),
        telegramId: 'synthetic',
      }),
    ).resolves.toBeNull();
    expect(applications.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ 'handoff.notice': notice }),
      expect.any(Object),
    );
    expect(current).toEqual(claimed);
  });
  it.each([null, { outcome: 'unknown' }])(
    'does not grant again when a partial prior attempt has result %s',
    async (result) => {
      deliveries.findOne.mockReturnValue(query({ _id: 'prior', result }));
      const key = (service as any).groups(
        application,
        { _id: userId, roles: [Role.Admin] },
        new Date(),
      )[0].key;
      expect(
        await service.claim(String(id), key, {
          userId: String(userId),
          telegramId: 'synthetic',
        }),
      ).toBeNull();
      expect(deliveries.findOne).toHaveBeenCalledWith({
        applicationId: String(id),
        reconciliation: null,
        $or: [{ result: null }, { 'result.outcome': 'unknown' }],
        $and: [
          {
            $or: [
              { parts: { $elemMatch: { duty: 'coordinator', revision: 1 } } },
            ],
          },
        ],
      });
      expect(deliveries.create).not.toHaveBeenCalled();
      expect(applications.db.db.collection().updateOne).not.toHaveBeenCalled();
    },
  );

  it('excludes only the returned request author from followup, preserving independent coordinator duties', () => {
    const other = new Types.ObjectId();
    const source = {
      ...application,
      handoff: {
        state: 'needs_psychologist',
        revision: 2,
        followup: {
          ...notice,
          operation: 'return',
          returnAuthorId: String(userId),
        },
      },
    };
    const duties = (row, user) =>
      (service as any)
        .groups(row, user, new Date())
        .flatMap((group) => group.parts.map((part) => part.duty));
    expect(duties(source, { _id: userId, roles: [Role.Admin] })).toEqual([
      'coordinator',
    ]);
    for (const role of [Role.Editor, Role.Accountant, Role.Psychologist])
      expect(
        duties(
          { ...source, assignedTo: other, coordinatorRevision: 2 },
          { _id: other, roles: [role] },
        ),
      ).toEqual(['coordinator', 'followup']);
    // Returning to the original author still suppresses followup, even if the
    // author message has not been created or its send outcome is unknown.
    expect(
      duties(
        { ...source, coordinatorRevision: 3 },
        { _id: userId, roles: [Role.Admin] },
      ),
    ).toEqual(['coordinator']);
    expect(
      duties(
        {
          ...source,
          handoff: {
            ...source.handoff,
            followup: { ...notice, operation: 'ineligible' },
          },
        },
        { _id: userId, roles: [Role.Admin] },
      ),
    ).toEqual(['coordinator', 'followup']);
  });

  it('rechecks author exclusion inside the source delivery fence', async () => {
    const source = {
      ...application,
      coordinatorNotice: undefined,
      handoff: {
        state: 'needs_psychologist',
        revision: 2,
        followup: { ...notice, operation: 'return' },
      },
    };
    const user = { _id: userId, roles: [Role.Admin] };
    const key = (service as any).groups(source, user, new Date())[0].key;
    applications.findOne.mockReturnValueOnce(query(source)).mockReturnValueOnce(
      query({
        ...source,
        handoff: {
          ...source.handoff,
          followup: {
            ...source.handoff.followup,
            returnAuthorId: String(userId),
          },
        },
      }),
    );
    expect(
      await service.claim(String(id), key, {
        userId: String(userId),
        telegramId: 'synthetic',
      }),
    ).toBeNull();
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  it('grants normally when no unresolved history remains', async () => {
    // The native parent update shares the same fence as the mocked model DB.
    applications.db.collection = applications.db.db.collection;
    const key = (service as any).groups(
      application,
      { _id: userId, roles: [Role.Admin] },
      new Date(),
    )[0].key;
    expect(
      await service.claim(String(id), key, {
        userId: String(userId),
        telegramId: 'synthetic',
      }),
    ).toMatchObject({ applicationId: String(id), telegramId: 'synthetic' });
    expect(deliveries.create).toHaveBeenCalledTimes(1);
  });

  it('не показывает заблокированную обязанность в due и сохраняет независимую группу', async () => {
    jest.spyOn(service, 'expire').mockResolvedValue(undefined);
    applications.find = jest.fn().mockReturnValue(
      query([
        {
          ...application,
          status: 'in_review',
          handoff: {
            state: 'needs_psychologist',
            revision: 2,
            followup: { ...notice, operation: 'другая-обязанность' },
          },
        },
      ]),
    );
    deliveries.find.mockReturnValue(
      query([
        {
          applicationId: String(id),
          parts: [{ duty: 'coordinator', revision: 1 }],
        },
      ]),
    );
    const candidates = await service.due([
      { userId: String(userId), telegramId: 'synthetic' },
    ]);
    expect(candidates).toHaveLength(1);
    expect(applications.db.db.collection().updateOne).not.toHaveBeenCalled();
  });

  it('пропускает сто заблокированных заявок двумя пакетными запросами к истории', async () => {
    jest.spyOn(service, 'expire').mockResolvedValue(undefined);
    const batch = Array.from({ length: 100 }, () => ({
      ...application,
      _id: new Types.ObjectId(),
    }));
    const next = { ...application, _id: new Types.ObjectId() };
    applications.find = jest
      .fn()
      .mockReturnValueOnce(query(batch))
      .mockReturnValueOnce(query([next]));
    deliveries.find
      .mockReturnValueOnce(
        query(
          batch.map((row) => ({
            applicationId: String(row._id),
            parts: [{ duty: 'coordinator', revision: 1 }],
          })),
        ),
      )
      .mockReturnValueOnce(query([]));
    const result = await service.due([
      { userId: String(userId), telegramId: 'synthetic' },
    ]);
    expect(result.map((row) => row.applicationId)).toEqual([String(next._id)]);
    expect(applications.find.mock.calls[1][0]._id).toEqual({
      $gt: batch[99]._id,
    });
    expect(deliveries.find).toHaveBeenCalledTimes(2);
    expect(deliveries.findOne).not.toHaveBeenCalled();
  });

  it('повторяет проверку после захвата и не выдаёт появившийся конфликт', async () => {
    deliveries.findOne
      .mockReturnValueOnce(query(null))
      .mockReturnValueOnce(query({ _id: 'гонка' }));
    const key = (service as any).groups(
      application,
      { _id: userId, roles: [Role.Admin] },
      new Date(),
    )[0].key;
    expect(
      await service.claim(String(id), key, {
        userId: String(userId),
        telegramId: 'synthetic',
      }),
    ).toBeNull();
    expect(deliveries.create).not.toHaveBeenCalled();
    expect(applications.db.db.collection().updateOne).toHaveBeenCalledTimes(2);
  });

  it('выключенный флаг и утрата роли запрещают кандидатов и выдачу', async () => {
    jest.spyOn(service, 'expire').mockResolvedValue(undefined);
    const session = { userId: String(userId), telegramId: 'synthetic' };
    const key = (service as any).groups(
      application,
      { _id: userId, roles: [Role.Admin] },
      new Date(),
    )[0].key;
    (service as any).handoffs.enabled = false;
    expect(await service.due([session])).toEqual([]);
    expect(await service.claim(String(id), key, session)).toBeNull();
    (service as any).handoffs.enabled = true;
    (service as any).users.getByRolesOrIds = async () => [
      { _id: userId, telegramId: 'synthetic', roles: [Role.User] },
    ];
    applications.find = jest.fn().mockReturnValue(query([application]));
    expect(await service.due([session])).toEqual([]);
    expect(await service.claim(String(id), key, session)).toBeNull();
    expect(deliveries.create).not.toHaveBeenCalled();
  });

  it('beforeApplicationShutdown дожидается прохода, прямой повтор безопасен', async () => {
    let release: () => void;
    (service as any).expirySweep = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stopped = false;
    const stopping = service.beforeApplicationShutdown().then(() => {
      stopped = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      release();
      await stopping;
      await service.onApplicationShutdown();
      expect(stopped).toBe(true);
    } finally {
      release();
      await stopping;
    }
  });

  it('continues expired attempts and reports after a failed row', async () => {
    const rows = [{ _id: 'bad' }, { _id: 'good' }];
    deliveries.find
      .mockReturnValueOnce(query(rows))
      .mockReturnValueOnce(query(rows));
    deliveries.updateOne.mockReturnValueOnce({
      exec: jest.fn().mockRejectedValue(new Error('private-error')),
    });
    const finish = jest
      .spyOn(service as any, 'finishReport')
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValue(true);
    await expect(service.expire(new Date())).resolves.toBeUndefined();
    expect(deliveries.updateOne).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(finish.mock.calls[1][0]).toEqual(rows[1]);
  });

  it('starts the timer after a failed initial scan', async () => {
    jest.useFakeTimers();
    const expire = jest
      .spyOn(service, 'expire')
      .mockRejectedValueOnce(new Error('synthetic-startup'))
      .mockResolvedValue(undefined);
    try {
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(30000);
      expect(expire).toHaveBeenCalledTimes(2);
    } finally {
      await service.onApplicationShutdown();
      jest.useRealTimers();
    }
  });
});
