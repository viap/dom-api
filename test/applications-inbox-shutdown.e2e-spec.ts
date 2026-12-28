import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, createConnection, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationsService } from '@/applications/applications.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { EventRegistrationService } from '@/events/event-registration.service';
import { runDeliveryOperation } from '@/applications/application-delivery-operation';
import { inboxTestUrl } from './applications-inbox.fixture';

const bounded = async <T>(promise: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Истекло ожидание shutdown')),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

describe('Остановка Nest до закрытия MongoDB', () => {
  jest.setTimeout(20000);
  it.each([
    [ApplicationMessagesService, 'sweep', 'timer'],
    [ApplicationLifecycleService, 'recover', 'timer'],
    [ApplicationAssignmentDeliveryService, 'expire', 'expiryTimer'],
    [EventRegistrationService, 'recover', 'timer'],
    [EventRegistrationService, 'assertReady', 'timer'],
  ] as const)(
    '%p ждёт первый вызов %s и не запускает таймер после остановки',
    async (Service, method, timer) => {
      let release: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pass = jest.fn(async () => {
        entered();
        await gate;
      });
      const recover = jest.fn().mockResolvedValue(undefined);
      // Use the actual bootstrap and shutdown hooks. Hold only the I/O call,
      // leaving the worker responsible for tracking its own in-flight promise.
      const service = Object.assign(Object.create(Service.prototype), {
        messageModel: { db: { db: {} } },
        clock: () => new Date(),
        running: new Map(),
        recoveries: new Set(),
        store: {
          assertReady: method === 'assertReady' ? pass : async () => undefined,
        },
        recover,
        [method]: pass,
      });
      const boot = service.onApplicationBootstrap();
      let closing: Promise<void> | undefined;
      let stopped = false;
      try {
        await bounded(started);
        closing = service.beforeApplicationShutdown().then(() => {
          stopped = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        release();
        await bounded(Promise.all([boot, closing]));
        expect(stopped).toBe(true);
        expect(pass).toHaveBeenCalledTimes(1);
        expect(service[timer]).toBeUndefined();
        // A later bootstrap callback must not reopen a worker after Nest shutdown.
        await bounded(service.onApplicationBootstrap());
        expect(pass).toHaveBeenCalledTimes(1);
        expect(service[timer]).toBeUndefined();
        if (method === 'assertReady') expect(recover).not.toHaveBeenCalled();
      } finally {
        release();
        await bounded(Promise.allSettled([boot, closing]));
        await service.onApplicationShutdown();
      }
    },
  );

  it.each([
    [ApplicationMessagesService, 'recovery'],
    [ApplicationLifecycleService, 'sweep'],
    [ApplicationsService, 'receiptSweep'],
    [EventRegistrationService, 'sweep'],
    [ApplicationHandoffService, 'sweep'],
    [ApplicationAssignmentDeliveryService, 'expirySweep'],
  ] as const)(
    '%p дожидается снятия deliveryOperation при настоящем app.close()',
    async (Service, sweepField) => {
      const url = new URL(inboxTestUrl());
      url.pathname = `/shutdown_${randomUUID().replace(/-/g, '')}_test`;
      let peer: Connection;
      let connection: Connection;
      let app: INestApplication;
      let module: TestingModule;
      let work: Promise<unknown>;
      let closing: Promise<void>;
      let release: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void;
      const held = new Promise<void>((resolve) => {
        entered = resolve;
      });
      // Используем настоящие shutdown-хуки сервиса; запуск фоновых очередей
      // исключён, чтобы проверка не зависела от сторонних обработчиков.
      const service = Object.assign(Object.create(Service.prototype), {
        onModuleInit: undefined,
        onApplicationBootstrap: undefined,
        running: new Map(),
        recoveries: new Set(),
      });
      try {
        peer = createConnection(url.toString(), {
          serverSelectionTimeoutMS: 2000,
        });
        await peer.asPromise();
        module = await Test.createTestingModule({
          imports: [
            MongooseModule.forRoot(url.toString(), {
              serverSelectionTimeoutMS: 2000,
              retryAttempts: 0,
            }),
          ],
          providers: [{ provide: Service, useValue: service }],
        }).compile();
        app = module.createNestApplication();
        connection = module.get<Connection>(getConnectionToken());
        await app.init();
        const id = new Types.ObjectId();
        await peer.collection('applications').insertOne({ _id: id });
        let finished = false;
        const close = connection.close.bind(connection);
        const observation = jest
          .spyOn(connection, 'close')
          .mockImplementation(async (...args) => {
            expect(finished).toBe(true);
            expect(
              (await peer.collection('applications').findOne({ _id: id }))
                .deliveryOperation,
            ).toBeUndefined();
            return close(...args);
          });
        work = runDeliveryOperation(
          connection.db,
          id,
          'shutdown_test',
          {},
          async () => {
            entered();
            await gate;
            await connection
              .collection('applications')
              .updateOne({ _id: id }, { $set: { completed: true } });
          },
        ).then((result) => {
          expect(result).not.toBeNull();
          finished = true;
        });
        // Сразу прикрепляем обработчик отказа, включая регрессионный ранний close.
        const outcome = work.then(
          () => undefined,
          (error) => error,
        );
        service[sweepField] = work;
        await bounded(held);
        let stopped = false;
        closing = app.close().then(() => {
          stopped = true;
        });
        const closeOutcome = closing.then(
          () => undefined,
          (error) => error,
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        expect(connection.readyState).toBe(1);
        expect(observation).not.toHaveBeenCalled();
        release();
        expect(await bounded(outcome)).toBeUndefined();
        expect(await bounded(closeOutcome)).toBeUndefined();
        expect(observation).toHaveBeenCalledTimes(1);
        expect(connection.readyState).toBe(0);
        expect(
          (await peer.collection('applications').findOne({ _id: id }))
            .completed,
        ).toBe(true);
        await service.onApplicationShutdown();
      } finally {
        release();
        await bounded(Promise.allSettled([work, closing])).catch(
          () => undefined,
        );
        jest.restoreAllMocks();
        try {
          if (app) await bounded(app.close());
          else if (module) await bounded(module.close());
        } finally {
          try {
            if (connection) await connection.close(true);
          } finally {
            if (peer) {
              try {
                if (peer.readyState === 1) await peer.dropDatabase();
              } finally {
                await peer.close(true);
              }
            }
          }
        }
      }
    },
  );
});
