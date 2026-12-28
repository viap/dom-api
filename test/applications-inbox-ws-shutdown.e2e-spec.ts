import { BadRequestException, INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, createConnection, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { WsGateway } from '@/ws/ws.gateway';
import { assignmentCapability } from '@/applications/schemas/joi.application-assignment-delivery.schema';
import { runDeliveryOperation } from '@/applications/application-delivery-operation';
import { inboxTestUrl } from './applications-inbox.fixture';

function deferred() {
  let resolve: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>, timeout = 5000): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('WS shutdown timeout')),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function finishCleanup(cleanups: Array<() => unknown>, failed: boolean) {
  const errors: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  // Never replace the scenario failure with a cleanup failure.
  if (!failed && errors.length) throw errors[0];
}

describe('REV-048 cleanup unit: WS shutdown', () => {
  it('continues after a real bounded drain timeout and retains the scenario error', async () => {
    const failure = new Error('synthetic scenario failure');
    const closed = jest.fn();
    const restore = jest.fn();
    const scenario = async () => {
      try {
        throw failure;
      } finally {
        await finishCleanup(
          [
            () => bounded(new Promise<void>(() => undefined), 10),
            closed,
            restore,
          ],
          true,
        );
      }
    };
    await expect(scenario()).rejects.toBe(failure);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('reports cleanup failure on an otherwise successful scenario after all steps', async () => {
    const failure = new Error('synthetic close failure');
    const closePeer = jest.fn();
    await expect(
      finishCleanup(
        [
          () => {
            throw failure;
          },
          closePeer,
        ],
        false,
      ),
    ).rejects.toBe(failure);
    expect(closePeer).toHaveBeenCalledTimes(1);
  });
});

// Real Nest shutdown and Mongo fence; the transport and service entry points
// are controlled so the pause is deterministic and no external sends occur.
describe('WS handlers drain before Mongo closes', () => {
  jest.setTimeout(20000);
  const cases = ['due', 'claim', 'report', 'batch', 'receipt'] as const;
  const outcomes = ['success', 'refusal', 'error'] as const;
  it.each(
    cases.flatMap((kind) => outcomes.map((outcome) => ({ kind, outcome }))),
  )(
    '$kind / $outcome releases its fence before app.close completes',
    async ({ kind, outcome }) => {
      const url = new URL(inboxTestUrl());
      url.pathname = `/ws_shutdown_${randomUUID().replace(/-/g, '')}_test`;
      const savedName = process.env.BOT_CLIENT_NAME;
      const savedPassword = process.env.BOT_CLIENT_PASSWORD;
      process.env.BOT_CLIENT_NAME = 'synthetic-ws-bot';
      process.env.BOT_CLIENT_PASSWORD = 'synthetic-ws-password';
      const gate = deferred();
      const entered = deferred();
      const draining = deferred();
      const failure = new BadRequestException('synthetic refusal');
      let peer: Connection;
      let connection: Connection;
      let module: TestingModule;
      let app: INestApplication;
      let work: Promise<unknown>;
      let closing: Promise<unknown>;
      let failed = false;
      try {
        peer = createConnection(url.toString(), {
          serverSelectionTimeoutMS: 2000,
        });
        await peer.asPromise();
        const id = new Types.ObjectId();
        await peer.collection('applications').insertOne({ _id: id });
        const delivery = {
          due: jest.fn().mockResolvedValue([]),
          claim: jest.fn(),
          report: jest.fn(),
        };
        const notifications = {
          getAllActiveForBot: jest.fn(),
          addReceived: jest.fn(),
        };
        const gateway = new WsGateway(
          notifications as never,
          delivery as never,
        );
        let connect: (client: unknown) => void;
        gateway.server = {
          on: (_event, callback) => {
            connect = callback;
          },
        } as never;
        // A value token avoids opening a socket port; Nest still invokes the
        // actual gateway lifecycle hooks, including beforeApplicationShutdown.
        module = await Test.createTestingModule({
          imports: [
            MongooseModule.forRoot(url.toString(), {
              serverSelectionTimeoutMS: 2000,
              retryAttempts: 0,
            }),
          ],
          providers: [{ provide: 'gateway-under-test', useValue: gateway }],
        }).compile();
        app = module.createNestApplication();
        connection = module.get<Connection>(getConnectionToken());
        await app.init();
        const client = {
          id: 'synthetic-bot',
          handshake: {
            headers: {
              authorization: `ApiClient ${JSON.stringify({
                name: process.env.BOT_CLIENT_NAME,
                password: process.env.BOT_CLIENT_PASSWORD,
              })}`,
            },
          },
          emit: jest.fn(),
          disconnect: jest.fn(),
        };
        connect(client);
        const capability = assignmentCapability;
        const session = { userId: '1'.repeat(24), telegramId: '1234' };
        const due = { capability, sessions: [session] };
        await gateway.assignmentsDue(client as never, due);
        const calls = {
          due: () => gateway.assignmentsDue(client as never, due),
          claim: () =>
            gateway.assignmentClaim(client as never, {
              capability,
              applicationId: String(id),
              key: '3'.repeat(64),
              session,
            }),
          report: () =>
            gateway.assignmentResult(client as never, {
              capability,
              claimId: randomUUID(),
              result: { outcome: 'sent', messageId: 12 },
            }),
          batch: () =>
            gateway.getAllActiveEventsBatch(client as never, {
              userIds: [session.userId],
            }),
          receipt: () =>
            gateway.addReceived(
              { notificationId: String(id), userId: session.userId },
              client as never,
            ),
        };
        const dependency = {
          due: delivery.due,
          claim: delivery.claim,
          report: delivery.report,
          batch: notifications.getAllActiveForBot,
          receipt: notifications.addReceived,
        }[kind];
        dependency.mockImplementation(async () => {
          const result = await runDeliveryOperation(
            connection.db,
            id,
            'ws_shutdown_test',
            {},
            async () => {
              entered.resolve();
              await gate.promise;
              if (outcome === 'error') throw failure;
              await connection
                .collection('applications')
                .updateOne({ _id: id }, { $set: { completed: true } });
              return outcome === 'success';
            },
          );
          expect(result).not.toBeNull();
          return kind === 'due' || kind === 'batch' ? [] : result.value;
        });
        const shutdown = gateway.beforeApplicationShutdown.bind(gateway);
        jest
          .spyOn(gateway, 'beforeApplicationShutdown')
          .mockImplementation(() => {
            const pending = shutdown();
            draining.resolve();
            return pending;
          });
        const realClose = connection.close.bind(connection);
        const closeSpy = jest
          .spyOn(connection, 'close')
          .mockImplementation(async (...args) => {
            expect(
              (await peer.collection('applications').findOne({ _id: id }))
                .deliveryOperation,
            ).toBeUndefined();
            return realClose(...args);
          });
        work = calls[kind]().then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
        await bounded(entered.promise);
        expect(
          (await peer.collection('applications').findOne({ _id: id }))
            .deliveryOperation,
        ).toBeDefined();
        closing = app.close().then(
          () => ({ closed: true }),
          (error) => ({ error }),
        );
        await bounded(draining.promise);
        await new Promise((resolve) => setImmediate(resolve));
        expect(closeSpy).not.toHaveBeenCalled();
        expect(connection.readyState).toBe(1);
        const mocks = [
          delivery.due,
          delivery.claim,
          delivery.report,
          notifications.getAllActiveForBot,
          notifications.addReceived,
        ];
        const counts = mocks.map((mock) => mock.mock.calls.length);
        for (const name of cases)
          await expect(calls[name]()).resolves.toEqual(
            name === 'batch' ? [] : false,
          );
        expect(mocks.map((mock) => mock.mock.calls.length)).toEqual(counts);
        gate.resolve();
        const result = await bounded(work);
        if (outcome === 'error') expect(result).toEqual({ error: failure });
        else if (kind === 'due')
          expect(result).toEqual({ value: { capability, candidates: [] } });
        else
          expect(result).toEqual({
            value: kind === 'batch' ? [] : outcome === 'success',
          });
        expect(await bounded(closing)).toEqual({ closed: true });
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(connection.readyState).toBe(0);
        expect(
          (await peer.collection('applications').findOne({ _id: id }))
            .deliveryOperation,
        ).toBeUndefined();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        gate.resolve();
        try {
          // Attempt every cleanup even when the drain being tested hangs.
          await finishCleanup(
            [
              () => bounded(Promise.allSettled([work, closing])),
              () => jest.restoreAllMocks(),
              () =>
                app
                  ? bounded(app.close())
                  : module
                  ? bounded(module.close())
                  : undefined,
              () => connection?.close(true),
              async () => {
                if (peer?.readyState === 1) await peer.dropDatabase();
              },
              () => peer?.close(true),
            ],
            failed,
          );
        } finally {
          if (savedName === undefined) delete process.env.BOT_CLIENT_NAME;
          else process.env.BOT_CLIENT_NAME = savedName;
          if (savedPassword === undefined)
            delete process.env.BOT_CLIENT_PASSWORD;
          else process.env.BOT_CLIENT_PASSWORD = savedPassword;
        }
      }
    },
  );
});
