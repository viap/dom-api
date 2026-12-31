import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { UsersService } from '@/users/users.service';
import { NotificationTypes } from './enums/notification-types.enum';
import {
  applicationLinks,
  NotificationsService,
} from './notifications.service';
import { NotificationStatuses } from './enums/notification-statuses.enum';
import {
  Notification,
  schemaNotification,
} from './schemas/notification.schema';
import {
  buildApplicationAdminUrl,
  formatApplicationNotification,
  formatApplicationReplyNotification,
} from '@/applications/application-notification';
import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import { joiCreateNotificationSchema } from './schemas/joi.create-notification.schema';
import { model, Types } from 'mongoose';

describe('therapy return recovery', () => {
  it.each(['ineligible', 'blocked'])(
    'terminates only permanently ineligible pending duties: %s',
    async (eligibility) => {
      const service: any = Object.create(NotificationsService.prototype);
      const authorId = String(new Types.ObjectId());
      const event = {
        notificationId: new Types.ObjectId(),
        authorId,
        assignmentRevision: 1,
        state: 'pending',
      };
      const row = { _id: new Types.ObjectId(), returnNotifications: [event] };
      const cursor = {
        async *[Symbol.asyncIterator]() {
          yield row;
        },
        close: jest.fn(),
      };
      const requests = {
        find: jest.fn(() => ({ batchSize: () => cursor })),
        updateOne: jest.fn(),
      };
      service.notificationModel = { db: { collection: () => requests } };
      service.therapyReturnEligibility = jest
        .fn()
        .mockResolvedValue(eligibility);
      await service.materializeTherapyReturns([authorId]);
      expect(requests.find).toHaveBeenCalledWith(
        expect.objectContaining({
          'returnNotifications.state': 'pending',
          'returnNotifications.authorId': { $in: [authorId] },
        }),
      );
      if (eligibility === 'ineligible')
        expect(requests.updateOne).toHaveBeenCalledWith(
          {
            _id: row._id,
            returnNotifications: {
              $elemMatch: {
                notificationId: event.notificationId,
                state: 'pending',
              },
            },
          },
          { $set: { 'returnNotifications.$.state': 'ineligible' } },
        );
      else expect(requests.updateOne).not.toHaveBeenCalled();
      expect(cursor.close).toHaveBeenCalled();
    },
  );

  it('still returns the regular batch when return recovery fails', async () => {
    const service: any = Object.create(NotificationsService.prototype);
    service.userService = { getRolesByIds: jest.fn().mockResolvedValue([]) };
    service.materializeTherapyReturns = jest
      .fn()
      .mockRejectedValue(new Error('unavailable'));
    service.getAllActive = jest.fn().mockResolvedValue([]);
    await expect(
      service.getAllActiveForBot([String(new Types.ObjectId())]),
    ).resolves.toEqual([]);
    expect(service.getAllActive).toHaveBeenCalled();
  });
});

