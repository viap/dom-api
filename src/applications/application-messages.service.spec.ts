import { ApplicationMessagesService } from './application-messages.service';
import { Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  ApplicationMessageDirection,
  ApplicationMessageStatus,
} from './enums/application-message.enum';
import { ApplicationFormType } from './enums/application-form-type.enum';

describe('ApplicationMessagesService', () => {
  const originalBotName = process.env.BOT_CLIENT_NAME;
  const originalBotPassword = process.env.BOT_CLIENT_PASSWORD;
  const applicationId = '507f1f77bcf86cd799439031';
  const identityId = '507f1f77bcf86cd799439077';
  const senderId = '507f1f77bcf86cd799439099';
  const messageId = '507f1f77bcf86cd799439088';
  const now = new Date('2026-10-28T08:00:00.000Z');

  const application = {
    _id: applicationId,
    formType: ApplicationFormType.General,
    applicant: {
      name: 'Applicant',
      preferredContact: {
        type: 'telegram_identity',
        identityId: new Types.ObjectId(identityId),
      },
    },
  };
  const identity = {
    _id: identityId,
    telegramUserId: '42',
    privateChatId: '42',
  };
  const outbound = {
    _id: messageId,
    applicationId,
    telegramIdentityId: identityId,
    direction: ApplicationMessageDirection.Outbound,
    text: 'Hello',
    status: ApplicationMessageStatus.Pending,
    senderUserId: senderId,
    senderDisplayName: 'Editor Jane',
    clientMessageId: '7bba6527-e154-4c47-9f15-2ec5569f30b7',
    createdAt: now,
    updatedAt: now,
  };

  let messageModel: Record<string, jest.Mock>;
  let applicationModel: Record<string, any>;
  let telegramContactService: Record<string, jest.Mock>;
  let usersService: Record<string, jest.Mock>;
  let notificationRoutesService: { resolveAudience: jest.Mock };
  let notificationsService: Record<string, jest.Mock>;
  let messagingPolicy: { enabled: boolean; canUseAsSoleContact: jest.Mock };
  let service: ApplicationMessagesService;

  beforeEach(() => {
    process.env.BOT_CLIENT_NAME = 'domBot';
    process.env.BOT_CLIENT_PASSWORD = 'bot-secret';
    messageModel = {
      aggregate: jest.fn(),
      create: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      findById: jest.fn(),
      findOneAndUpdate: jest.fn(),
      updateMany: jest.fn(),
      updateOne: jest.fn(),
    };
    applicationModel = {
      find: jest.fn(),
      findOne: jest.fn(),
      db: {
        db: {
          collection: () => ({
            updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
          }),
        },
      },
    };
    telegramContactService = {
      getIdentityForMessaging: jest.fn(),
      findIdentityForReply: jest.fn(),
    };
    usersService = {
      getById: jest.fn(),
    };
    notificationRoutesService = { resolveAudience: jest.fn() };
    notificationsService = { create: jest.fn() };
    messagingPolicy = {
      enabled: true,
      canUseAsSoleContact: jest.fn().mockReturnValue(true),
    };
    service = new ApplicationMessagesService(
      messageModel as any,
      applicationModel as any,
      telegramContactService as any,
      usersService as any,
      notificationRoutesService as any,
      notificationsService as any,
      {
        get: jest.fn((key: string) =>
          key === 'APPLICATION_MESSAGING_ENABLED'
            ? 'true'
            : 'https://www.example.test',
        ),
      } as any,
      messagingPolicy as any,
    );
    notificationRoutesService.resolveAudience.mockResolvedValue({
      mode: 'admin_fallback',
      roles: ['admin'],
      recipientIds: [senderId],
      reason: 'route_missing',
    });
  });

  afterAll(() => {
    process.env.BOT_CLIENT_NAME = originalBotName;
    process.env.BOT_CLIENT_PASSWORD = originalBotPassword;
  });

  function mockApplicationLookup(value = application) {
    applicationModel.findOne.mockReturnValue({
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue(value),
      }),
    });
  }

  it('queues an official-bot message with a server-owned sender snapshot', async () => {
    mockApplicationLookup();
    telegramContactService.getIdentityForMessaging.mockResolvedValue(identity);
    messageModel.findOne.mockReturnValue({
      exec: jest.fn().mockResolvedValue(null),
    });
    usersService.getById.mockResolvedValue({
      _id: senderId,
      name: ' Editor   Jane ',
    });
    messageModel.create.mockImplementation(async (value) => ({
      ...outbound,
      ...value,
      createdAt: now,
      updatedAt: now,
    }));

    const result = await service.createOutbound(
      applicationId,
      { clientMessageId: outbound.clientMessageId, text: ' Hello ' },
      { userId: senderId, roles: [] },
    );

    expect(telegramContactService.getIdentityForMessaging).toHaveBeenCalledWith(
      identityId,
    );
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId,
        telegramIdentityId: identityId,
        text: 'Hello',
        senderDisplayName: 'Editor Jane',
        status: ApplicationMessageStatus.Pending,
      }),
    );
    expect(result.status).toBe(ApplicationMessageStatus.Pending);
  });

  it('Продвигает проход истёкших сообщений после 100 отказов и возвращается к началу', async () => {
    const rows = Array.from({ length: 101 }, () => ({
      _id: new Types.ObjectId(),
      claimedAt: new Date(0),
    }));
    messageModel.find.mockImplementation((filter) => {
      const after = filter._id?.$gt;
      const batch = rows
        .filter((row) => !after || String(row._id) > String(after))
        .slice(0, 100);
      return {
        sort() {
          return this;
        },
        limit() {
          return this;
        },
        lean() {
          return this;
        },
        exec: async () => batch,
      };
    });
    messageModel.updateOne.mockImplementation((filter) => ({
      exec: async () => {
        if (!filter._id.equals(rows[100]._id)) throw new Error('synthetic');
        return { matchedCount: 1 };
      },
    }));
    const diagnostics = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      await service.sweepExpired();
      await service.sweepExpired();
      expect(messageModel.updateOne).toHaveBeenCalledTimes(101);
      expect(messageModel.updateOne).toHaveBeenLastCalledWith(
        expect.objectContaining({ _id: rows[100]._id }),
        expect.any(Object),
      );
      await service.sweepExpired();
      await service.sweepExpired();
      expect(messageModel.find.mock.calls[3][0]._id).toBeUndefined();
    } finally {
      diagnostics.mockRestore();
    }
  });

  it.each([false, true])(
    'Закрывает курсор выдачи и пропускает 100 занятых заявок; отказ=%s',
    async (fail) => {
      const candidates = Array.from({ length: 101 }, () => ({
        ...outbound,
        _id: new Types.ObjectId(),
        applicationId: new Types.ObjectId(),
      }));
      const cursor = {
        async *[Symbol.asyncIterator]() {
          yield* candidates;
        },
        close: jest.fn(async () => undefined),
      };
      jest.spyOn(service, 'sweepExpired').mockResolvedValue(undefined);
      messageModel.find.mockReturnValue({
        sort: () => ({ cursor: () => cursor }),
      });
      telegramContactService.getIdentityForMessaging.mockResolvedValue(
        identity,
      );
      applicationModel.db.db.collection = () => ({
        updateOne: async (filter) => ({
          matchedCount: filter._id.equals(candidates[100].applicationId)
            ? 1
            : 0,
        }),
      });
      messageModel.findOneAndUpdate.mockReturnValue({
        exec: async () => {
          if (fail) throw new Error('synthetic');
          return candidates[100];
        },
      });
      if (fail)
        await expect(service.claimNext({} as any)).rejects.toThrow('synthetic');
      else
        expect((await service.claimNext({} as any)).message.id).toBe(
          String(candidates[100]._id),
        );
      expect(messageModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(cursor.close).toHaveBeenCalledTimes(1);
    },
  );

  it('atomically claims pending delivery for the verified private chat', async () => {
    messageModel.find
      .mockReturnValueOnce({
        sort: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnValue({
          lean: jest
            .fn()
            .mockReturnValue({ exec: jest.fn().mockResolvedValue([]) }),
        }),
      })
      .mockReturnValueOnce({
        sort: jest.fn().mockReturnValue({
          cursor: () => ({
            async *[Symbol.asyncIterator]() {
              yield outbound;
            },
            close: jest.fn(async () => undefined),
          }),
        }),
      });
    messageModel.findOneAndUpdate.mockReturnValue({
      exec: jest.fn().mockResolvedValue({
        ...outbound,
        status: ApplicationMessageStatus.Sending,
      }),
    });
    telegramContactService.getIdentityForMessaging.mockResolvedValue(identity);

    const result = await service.claimNext({
      apiClient: { name: 'domBot', password: 'bot-secret' },
    });

    expect(result.message).toEqual({
      id: messageId,
      applicationId,
      privateChatId: '42',
      text: 'DOM — Editor Jane\n\nHello',
    });
    expect(messageModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: messageId, status: ApplicationMessageStatus.Pending },
      {
        $set: {
          status: ApplicationMessageStatus.Sending,
          claimedAt: expect.any(Date),
        },
      },
      { new: true },
    );
  });

  it('cleans queued and leased messages only when messaging is explicitly disabled', async () => {
    messagingPolicy.enabled = false;
    messageModel.updateMany.mockReturnValue({
      exec: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    });

    await service.onApplicationBootstrap();

    expect(messageModel.updateMany).toHaveBeenNthCalledWith(
      1,
      { status: ApplicationMessageStatus.Pending },
      {
        $set: {
          status: ApplicationMessageStatus.Failed,
          deliveryErrorCode: 'messaging_disabled',
        },
      },
    );
    expect(messageModel.updateMany).toHaveBeenNthCalledWith(
      2,
      { status: ApplicationMessageStatus.Sending },
      {
        $set: {
          status: ApplicationMessageStatus.Unknown,
          deliveryErrorCode: 'messaging_disabled_during_delivery',
        },
      },
    );
  });

  it('starts the recovery timer even when the initial sweep fails', async () => {
    jest.useFakeTimers();
    (messageModel as any).db = { db: {} };
    const sweep = jest
      .spyOn(service, 'sweep')
      .mockRejectedValueOnce(new Error('synthetic_startup_failure'))
      .mockResolvedValue(undefined);
    try {
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(1000);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      await service.onApplicationShutdown();
      jest.useRealTimers();
    }
  });

  it('accepts an authoritative late sent report while messaging is disabled', async () => {
    messagingPolicy.enabled = false;
    const existing = {
      ...outbound,
      status: ApplicationMessageStatus.Unknown,
      deliveryErrorCode: 'messaging_disabled_during_delivery',
    };
    const updated = {
      ...existing,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
      sentAt: now,
      deliveryErrorCode: undefined,
    };
    messageModel.findById.mockReturnValue({
      exec: jest.fn().mockResolvedValue(existing),
    });
    messageModel.findOneAndUpdate.mockReturnValue({
      exec: jest.fn().mockResolvedValue(updated),
    });

    const result = await service.reportDelivery({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      messageId,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
    });

    expect(result.status).toBe(ApplicationMessageStatus.Sent);
    expect(messageModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: messageId, status: { $in: [ApplicationMessageStatus.Unknown] } },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: ApplicationMessageStatus.Sent,
          telegramMessageId: 101,
        }),
        $unset: expect.objectContaining({ deliveryErrorCode: 1 }),
      }),
      { new: true },
    );
  });

  it('treats repeated unknown reports as idempotent diagnostic updates', async () => {
    const existing = {
      ...outbound,
      status: ApplicationMessageStatus.Unknown,
      deliveryErrorCode: 'delivery_transport_unknown',
    };
    messageModel.findById.mockReturnValue({
      exec: jest.fn().mockResolvedValue(existing),
    });

    const result = await service.reportDelivery({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      messageId,
      status: ApplicationMessageStatus.Unknown,
      errorCode: 'delivery_lease_expired',
    });

    expect(result.status).toBe(ApplicationMessageStatus.Unknown);
    expect(messageModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('keeps contradictory terminal delivery reports rejected', async () => {
    messageModel.findById.mockReturnValue({
      exec: jest.fn().mockResolvedValue({
        ...outbound,
        status: ApplicationMessageStatus.Sent,
        telegramMessageId: 101,
      }),
    });

    await expect(
      service.reportDelivery({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        messageId,
        status: ApplicationMessageStatus.Failed,
        errorCode: 'telegram_403',
      }),
    ).rejects.toThrow('terminal');
  });

  it('retries a Sending to Unknown race and records the late sent report', async () => {
    const sending = {
      ...outbound,
      status: ApplicationMessageStatus.Sending,
    };
    const unknown = {
      ...outbound,
      status: ApplicationMessageStatus.Unknown,
      deliveryErrorCode: 'delivery_lease_expired',
    };
    const sent = {
      ...unknown,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
      sentAt: now,
    };
    messageModel.findById
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(sending) })
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(unknown) });
    messageModel.findOneAndUpdate
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(null) })
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(sent) });

    const result = await service.reportDelivery({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      messageId,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
    });

    expect(result.status).toBe(ApplicationMessageStatus.Sent);
    expect(messageModel.findById).toHaveBeenCalledTimes(2);
    expect(messageModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it('accepts an identical terminal report applied during the race', async () => {
    const sending = {
      ...outbound,
      status: ApplicationMessageStatus.Sending,
    };
    const sent = {
      ...outbound,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
      sentAt: now,
    };
    messageModel.findById
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(sending) })
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(sent) });
    messageModel.findOneAndUpdate.mockReturnValueOnce({
      exec: jest.fn().mockResolvedValue(null),
    });

    const result = await service.reportDelivery({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      messageId,
      status: ApplicationMessageStatus.Sent,
      telegramMessageId: 101,
    });

    expect(result.status).toBe(ApplicationMessageStatus.Sent);
    expect(messageModel.findById).toHaveBeenCalledTimes(2);
    expect(messageModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('bounds delivery report race recovery to one retry', async () => {
    const sending = {
      ...outbound,
      status: ApplicationMessageStatus.Sending,
    };
    messageModel.findById.mockReturnValue({
      exec: jest.fn().mockResolvedValue(sending),
    });
    messageModel.findOneAndUpdate.mockReturnValue({
      exec: jest.fn().mockResolvedValue(null),
    });

    await expect(
      service.reportDelivery({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        messageId,
        status: ApplicationMessageStatus.Sent,
        telegramMessageId: 101,
      }),
    ).rejects.toThrow('report raced');

    expect(messageModel.findById).toHaveBeenCalledTimes(2);
    expect(messageModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it('lists only started threads owned by the verified Telegram identity', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.aggregate.mockReturnValue({
      exec: jest.fn().mockResolvedValue([
        {
          _id: new Types.ObjectId(applicationId),
          lastMessageAt: now,
          outboundCount: 1,
        },
      ]),
    });
    applicationModel.find.mockReturnValue({
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(applicationId),
            formType: 'event_registration',
            source: { entityType: 'event' },
            createdAt: now,
          },
        ]),
      }),
    });

    const result = await service.listThreads({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      privateChatId: '42',
      telegramUserId: '42',
      page: 0,
    });

    expect(result).toEqual({
      enabled: true,
      threads: [
        {
          applicationId,
          formType: 'event_registration',
          sourceEntityType: 'event',
          createdAt: now.toISOString(),
          lastMessageAt: now.toISOString(),
        },
      ],
      page: 0,
      hasMore: false,
    });
    expect(messageModel.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $match: expect.objectContaining({ telegramIdentityId: identityId }),
        }),
      ]),
    );
    expect(
      messageModel.aggregate.mock.calls[0][0].find((stage: any) => stage.$group)
        .$group.outboundCount.$sum.$cond[0],
    ).toEqual({
      $and: [
        {
          $eq: ['$direction', ApplicationMessageDirection.Outbound],
        },
        { $eq: ['$status', ApplicationMessageStatus.Sent] },
      ],
    });
  });

  it('casts an application filter to ObjectId before aggregating threads', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.aggregate.mockReturnValue({
      exec: jest.fn().mockResolvedValue([]),
    });

    const result = await service.listThreads({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      privateChatId: '42',
      telegramUserId: '42',
      applicationId,
      page: 0,
    });

    expect(result).toEqual({
      enabled: true,
      threads: [],
      page: 0,
      hasMore: false,
    });
    const [pipeline] = messageModel.aggregate.mock.calls[0] as [
      Array<{ $match?: Record<string, unknown> }>,
    ];
    const applicationFilter = pipeline[0].$match?.applicationId;
    expect(applicationFilter).toBeInstanceOf(Types.ObjectId);
    expect(String(applicationFilter)).toBe(applicationId);
  });

  it('returns the original application text and chronological history for a selected thread', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue({
      ...identity,
      displayName: 'Telegram Name',
      username: 'telegram_user',
    });
    messageModel.aggregate.mockReturnValue({
      exec: jest.fn().mockResolvedValue([
        {
          _id: new Types.ObjectId(applicationId),
          lastMessageAt: now,
          outboundCount: 1,
        },
      ]),
    });
    applicationModel.find.mockReturnValue({
      lean: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue([
          {
            _id: new Types.ObjectId(applicationId),
            formType: 'event_registration',
            applicant: { name: 'Application Name' },
            payload: { message: 'Initial request' },
            createdAt: now,
          },
        ]),
      }),
    });
    messageModel.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([
            {
              ...outbound,
              status: ApplicationMessageStatus.Sent,
            },
            {
              ...outbound,
              _id: '507f1f77bcf86cd799439089',
              direction: ApplicationMessageDirection.Inbound,
              text: 'Applicant answer',
              status: ApplicationMessageStatus.Received,
              senderDisplayName: undefined,
            },
          ]),
        }),
      }),
    });

    const result = await service.listThreads({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      privateChatId: '42',
      telegramUserId: '42',
      applicationId,
      page: 0,
    });

    expect(result.threads).toEqual([
      expect.objectContaining({
        applicationId,
        applicantDisplayName: 'Application Name',
        initialMessage: 'Initial request',
        messages: [
          {
            direction: ApplicationMessageDirection.Outbound,
            text: 'Hello',
            senderDisplayName: 'Editor Jane',
            createdAt: now.toISOString(),
          },
          {
            direction: ApplicationMessageDirection.Inbound,
            text: 'Applicant answer',
            createdAt: now.toISOString(),
          },
        ],
      }),
    ]);
    expect(messageModel.find).toHaveBeenCalledWith({
      applicationId: new Types.ObjectId(applicationId),
      telegramIdentityId: identityId,
      $or: [
        { direction: ApplicationMessageDirection.Inbound },
        {
          direction: ApplicationMessageDirection.Outbound,
          status: ApplicationMessageStatus.Sent,
        },
      ],
    });
  });

  it('falls back to the Telegram display name for the admin thread label', async () => {
    mockApplicationLookup({
      ...application,
      applicant: {
        ...application.applicant,
        name: '   ',
      },
    });
    telegramContactService.getIdentityForMessaging.mockResolvedValue({
      ...identity,
      displayName: ' Telegram   Name ',
      username: 'telegram_user',
    });
    messageModel.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([]),
        }),
      }),
    });

    const result = await service.getThread(applicationId);

    expect(result.applicantDisplayName).toBe('Telegram Name');
  });

  it('stores a pending reply once without waiting for configured notification recipients', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.findOne
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(outbound) })
      .mockReturnValueOnce({
        select: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
      });
    messageModel.create.mockImplementation(async (value) => ({
      ...value,
      _id: messageId,
    }));
    mockApplicationLookup();
    notificationRoutesService.resolveAudience.mockResolvedValue({
      mode: 'configured',
      roles: ['admin', 'editor'],
      recipientIds: [senderId, '507f1f77bcf86cd799439098'],
      routeRevision: 4,
    });
    notificationsService.create.mockResolvedValue({ _id: 'notification' });

    const result = await service.receiveReply({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      privateChatId: '42',
      telegramUserId: '42',
      telegramMessageId: 101,
      replyToTelegramMessageId: 100,
      text: 'Applicant reply',
    });

    expect(result).toEqual({
      accepted: true,
      stored: true,
      applicationId,
    });
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId,
        direction: ApplicationMessageDirection.Inbound,
        status: ApplicationMessageStatus.Received,
        text: 'Applicant reply',
      }),
    );
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        replyEffect: 'pending',
        replyAddress: { kind: 'native', value: '100' },
        replySourceId: messageId,
      }),
    );
    expect(notificationsService.create).not.toHaveBeenCalled();
    expect(notificationRoutesService.resolveAudience).not.toHaveBeenCalled();
  });

  it('accepts a selected owned thread without requiring native Reply', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.findOne
      .mockReturnValueOnce({
        sort: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue(outbound),
        }),
      })
      .mockReturnValueOnce({
        select: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
      });
    messageModel.create.mockImplementation(async (value) => ({
      ...value,
      _id: messageId,
    }));
    mockApplicationLookup();
    notificationsService.create.mockResolvedValue({ _id: 'notification' });

    const result = await service.receiveReply({
      apiClient: { name: 'domBot', password: 'bot-secret' },
      privateChatId: '42',
      telegramUserId: '42',
      telegramMessageId: 102,
      applicationId,
      text: 'Selected thread reply',
    });

    expect(result).toEqual({
      accepted: true,
      stored: true,
      applicationId,
    });
    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId,
        telegramIdentityId: identityId,
        text: 'Selected thread reply',
      }),
    );
    expect(messageModel.create.mock.calls[0][0]).not.toHaveProperty(
      'replyToTelegramMessageId',
    );
  });

  it('stores a native reply for asynchronous routing without resolving the audience inline', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.findOne
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(outbound) })
      .mockReturnValueOnce({
        select: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
      });
    messageModel.create.mockImplementation(async (value) => ({
      ...value,
      _id: messageId,
    }));
    mockApplicationLookup();
    await expect(
      service.receiveReply({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        privateChatId: '42',
        telegramUserId: '42',
        telegramMessageId: 105,
        replyToTelegramMessageId: 100,
        text: 'Stored without a notification',
      }),
    ).resolves.toEqual({
      accepted: true,
      stored: true,
      applicationId,
    });

    expect(messageModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        replyEffect: 'pending',
        replyAddress: { kind: 'native', value: '100' },
        replySourceId: outbound._id,
      }),
    );
    expect(notificationRoutesService.resolveAudience).not.toHaveBeenCalled();
    expect(notificationsService.create).not.toHaveBeenCalled();
  });

  it('does not acknowledge an unconfirmed insert when the unique-key reread is empty', async () => {
    mockApplicationLookup();
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.findOne
      .mockReturnValueOnce({ exec: jest.fn().mockResolvedValue(outbound) })
      .mockReturnValue({
        select: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
      });
    messageModel.create.mockRejectedValue(
      new Error('synthetic_insert_failure'),
    );
    await expect(
      service.receiveReply({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        privateChatId: '42',
        telegramUserId: '42',
        telegramMessageId: 1001,
        replyToTelegramMessageId: 100,
        text: 'Synthetic unconfirmed',
      }),
    ).rejects.toThrow('synthetic_insert_failure');
    expect(notificationsService.create).not.toHaveBeenCalled();
  });

  it('rejects a selected thread that has no official outbound message', async () => {
    telegramContactService.findIdentityForReply.mockResolvedValue(identity);
    messageModel.findOne.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue(null),
      }),
    });

    await expect(
      service.receiveReply({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        privateChatId: '42',
        telegramUserId: '42',
        telegramMessageId: 103,
        applicationId,
        text: 'Forged selection',
      }),
    ).resolves.toEqual({ accepted: false });
    expect(messageModel.create).not.toHaveBeenCalled();
  });

  it('rejects an inbound message without exactly one thread selector', async () => {
    await expect(
      service.receiveReply({
        apiClient: { name: 'domBot', password: 'bot-secret' },
        privateChatId: '42',
        telegramUserId: '42',
        telegramMessageId: 104,
        text: 'Unrouted reply',
      }),
    ).resolves.toEqual({ accepted: false });
    expect(telegramContactService.findIdentityForReply).not.toHaveBeenCalled();
  });
});

describe('ApplicationMessagesService shutdown drain', () => {
  it('waits for recovery before connections can close', async () => {
    let release: () => void;
    const service: any = Object.assign(
      Object.create(ApplicationMessagesService.prototype),
      {
        recovery: new Promise<void>((resolve) => {
          release = resolve;
        }),
      },
    );
    let stopped = false;
    const shutdown = service.beforeApplicationShutdown().then(() => {
      stopped = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      release();
      await shutdown;
      await service.onApplicationShutdown();
      expect(stopped).toBe(true);
    } finally {
      release();
      await shutdown;
    }
  });
});
