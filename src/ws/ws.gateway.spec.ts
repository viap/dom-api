import { ConflictException } from '@nestjs/common';
import { TherapyRequestRemindersService } from '@/therapy-requests/therapy-request-reminders.service';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { assignmentCapability } from '@/applications/schemas/joi.application-assignment-delivery.schema';
import { Test, TestingModule } from '@nestjs/testing';
import { NotificationsService } from '@/notifications/notifications.service';
import { WsGateway } from './ws.gateway';

describe('WsGateway', () => {
  let gateway: WsGateway;
  let mockNotificationsService: {
    getAllActiveForBot: jest.Mock;
    addReceived: jest.Mock;
  };
  let connectionHandler: (client: unknown) => void;
  let delivery: { due: jest.Mock; claim: jest.Mock; report: jest.Mock };
  let reminders: { due: jest.Mock; claim: jest.Mock; report: jest.Mock };
  const originalBotClientName = process.env.BOT_CLIENT_NAME;
  const originalBotClientPassword = process.env.BOT_CLIENT_PASSWORD;

  const botHeader = `ApiClient ${JSON.stringify({
    name: 'domBot',
    password: 'secret',
  })}`;

  beforeEach(async () => {
    process.env.BOT_CLIENT_NAME = 'domBot';
    process.env.BOT_CLIENT_PASSWORD = 'secret';
    mockNotificationsService = {
      getAllActiveForBot: jest.fn(),
      addReceived: jest.fn().mockResolvedValue(true),
    };
    delivery = {
      due: jest.fn().mockResolvedValue([]),
      claim: jest.fn().mockResolvedValue({ duties: ['psychologist'] }),
      report: jest.fn().mockResolvedValue(true),
    };

    reminders = {
      due: jest.fn().mockResolvedValue([]),
      claim: jest.fn().mockResolvedValue(null),
      report: jest.fn().mockResolvedValue(true),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WsGateway,
        { provide: TherapyRequestRemindersService, useValue: reminders },
        {
          provide: ApplicationAssignmentDeliveryService,
          useValue: delivery,
        },
        { provide: NotificationsService, useValue: mockNotificationsService },
      ],
    }).compile();

    gateway = module.get<WsGateway>(WsGateway);
    gateway.server = {
      on: jest.fn((_event, handler) => {
        connectionHandler = handler;
      }),
    } as never;
    gateway.onModuleInit();
  });

  afterEach(() => {
    process.env.BOT_CLIENT_NAME = originalBotClientName;
    process.env.BOT_CLIENT_PASSWORD = originalBotClientPassword;
  });

  it('negotiates reminders independently and binds revalidation to the active connection', async () => {
    const client = createClient('reminder-bot', botHeader) as never;
    connectionHandler(client);
    const key = {
      requestId: '1'.repeat(24),
      assignmentRevision: 7,
      stage: 'psychologist7',
    };
    const session = { userId: '2'.repeat(24), telegramId: '1234' };
    const command = { capability: reminderCapability, ...key, session };
    expect(await gateway.reminderClaim(client, command)).toBe(false);
    expect(
      await gateway.remindersDue(client, {
        capability: assignmentCapability,
        sessions: [],
      }),
    ).toBe(false);
    expect(
      await gateway.remindersDue(client, {
        capability: reminderCapability,
        sessions: [session],
      }),
    ).toEqual({ capability: reminderCapability, candidates: [] });
    await gateway.reminderClaim(client, command);
    expect(reminders.claim).toHaveBeenCalledWith(
      key,
      session,
      'reminder-bot',
      undefined,
      expect.any(Function),
    );
    const active = reminders.claim.mock.calls[0][4];
    expect(active()).toBe(true);
    gateway.handleDisconnect(client);
    expect(active()).toBe(false);
    expect(await gateway.reminderClaim(client, command)).toBe(false);
  });
  it('acks a claim whose request became ineligible after polling', async () => {
    const client = createClient('stale-reminder', botHeader) as never;
    connectionHandler(client);
    await gateway.remindersDue(client, {
      capability: reminderCapability,
      sessions: [],
    });
    const service = Object.create(TherapyRequestRemindersService.prototype);
    service.claimCurrent = jest
      .fn()
      .mockRejectedValue(new ConflictException({ code: 'ASSIGNMENT_INVALID' }));
    service.logger = { warn: jest.fn() };
    reminders.claim.mockImplementation((...args) => service.claim(...args));
    await expect(
      gateway.reminderClaim(client, {
        capability: reminderCapability,
        requestId: '1'.repeat(24),
        assignmentRevision: 1,
        stage: 'creator7',
        session: { userId: '2'.repeat(24), telegramId: '1234' },
      }),
    ).resolves.toBe(false);
    expect(service.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('validates the full reminder report key and never uses the old report channel', async () => {
    const client = createClient('reminder-result', botHeader) as never;
    connectionHandler(client);
    await gateway.remindersDue(client, {
      capability: reminderCapability,
      sessions: [],
    });
    const command = {
      capability: reminderCapability,
      requestId: '1'.repeat(24),
      assignmentRevision: 1,
      stage: 'creator7',
      claimId: 'cad69854-2fb1-45ee-a63f-545f11244f89',
      result: { outcome: 'sent', messageId: 7 },
    };
    expect(
      await gateway.reminderResult(client, {
        ...command,
        assignmentRevision: undefined,
      }),
    ).toBe(false);
    expect(
      await gateway.reminderResult(client, {
        ...command,
        capability: assignmentCapability,
      }),
    ).toBe(false);
    expect(await gateway.reminderResult(client, command)).toBe(true);
    expect(reminders.report).toHaveBeenCalledWith(
      {
        requestId: command.requestId,
        assignmentRevision: 1,
        stage: 'creator7',
      },
      command.claimId,
      command.result,
    );
    expect(delivery.report).not.toHaveBeenCalled();
  });

  it('serves notification batches to the bot', async () => {
    const notifications = [{ _id: 'notification-1' }];
    const client = createClient('bot-batch', botHeader);
    mockNotificationsService.getAllActiveForBot.mockResolvedValue(
      notifications,
    );

    connectionHandler(client);

    await expect(
      gateway.getAllActiveEventsBatch(client as never, { userIds: ['u1'] }),
    ).resolves.toBe(notifications);
    expect(mockNotificationsService.getAllActiveForBot).toHaveBeenCalledWith([
      'u1',
    ]);
  });

  it.each([
    ['anonymous', undefined],
    ['user token', 'Bearer some-jwt'],
    [
      'other API client',
      `ApiClient ${JSON.stringify({ name: 'domWeb', password: 'secret' })}`,
    ],
  ])('disconnects a %s socket and serves it nothing', async (_, header) => {
    const client = createClient(`socket-${_}`, header);

    connectionHandler(client);

    expect(client.disconnect).toHaveBeenCalledWith(true);
    await expect(
      gateway.getAllActiveEventsBatch(client as never, { userIds: [] }),
    ).resolves.toEqual([]);
    await expect(
      gateway.addReceived(
        { notificationId: 'n1', userId: 'u1' },
        client as never,
      ),
    ).resolves.toBe(false);
    expect(mockNotificationsService.addReceived).not.toHaveBeenCalled();
  });

  it('forgets the bot socket after disconnect', async () => {
    const client = createClient('bot-gone', botHeader);
    connectionHandler(client);
    gateway.handleDisconnect(client as never);

    await expect(
      gateway.addReceived(
        { notificationId: 'n1', userId: 'u1' },
        client as never,
      ),
    ).resolves.toBe(false);
  });

  it('takes the recipient userId from the bot', async () => {
    const client = createClient('bot-receipt', botHeader);
    connectionHandler(client);

    await expect(
      gateway.addReceived(
        { notificationId: 'n1', userId: 'u1' },
        client as never,
      ),
    ).resolves.toBe(true);
    expect(mockNotificationsService.addReceived).toHaveBeenCalledWith(
      'n1',
      'u1',
    );
  });

  describe('shutdown admission and drain', () => {
    const capability = assignmentCapability;
    const session = { userId: '1'.repeat(24), telegramId: '1234' };
    const cases = ['due', 'claim', 'report', 'batch', 'receipt'] as const;

    it.each(cases)(
      'drains %s through success, refusal and error',
      async (kind) => {
        const client = createClient('shutdown', botHeader) as never;
        connectionHandler(client);
        await gateway.assignmentsDue(client, {
          capability,
          sessions: [session],
        });
        const calls = {
          due: () =>
            gateway.assignmentsDue(client, { capability, sessions: [session] }),
          claim: () =>
            gateway.assignmentClaim(client, {
              capability,
              applicationId: '2'.repeat(24),
              key: '3'.repeat(64),
              session,
            }),
          report: () =>
            gateway.assignmentResult(client, {
              capability,
              claimId: 'cad69854-2fb1-45ee-a63f-545f11244f89',
              result: { outcome: 'sent', messageId: 12 },
            }),
          batch: () =>
            gateway.getAllActiveEventsBatch(client, {
              userIds: [session.userId],
            }),
          receipt: () =>
            gateway.addReceived(
              { notificationId: '2'.repeat(24), userId: session.userId },
              client,
            ),
        };
        const dependency = {
          due: delivery.due,
          claim: delivery.claim,
          report: delivery.report,
          batch: mockNotificationsService.getAllActiveForBot,
          receipt: mockNotificationsService.addReceived,
        }[kind];
        const releases: Array<() => void> = [];
        const failure = new Error('handler failed');
        dependency.mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              const index = releases.length;
              releases.push(() =>
                index === 2
                  ? reject(failure)
                  : resolve(index === 1 ? false : []),
              );
            }),
        );
        const outcomes = [calls[kind](), calls[kind](), calls[kind]()].map(
          (work) =>
            work.then(
              (value) => ({ value }),
              (error) => ({ error }),
            ),
        );
        let stopped = false;
        const closing = gateway.beforeApplicationShutdown().then(() => {
          stopped = true;
        });
        try {
          await new Promise((resolve) => setImmediate(resolve));
          expect(stopped).toBe(false);
          const count = dependency.mock.calls.length;
          for (const name of cases) {
            await expect(calls[name]()).resolves.toEqual(
              name === 'batch' ? [] : false,
            );
          }
          expect(dependency).toHaveBeenCalledTimes(count);
          const late = createClient('late', botHeader);
          connectionHandler(late);
          expect(late.conn.close).toHaveBeenCalledTimes(1);
          expect(late.disconnect).not.toHaveBeenCalled();
          expect(late.emit).not.toHaveBeenCalled();
          releases[0]();
          releases[1]();
          await new Promise((resolve) => setImmediate(resolve));
          expect(stopped).toBe(false);
          releases[2]();
          const results = await Promise.all(outcomes);
          expect(results[2]).toEqual({ error: failure });
          await closing;
          expect(stopped).toBe(true);
          await gateway.beforeApplicationShutdown();
        } finally {
          releases.forEach((release) => release());
          await Promise.all(outcomes);
          await closing;
        }
      },
    );

    it('waits during real app.close before application shutdown hooks', async () => {
      let release: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let completed = false;
      const closeDatabase = jest.fn(() => {
        expect(completed).toBe(true);
      });
      const module = await Test.createTestingModule({
        providers: [
          { provide: 'gateway-under-test', useValue: gateway },
          {
            provide: 'database-lifecycle',
            useValue: { onApplicationShutdown: closeDatabase },
          },
        ],
      }).compile();
      const app = module.createNestApplication();
      await app.init();
      const client = createClient('app-close', botHeader) as never;
      connectionHandler(client);
      mockNotificationsService.addReceived.mockImplementation(async () => {
        await gate;
        completed = true;
        return false;
      });
      const work = gateway.addReceived(
        { notificationId: 'n', userId: 'u' },
        client,
      );
      const closing = app.close();
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(closeDatabase).not.toHaveBeenCalled();
        await expect(
          gateway.addReceived({ notificationId: 'n', userId: 'u' }, client),
        ).resolves.toBe(false);
        expect(mockNotificationsService.addReceived).toHaveBeenCalledTimes(1);
        gateway.handleDisconnect(client);
        release();
        await expect(work).resolves.toBe(false);
        await closing;
        expect(closeDatabase).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await Promise.allSettled([work, closing]);
      }
    });

    it('does not share authenticated sockets or shutdown state across instances', async () => {
      const client = createClient('isolated', botHeader) as never;
      connectionHandler(client);
      const other = new WsGateway(
        mockNotificationsService as never,
        delivery as never,
      );
      await expect(
        other.addReceived({ notificationId: 'n', userId: 'u' }, client),
      ).resolves.toBe(false);
      await other.beforeApplicationShutdown();
      await expect(
        gateway.addReceived({ notificationId: 'n', userId: 'u' }, client),
      ).resolves.toBe(true);
    });
  });

  describe('personal assignment delivery', () => {
    const capability = assignmentCapability;
    const session = { userId: '1'.repeat(24), telegramId: '1234' };
    const due = { capability, sessions: [session] };
    const claim = {
      capability,
      applicationId: '2'.repeat(24),
      key: '3'.repeat(64),
      session,
    };
    const result = {
      capability,
      claimId: 'cad69854-2fb1-45ee-a63f-545f11244f89',
      result: { outcome: 'sent', messageId: 12 },
    };

    it('rejects personal delivery requests from an untrusted socket', async () => {
      const client = createClient('untrusted-assignments') as never;
      connectionHandler(client);

      await expect(gateway.assignmentsDue(client, due)).resolves.toBe(false);
      await expect(gateway.assignmentClaim(client, claim)).resolves.toBe(false);
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(
        false,
      );
      expect(delivery.due).not.toHaveBeenCalled();
      expect(delivery.claim).not.toHaveBeenCalled();
      expect(delivery.report).not.toHaveBeenCalled();
    });

    it('requires capability negotiation on each bot connection', async () => {
      const client = createClient('assignments', botHeader) as never;
      connectionHandler(client);

      await expect(gateway.assignmentClaim(client, claim)).resolves.toBe(false);
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(
        false,
      );
      await expect(
        gateway.assignmentsDue(client, { ...due, capability: 'older-bot' }),
      ).resolves.toBe(false);
      await expect(gateway.assignmentClaim(client, claim)).resolves.toBe(false);
      expect(delivery.due).not.toHaveBeenCalled();
      expect(delivery.claim).not.toHaveBeenCalled();
      expect(delivery.report).not.toHaveBeenCalled();

      await expect(gateway.assignmentsDue(client, due)).resolves.toEqual({
        capability,
        candidates: [],
      });
      expect(delivery.due).toHaveBeenCalledWith([session]);

      await expect(
        gateway.assignmentClaim(client, { ...claim, key: 'invalid' }),
      ).resolves.toBe(false);
      await expect(
        gateway.assignmentResult(client, {
          ...result,
          result: { outcome: 'sent' },
        }),
      ).resolves.toBe(false);
      expect(delivery.claim).not.toHaveBeenCalled();
      expect(delivery.report).not.toHaveBeenCalled();

      await expect(gateway.assignmentClaim(client, claim)).resolves.toEqual({
        duties: ['psychologist'],
      });
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(
        true,
      );
      expect(delivery.claim).toHaveBeenCalledWith(
        claim.applicationId,
        claim.key,
        session,
      );
      expect(delivery.report).toHaveBeenCalledWith(
        result.claimId,
        result.result,
      );
      gateway.handleDisconnect(client);
      connectionHandler(client);
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(
        false,
      );
      expect(delivery.report).toHaveBeenCalledTimes(1);
    });
  });
});

function createClient(id: string, authorization?: string) {
  return {
    id,
    handshake: {
      headers: authorization ? { authorization } : {},
    },
    emit: jest.fn(),
    disconnect: jest.fn(),
    conn: { close: jest.fn() },
  };
}
