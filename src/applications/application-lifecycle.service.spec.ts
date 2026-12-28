import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { hostname } from 'node:os';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { EventRegistrationService } from '@/events/event-registration.service';
import { Application } from '@/applications/schemas/application.schema';

const start = Date.now() - process.uptime() * 1000;
describe('REV-039: dependency errors and busy precedence', () => {
  const service: any = Object.create(ApplicationLifecycleService.prototype);
  it.each(['trash', 'restore', 'purge'])(
    'uses the established removal code for %s',
    (action) => {
      expect(() =>
        service.assertAllowed({
          action,
          allowed: false,
          reasons: ['dependency_present', 'registration_unavailable'],
        }),
      ).toThrow(
        expect.objectContaining({
          response: expect.objectContaining({
            code: 'application_removal_forbidden',
          }),
        }),
      );
    },
  );
  it.each([
    ['reply_pending', 'application_reply_pending'],
    ['delivery_unresolved', 'application_delivery_unresolved'],
    ['operation_pending', 'application_busy'],
    ['write_attempt_present', 'application_busy'],
  ])('preserves %s priority', (reason, code) => {
    expect(() =>
      service.assertAllowed({
        action: 'trash',
        allowed: false,
        reasons: ['dependency_present', reason],
      }),
    ).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code }) }),
    );
  });
});
describe('Восстановление lifecycle после повторного PID', () => {
  it('allows only one takeover and advance while successful CAS acknowledgement is delayed', async () => {
    const stale = {
      _id: new Types.ObjectId(),
      lifecycleOperation: {
        key: 'delayed-takeover',
        generation: 4,
        action: 'trash',
        operationId: 'delayed-takeover',
        phase: 'reserved',
        owner: {
          host: hostname(),
          pid: process.pid,
          instance: 'previous',
          startedAt: new Date(0),
        },
      },
    };
    let stored = stale;
    let signalApplied: () => void;
    let acknowledge: () => void;
    const applied = new Promise<void>((resolve) => {
      signalApplied = resolve;
    });
    const acknowledgement = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    let takeovers = 0;
    const updateOne = jest.fn(async (filter, update) => {
      if (
        filter['lifecycleOperation.generation'] !==
        stored.lifecycleOperation.generation
      )
        return { matchedCount: 0 };
      stored = { ...stored, ...update.$set };
      takeovers++;
      signalApplied();
      await acknowledgement;
      return { matchedCount: 1 };
    });
    const module = await Test.createTestingModule({
      providers: [
        ApplicationLifecycleService,
        {
          provide: getModelToken(Application.name),
          useValue: { db: { db: { collection: () => ({ updateOne }) } } },
        },
        { provide: ApplicationHandoffService, useValue: {} },
        { provide: EventRegistrationService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    const service: any = module.get(ApplicationLifecycleService);
    service.advance = jest.fn(async () => ({ state: 'completed' }));
    const first = service.finish(stale);
    try {
      await applied;
      const second = await service.finish({ ...stale });
      const fresh = await service.finish({ ...stored });
      acknowledge();
      await first;
      expect(second.state).toBe('pending');
      expect(fresh.state).toBe('pending');
      expect(takeovers).toBe(1);
      expect(updateOne).toHaveBeenCalledTimes(1);
      expect(service.advance).toHaveBeenCalledTimes(1);
      expect(service.advance).toHaveBeenCalledWith(
        stale._id,
        stored.lifecycleOperation,
      );
    } finally {
      acknowledge();
      await first;
      await module.close();
    }
  });

  it.each([
    ['прежний запуск', { startedAt: new Date(0) }, new Date(), true],
    ['старая запись', {}, new Date(0), true],
    [
      'живой запуск',
      { startedAt: new Date(start + 10000) },
      new Date(0),
      false,
    ],
    ['старая запись без времени', {}, undefined, false],
    [
      'чужой host',
      { host: 'other', startedAt: new Date(0) },
      new Date(0),
      false,
    ],
    ['неизвестный исход', { startedAt: new Date(0) }, new Date(0), false],
    [
      'другой живой PID',
      { pid: process.pid + 1, startedAt: new Date(0) },
      new Date(0),
      false,
    ],
  ])('%s', async (name, extra, startedAt, expected) => {
    const updateOne = jest.fn<Promise<{ matchedCount: number }>, [any, any]>(
      async () => ({
        matchedCount: 1,
      }),
    );
    const module = await Test.createTestingModule({
      providers: [
        ApplicationLifecycleService,
        {
          provide: getModelToken(Application.name),
          useValue: { db: { db: { collection: () => ({ updateOne }) } } },
        },
        { provide: ApplicationHandoffService, useValue: {} },
        { provide: EventRegistrationService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    const service: any = module.get(ApplicationLifecycleService);
    service.advance = jest.fn(async () => ({ state: 'completed' }));
    const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
    try {
      await service.finish({
        _id: new Types.ObjectId(),
        lifecycleOperation: {
          key: 'test',
          generation: 4,
          action: 'trash',
          operationId: 'test',
          startedAt,
          uncertain: name === 'неизвестный исход',
          owner: {
            host: hostname(),
            pid: process.pid,
            instance: 'previous',
            ...extra,
          },
        },
      });
      expect(service.advance).toHaveBeenCalledTimes(expected ? 1 : 0);
      expect(updateOne).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected)
        expect(
          updateOne.mock.calls[0][1].$set.lifecycleOperation.owner.startedAt,
        ).toBeInstanceOf(Date);
    } finally {
      kill.mockRestore();
      await module.close();
    }
  });
});

describe('Дренирование lifecycle до остановки подключений', () => {
  it.each(['sweep', 'command'])(
    'shutdown waits for %s independently',
    async (last) => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      let releaseSweep: () => void;
      let releaseCommand: () => void;
      const sweep = new Promise<void>((resolve) => {
        releaseSweep = resolve;
      });
      const command = new Promise<void>((resolve) => {
        releaseCommand = resolve;
      });
      const service: any = Object.assign(
        Object.create(ApplicationLifecycleService.prototype),
        {
          timer: setInterval(() => undefined, 1000),
          sweep,
          recoveries: new Set<Promise<unknown>>(),
          running: new Map([['command', command]]),
        },
      );
      let stopped = false;
      const shutdown = service.beforeApplicationShutdown().then(() => {
        stopped = true;
      });
      try {
        expect(jest.getTimerCount()).toBe(0);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        if (last === 'command') releaseSweep();
        else releaseCommand();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        releaseSweep();
        releaseCommand();
        await shutdown;
        await service.onApplicationShutdown();
        expect(stopped).toBe(true);
      } finally {
        releaseSweep();
        releaseCommand();
        await shutdown;
        jest.useRealTimers();
      }
    },
  );
});
