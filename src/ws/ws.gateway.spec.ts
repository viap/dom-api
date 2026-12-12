import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { assignmentCapability } from '@/applications/schemas/joi.application-assignment-delivery.schema';
import { Test, TestingModule } from '@nestjs/testing';
import { NotificationsService } from '../notifications/notifications.service';
import { WsGateway } from './ws.gateway';

describe('WsGateway', () => {
  let gateway: WsGateway;
  let mockNotificationsService: {
    getAllActiveForBot: jest.Mock;
    addReceived: jest.Mock;
  };
  let connectionHandler: (client: unknown) => void;
  let delivery: { due: jest.Mock; claim: jest.Mock; report: jest.Mock };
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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WsGateway,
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
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(false);
      expect(delivery.due).not.toHaveBeenCalled();
      expect(delivery.claim).not.toHaveBeenCalled();
      expect(delivery.report).not.toHaveBeenCalled();
    });

    it('requires capability negotiation on each bot connection', async () => {
      const client = createClient('assignments', botHeader) as never;
      connectionHandler(client);

      await expect(gateway.assignmentClaim(client, claim)).resolves.toBe(false);
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(false);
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
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(true);
      expect(delivery.claim).toHaveBeenCalledWith(
        claim.applicationId,
        claim.key,
        session,
      );
      expect(delivery.report).toHaveBeenCalledWith(result.claimId, result.result);
      gateway.handleDisconnect(client);
      connectionHandler(client);
      await expect(gateway.assignmentResult(client, result)).resolves.toBe(false);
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
  };
}