describe('review regressions: notification references', () => {
  const setup = (parent: any, admitted = true) => {
    const service: any = Object.create(NotificationsService.prototype);
    const collection = {
      findOne: jest.fn<Promise<any>, [any]>(async () => parent),
      updateOne: jest.fn<Promise<any>, [any, any]>(async () => ({
        matchedCount: admitted ? 1 : 0,
      })),
    };
    service.notificationModel = {
      db: {
        collection: () => collection,
        db: { collection: () => collection },
      },
    };
    return { service, collection };
  };
  it.each(['create', 'update'])(
    'rejects a missing parent through the public service %s entry point',
    async (method) => {
      const { service } = setup(null);
      const id = new Types.ObjectId();
      const message = `https://example.test/?applicationId=${id}`;
      const write = jest.fn();
      service.notificationModel.create = write;
      service.notificationModel.findOneAndUpdate = write;
      service.notificationModel.findOne = () => ({
        select: () => ({
          lean: () => ({ exec: async () => ({ message: 'old' }) }),
        }),
      });
      const result =
        method === 'create'
          ? service.create({ type: NotificationTypes.MESSAGE, message })
          : service.update(String(new Types.ObjectId()), { message });
      await expect(result).rejects.toMatchObject({ status: 404 });
      expect(write).not.toHaveBeenCalled();
    },
  );
  it('fences existing references when an update only changes recipients', async () => {
    const { service } = setup({}, false);
    const write = jest.fn();
    service.notificationModel.findOneAndUpdate = write;
    service.notificationModel.findOne = () => ({
      select: () => ({
        lean: () => ({
          exec: async () => ({
            applicationReferences: [new Types.ObjectId()],
          }),
        }),
      }),
    });
    await expect(
      service.update(String(new Types.ObjectId()), {
        recipients: [String(new Types.ObjectId())],
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: {
        statusCode: 409,
        code: 'application_busy',
        message: 'application_busy',
        retryable: true,
      },
    });
    expect(write).not.toHaveBeenCalled();
  });
  it.each([null, { trash: {} }, { intakePending: {} }])(
    'rejects new references to an unavailable parent: %j',
    async (parent) => {
      const { service } = setup(parent);
      const write = jest.fn();
      await expect(
        service.withApplicationReferences(
          [new Types.ObjectId()],
          'notification_custom',
          {},
          write,
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'application_not_found' },
      });
      expect(write).not.toHaveBeenCalled();
    },
  );
  it('keeps historical missing-parent polling compatible', async () => {
    const { service, collection } = setup(null);
    const write = jest.fn(async () => true);
    await expect(
      service.withApplicationReferences(
        [new Types.ObjectId()],
        'notification_dispatch',
        {},
        write,
      ),
    ).resolves.toBe(true);
    expect(collection.updateOne).not.toHaveBeenCalled();
  });
  it.each(['notification_custom', 'notification_dispatch'])(
    'does not write after losing the parent between read and fence: %s',
    async (kind) => {
      const { service } = setup({}, false);
      const write = jest.fn();
      const result = service.withApplicationReferences(
        [new Types.ObjectId()],
        kind,
        {},
        write,
      );
      if (kind === 'notification_dispatch')
        await expect(result).resolves.toBe(false);
      else
        await expect(result).rejects.toMatchObject({
          status: 409,
          response: {
            statusCode: 409,
            code: 'application_busy',
            message: 'application_busy',
            retryable: true,
          },
        });
      expect(write).not.toHaveBeenCalled();
    },
  );
  it('deduplicates and orders all parents, and releases earlier fences on a later rejection', async () => {
    const first = new Types.ObjectId('000000000000000000000001');
    const second = new Types.ObjectId('000000000000000000000002');
    const { service, collection } = setup({});
    collection.findOne.mockImplementation(async ({ _id }: any) =>
      String(_id) === String(first) ? {} : null,
    );
    const write = jest.fn();
    await expect(
      service.withApplicationReferences(
        [second, first, first],
        'notification_custom',
        {},
        write,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      collection.findOne.mock.calls.map((call: any) => String(call[0]._id)),
    ).toEqual([String(first), String(second)]);
    expect(collection.updateOne).toHaveBeenCalledTimes(2);
    expect(collection.updateOne.mock.calls[1][1]).toEqual({
      $unset: { deliveryOperation: '' },
    });
    expect(write).not.toHaveBeenCalled();
  });
  it.each([null, { trash: {} }, { intakePending: {} }, {}])(
    'returns a boolean ack on the real addReceived path: %j',
    async (parent) => {
      const { service } = setup(parent, false);
      const user = { _id: new Types.ObjectId(), roles: [] };
      const notification: any = {
        _id: new Types.ObjectId(),
        roles: [],
        recipients: [],
        received: [],
        applicationReferences: [new Types.ObjectId()],
      };
      service.userService = { getById: async () => user };
      service.notificationModel.findById = () => ({
        select: () => ({ exec: async () => notification }),
      });
      const grant = jest.fn(async () => ({ modifiedCount: 1 }));
      service.notificationModel.collection = { updateOne: grant };
      service.updateNotificationStatus = jest.fn();
      await expect(
        service.addReceived(String(notification._id), String(user._id)),
      ).resolves.toBe(parent === null);
      expect(grant).toHaveBeenCalledTimes(parent === null ? 1 : 0);
      notification.dispatchClosed = true;
      grant.mockClear();
      await expect(
        service.addReceived(String(notification._id), String(user._id)),
      ).resolves.toBe(false);
      expect(grant).not.toHaveBeenCalled();
    },
  );
});

describe('NotificationsService', () => {
  let service: NotificationsService;
  let mockNotificationModel: {
    find: jest.Mock;
    findById: jest.Mock;
    create: jest.Mock;
    findByIdAndUpdate: jest.Mock;
    findOneAndUpdate: jest.Mock;
    findOne: jest.Mock;
    findByIdAndDelete: jest.Mock;
    updateOne: jest.Mock;
    collection: { updateOne: jest.Mock };
  };
  let mockUsersService: {
    getById: jest.Mock;
  };

  beforeEach(async () => {
    mockNotificationModel = {
      find: jest.fn(),
      findById: jest.fn(),
      create: jest.fn(),
      findByIdAndUpdate: jest.fn(),
      findOneAndUpdate: jest.fn(),
      findOne: jest.fn(() => ({
        select: () => ({ lean: () => ({ exec: async () => ({}) }) }),
      })),
      findByIdAndDelete: jest.fn(),
      updateOne: jest.fn(),
      collection: { updateOne: jest.fn() },
    };

    mockUsersService = {
      getById: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        {
          provide: getModelToken(Notification.name),
          useValue: mockNotificationModel,
        },
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('message entity validation', () => {
    it('accepts valid notification message entities', () => {
      const result = joiCreateNotificationSchema.validate({
        type: NotificationTypes.MESSAGE,
        message: 'Text link',
        messageEntities: [
          {
            type: 'text_link',
            offset: 5,
            length: 4,
            url: 'https://example.com',
          },
        ],
      });

      expect(result.error).toBeUndefined();
    });

    it('rejects invalid urls and out-of-range entities', () => {
      const invalidUrl = joiCreateNotificationSchema.validate({
        type: NotificationTypes.MESSAGE,
        message: 'Text link',
        messageEntities: [
          {
            type: 'text_link',
            offset: 5,
            length: 4,
            url: 'javascript:alert(1)',
          },
        ],
      });
      const invalidRange = joiCreateNotificationSchema.validate({
        type: NotificationTypes.MESSAGE,
        message: 'Text link',
        messageEntities: [
          {
            type: 'text_link',
            offset: 5,
            length: 99,
            url: 'https://example.com',
          },
        ],
      });

      expect(invalidUrl.error).toBeDefined();
      expect(invalidRange.error).toBeDefined();
    });

    it('rejects too many entities and entities without message', () => {
      const tooManyEntities = joiCreateNotificationSchema.validate({
        type: NotificationTypes.MESSAGE,
        message: 'Text link',
        messageEntities: Array.from({ length: 51 }, () => ({
          type: 'url',
          offset: 0,
          length: 4,
        })),
      });
      const withoutMessage = joiCreateNotificationSchema.validate({
        type: NotificationTypes.MESSAGE,
        messageEntities: [
          {
            type: 'url',
            offset: 0,
            length: 4,
          },
        ],
      });

      expect(tooManyEntities.error).toBeDefined();
      expect(withoutMessage.error).toBeDefined();
    });
  });

  it('clears stale message entities on message-only updates', async () => {
    const exec = jest.fn().mockResolvedValue({});
    mockNotificationModel.findOneAndUpdate.mockReturnValue({ exec });

    await service.update('507f1f77bcf86cd799439011', {
      message: 'Updated text',
    });

    expect(mockNotificationModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: '507f1f77bcf86cd799439011',
        applicationEvent: { $exists: false },
        therapyReturn: { $exists: false },
        dispatchClosed: { $ne: true },
      },
      expect.objectContaining({
        message: 'Updated text',
        messageEntities: [],
      }),
    );
  });

  it('редактирование закрытого уведомления сохраняет inactive и запрет выдачи', async () => {
    mockNotificationModel.findOne.mockReturnValue({
      select: () => ({
        lean: () => ({ exec: async () => ({ dispatchClosed: true }) }),
      }),
    });
    mockNotificationModel.findOneAndUpdate.mockReturnValue({
      exec: async () => ({}),
    });
    await expect(
      service.update('507f1f77bcf86cd799439011', {
        status: NotificationStatuses.ACTIVE,
      }),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        code: 'application_dispatch_closed',
        retryable: false,
      },
    });
    expect(mockNotificationModel.findOneAndUpdate).not.toHaveBeenCalled();
    await service.update('507f1f77bcf86cd799439011', {
      message: 'Обновление текста',
    });
    expect(mockNotificationModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ dispatchClosed: true }),
      expect.objectContaining({ status: NotificationStatuses.INACTIVE }),
    );
  });

  it('выделяет все точные параметры ссылки, но не произвольный текст', () => {
    const first = new Types.ObjectId();
    const second = new Types.ObjectId();
    expect(
      applicationLinks({ message: `Произвольное упоминание ${first}` }),
    ).toEqual([]);
    expect(
      applicationLinks({
        message: `https://example.test/?applicationId=${String(
          first,
        ).toUpperCase()}&applicationId=${second}`,
      })
        .map(String)
        .sort(),
    ).toEqual([String(first), String(second)].sort());
  });

  it.each([
    '.',
    ',',
    ';',
    ':',
    '!',
    '?',
    '…',
    ')',
    ']',
    '}',
    '"',
    "'",
    '»',
    '”',
    '’',
  ])(
    'recognizes prose links followed by %s in titles and messages',
    (suffix) => {
      const id = new Types.ObjectId();
      const link = `https://example.test/?applicationId=${id}`;
      for (const field of ['title', 'message']) {
        expect(applicationLinks({ [field]: `See (${link}${suffix}` })).toEqual([
          id,
        ]);
      }
    },
  );

  it('respects adjacent Bot links and the exact range of a URL entity', () => {
    const first = new Types.ObjectId();
    const second = new Types.ObjectId();
    const url = 'https://example.test/?applicationId=';
    expect(
      applicationLinks({
        message: '[A](' + url + first + ')[B](' + url + second + ').',
      }).map(String),
    ).toEqual([String(first), String(second)].sort());
    const target = url + String(first);
    expect(
      applicationLinks({
        message: '🔗' + target + 'далее',
        messageEntities: [{ type: 'url', offset: 2, length: target.length }],
      }),
    ).toEqual([first]);
  });

  it('reads hydrated url ranges and only accepts schemeless host/path in url entities', () => {
    const id = new Types.ObjectId();
    const Model = model('NotificationLinkRegression', schemaNotification);
    for (const prefix of [
      'https://example.test/',
      'http://example.test/',
      'example.test/',
      'example.test',
    ]) {
      const url = `${prefix}?applicationId=${id}`;
      const row = Model.hydrate({
        message: `🔗${url}suffix`,
        messageEntities: [{ type: 'url', offset: 2, length: url.length }],
      });
      expect(applicationLinks(row)).toEqual([id]);
    }
    const schemeless = `example.test/path?applicationId=${id}`;
    expect(
      applicationLinks({ message: schemeless, title: schemeless }),
    ).toEqual([]);
    expect(
      applicationLinks({
        messageEntities: [
          { type: 'text_link', offset: 0, length: 1, url: schemeless },
        ],
      }),
    ).toEqual([]);
    for (const value of [
      String(id),
      `/relative?applicationId=${id}`,
      `//example.test/?applicationId=${id}`,
      ...['ftp', 'mailto', 'javascript', 'tg'].map(
        (scheme) => `${scheme}://example.test/?applicationId=${id}`,
      ),
    ]) {
      expect(
        applicationLinks(
          Model.hydrate({
            message: value,
            messageEntities: [{ type: 'url', offset: 0, length: value.length }],
          }),
        ),
      ).toEqual([]);
    }
  });

  it.each(['creation', 'reply'] as const)(
    'scans title/entities but not applicant display text of formatted %s events',
    (kind) => {
      const id = new Types.ObjectId();
      const other = new Types.ObjectId();
      const link = buildApplicationAdminUrl(
        'https://example.test',
        String(other),
      );
      const input = {
        applicantName: link,
        applicationUrl: buildApplicationAdminUrl(
          'https://example.test',
          String(id),
        ),
      };
      const content =
        kind === 'reply'
          ? formatApplicationReplyNotification(input)
          : formatApplicationNotification({
              ...input,
              formType: ApplicationFormType.ProgramEnrollment,
              publicWebOrigin: 'https://example.test',
              targetTitle: link,
            });
      const row = {
        ...content,
        type: NotificationTypes.MESSAGE,
        applicationEvent: {
          version: 1 as const,
          kind,
          applicationId: id,
          eventId:
            kind === 'creation' ? String(id) : String(new Types.ObjectId()),
        },
      };
      expect(applicationLinks(row)).toEqual([id]);
      const both = [String(id), String(other)].sort();
      expect(applicationLinks({ ...row, title: link }).map(String)).toEqual(
        both,
      );
      expect(
        applicationLinks({
          ...row,
          messageEntities: [
            ...row.messageEntities,
            { type: 'text_link', offset: 0, length: 1, url: link },
          ],
        }).map(String),
      ).toEqual(both);
      for (const altered of [
        { ...row, applicationEvent: undefined },
        {
          ...row,
          applicationEvent: { ...row.applicationEvent, eventId: 'forged' },
        },
        { ...row, message: `${row.message}\nCustom ${link}` },
        { ...row, messageEntities: [] },
      ]) {
        expect(applicationLinks(altered).map(String)).toContain(String(other));
      }
      expect(joiCreateNotificationSchema.validate(row).error?.details).toEqual([
        expect.objectContaining({
          type: 'object.unknown',
          path: ['applicationEvent'],
        }),
      ]);
    },
  );

  it('deduplicates links and decodes repeated query parameters in every source', () => {
    const first = new Types.ObjectId();
    const second = new Types.ObjectId();
    const encoded = [...String(first).toUpperCase()]
      .map((character) => `%${character.charCodeAt(0).toString(16)}`)
      .join('');
    const url = `http://example.test/?application%49d=${encoded}&applicationId=${second}&applicationId=${first}&other=1`;
    expect(
      applicationLinks({
        title: `«${url}».`,
        message: `(${url}), "${url}".`,
        messageEntities: [{ type: 'text_link', offset: 0, length: 1, url }],
      }).map(String),
    ).toEqual([String(first), String(second)].sort());
  });

  it('does not infer links from bare IDs, partial IDs or non-http URLs', () => {
    const id = String(new Types.ObjectId());
    for (const text of [
      id,
      `applicationId=${id}`,
      `/applications?applicationId=${id}`,
      `ftp://example.test/?applicationId=${id}`,
      `https://example.test/${id}`,
      `https://example.test/?other=${id}`,
      ...['0', 'g', '_', '-more', '%30', '%2E', '%250'].map(
        (suffix) => `https://example.test/?applicationId=${id}${suffix}`,
      ),
      `https://example.test/?applicationId=${id.slice(1)}`,
    ]) {
      expect(applicationLinks({ title: text, message: text })).toEqual([]);
      expect(
        applicationLinks({
          messageEntities: [
            { type: 'text_link', offset: 0, length: 1, url: text },
          ],
        }),
      ).toEqual([]);
    }
    // An explicit entity target has no surrounding prose to strip.
    expect(
      applicationLinks({
        messageEntities: [
          {
            type: 'text_link',
            offset: 0,
            length: 1,
            url: `https://example.test/?applicationId=${id}.`,
          },
        ],
      }),
    ).toEqual([]);
  });

  describe('addReceived', () => {
    const NOTIFICATION_ID = '507f1f77bcf86cd799439011';

    function mockNotification(notification: Record<string, unknown> | null) {
      mockNotificationModel.findById.mockReturnValue({
        select: jest
          .fn()
          .mockReturnValue({ exec: jest.fn().mockResolvedValue(notification) }),
      });
    }

    it('rejects invalid notification ids without touching the database', async () => {
      await expect(service.addReceived('not-an-id', 'user-id')).resolves.toBe(
        false,
      );
      expect(mockUsersService.getById).not.toHaveBeenCalled();
    });

    it('claims a receipt for an eligible user', async () => {
      const exec = jest.fn().mockResolvedValue({ _id: 'notification-id' });
      const updateStatusSpy = jest
        .spyOn(service, 'updateNotificationStatus')
        .mockResolvedValue(undefined);
      mockUsersService.getById.mockResolvedValue({
        _id: 'user-id',
        roles: ['admin'],
      });
      mockNotification({ roles: ['admin'], recipients: [], received: [] });
      mockNotificationModel.findOneAndUpdate.mockReturnValue({ exec });

      await expect(
        service.addReceived(NOTIFICATION_ID, 'user-id'),
      ).resolves.toBe(true);

      expect(mockNotificationModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          _id: NOTIFICATION_ID,
          dispatchClosed: { $ne: true },
          received: {
            $not: { $elemMatch: { $eq: 'user-id' } },
          },
        },
        {
          $addToSet: { received: 'user-id' },
        },
      );
      expect(updateStatusSpy).toHaveBeenCalledWith(NOTIFICATION_ID);
    });

    it('refuses users outside the audience by current roles', async () => {
      mockUsersService.getById.mockResolvedValue({
        _id: 'user-id',
        roles: ['user'],
      });
      mockNotification({ roles: ['admin'], recipients: [], received: [] });

      await expect(
        service.addReceived(NOTIFICATION_ID, 'user-id'),
      ).resolves.toBe(false);
      expect(mockNotificationModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('returns false when the user was already received', async () => {
      const exec = jest.fn().mockResolvedValue(null);
      const updateStatusSpy = jest
        .spyOn(service, 'updateNotificationStatus')
        .mockResolvedValue(undefined);
      mockUsersService.getById.mockResolvedValue({ _id: 'user-id', roles: [] });
      mockNotification({ roles: [], recipients: [], received: [] });
      mockNotificationModel.findOneAndUpdate.mockReturnValue({ exec });

      await expect(
        service.addReceived(NOTIFICATION_ID, 'user-id'),
      ).resolves.toBe(false);

      expect(updateStatusSpy).not.toHaveBeenCalled();
    });

    it('returns false when the user cannot be found', async () => {
      const updateStatusSpy = jest
        .spyOn(service, 'updateNotificationStatus')
        .mockResolvedValue(undefined);
      mockUsersService.getById.mockResolvedValue(null);

      await expect(
        service.addReceived(NOTIFICATION_ID, 'missing-user-id'),
      ).resolves.toBe(false);

      expect(mockNotificationModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(updateStatusSpy).not.toHaveBeenCalled();
    });

    it('maintains linked status after a grant without turning maintenance failure into a denied grant', async () => {
      mockUsersService.getById.mockResolvedValue({ _id: 'user-id', roles: [] });
      mockNotification({
        _id: NOTIFICATION_ID,
        roles: [],
        recipients: [],
        received: [],
        applicationReferences: ['507f1f77bcf86cd799439002'],
      });
      const fence = jest
        .spyOn(service as any, 'withApplicationReferences')
        .mockImplementation(
          async (_ids, _kind, _command, work: () => Promise<boolean>) => work(),
        );
      mockNotificationModel.collection.updateOne.mockResolvedValue({
        modifiedCount: 1,
      });
      const status = jest
        .spyOn(service, 'updateNotificationStatus')
        .mockRejectedValue(new Error('private-maintenance-error'));
      await expect(
        service.addReceived(NOTIFICATION_ID, 'user-id'),
      ).resolves.toBe(true);
      expect(status).toHaveBeenCalledWith(NOTIFICATION_ID);
      status.mockClear();
      mockNotificationModel.collection.updateOne.mockResolvedValue({
        modifiedCount: 0,
      });
      await expect(
        service.addReceived(NOTIFICATION_ID, 'user-id'),
      ).resolves.toBe(false);
      expect(status).not.toHaveBeenCalled();
      fence.mockRestore();
    });
  });

  it('deactivates with a snapshot CAS without sorting stored arrays, saving or upserting a deleted copy', async () => {
    const notification = {
      _id: '507f1f77bcf86cd799439011',
      status: 'active',
      recipients: ['second', 'first'],
      received: ['first', 'second'],
      save: jest.fn(),
    };
    mockNotificationModel.findById.mockResolvedValue(notification);
    mockNotificationModel.updateOne.mockReturnValue({
      exec: jest.fn().mockResolvedValue({ matchedCount: 0 }),
    });
    await service.updateNotificationStatus(notification._id);
    expect(mockNotificationModel.updateOne).toHaveBeenCalledWith(
      {
        _id: notification._id,
        status: 'active',
        recipients: ['second', 'first'],
        received: ['first', 'second'],
        finishAt: null,
      },
      { $set: { status: 'inactive' } },
    );
    expect(notification.recipients).toEqual(['second', 'first']);
    expect(notification.save).not.toHaveBeenCalled();
  });

  describe('getAllActiveForBot', () => {
    beforeEach(() => {
      (mockNotificationModel as any).db = {
        collection: () => ({
          find: () => ({
            batchSize() {
              return this;
            },
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ done: true }),
            }),
            close: async () => undefined,
          }),
        }),
      };
    });
    const ADMIN = '507f1f77bcf86cd799439001';
    const STALE = '507f1f77bcf86cd799439002';
    const DONE = '507f1f77bcf86cd799439003';

    it('lists eligible bot users by current database roles', async () => {
      const notification = {
        roles: ['admin'],
        recipients: [],
        received: [DONE],
        toObject: () => ({ _id: 'n1' }),
      };
      mockNotificationModel.find.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([notification]),
        }),
      });
      (mockUsersService as any).getRolesByIds = jest.fn().mockResolvedValue([
        { _id: ADMIN, roles: ['admin'] },
        { _id: STALE, roles: ['user'] },
        { _id: DONE, roles: ['admin'] },
      ]);

      await expect(
        service.getAllActiveForBot([ADMIN, STALE, DONE, 'not-an-id']),
      ).resolves.toEqual([{ _id: 'n1', eligibleUserIds: [ADMIN] }]);
      expect((mockUsersService as any).getRolesByIds).toHaveBeenCalledWith([
        ADMIN,
        STALE,
        DONE,
      ]);
    });

    it('caps the candidate ids at 5000', async () => {
      mockNotificationModel.find.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([]),
        }),
      });
      (mockUsersService as any).getRolesByIds = jest.fn().mockResolvedValue([]);
      const ids = Array.from({ length: 5001 }, (_, i) =>
        i.toString(16).padStart(24, '0'),
      );

      await service.getAllActiveForBot(ids);

      expect(
        (mockUsersService as any).getRolesByIds.mock.calls[0][0],
      ).toHaveLength(5000);
    });

    it('lists nobody as eligible when no user ids are sent', async () => {
      mockNotificationModel.find.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue([
            {
              roles: [],
              recipients: [],
              received: [],
              toObject: () => ({ _id: 'n1' }),
            },
          ]),
        }),
      });

      await expect(service.getAllActiveForBot()).resolves.toEqual([
        { _id: 'n1', eligibleUserIds: [] },
      ]);
    });
  });
});
