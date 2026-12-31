import { Injectable, Logger } from '@nestjs/common';
import { originalCreator } from '@/therapy-requests/therapy-request-assignment';
import {
  TherapyRequestRelations,
  applicationAvailable,
} from '@/therapy-requests/therapy-request-relations';
import { oid } from '@/psychologists/course-records';
import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import {
  buildApplicationAdminUrl,
  formatApplicationNotification,
  formatApplicationReplyNotification,
} from '@/applications/application-notification';
import { NotificationTypes } from './enums/notification-types.enum';
import { applicationError } from '@/applications/application-inbox-policy';
import { InjectModel } from '@nestjs/mongoose';
import mongoose, { QueryFilter, Model, Types } from 'mongoose';
import {
  runDeliveryOperation,
  recoverDeliveryOperations,
  isolateDeliveryRecovery,
} from '@/applications/application-delivery-operation';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { Role } from '@/roles/enums/roles.enum';
import { valueToObjectId } from '@/common/utils/value-to-object-id';
import { UsersService } from '@/users/users.service';
import { NOTIFICATION_DAYS_LIFETIME } from './consts';
import { CreateNotificationDto } from './dto/create-notification.dto';
import { UpdateNotificationDto } from './dto/update-notification.dto';
import { NotificationStatuses } from './enums/notification-statuses.enum';
import { joiCreateNotificationSchema } from './schemas/joi.create-notification.schema';
import { joiUpdateNotificationSchema } from './schemas/joi.update-notification.schema';
import {
  Notification,
  NotificationDocument,
} from './schemas/notification.schema';

const submodels = [
  {
    path: 'recipients',
    model: 'User',
  },
  {
    path: 'received',
    model: 'User',
  },
];

function parseDateValue(value?: string | Date): Date | undefined {
  if (!value) {
    return undefined;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

// Upper bound for the bot's session user ids in one batch request; the
// WebSocket maxHttpBufferSize in ws.gateway.ts is sized for it.
const MAX_BOT_CANDIDATES = 5000;

type AudienceUser = { _id?: unknown; roles?: Array<Role> };
type AudienceNotification = Pick<
  Notification,
  'roles' | 'recipients' | 'received'
>;

const toId = (value: unknown): string =>
  String((value as { _id?: unknown })?._id ?? value);

// The single audience rule for notifications: no roles or one of the user's
// roles, and no recipients or the user among them. Used by the bot batch,
// per-user lists and receipts so they cannot drift apart.
export function isNotificationAudience(
  notification: AudienceNotification,
  user: AudienceUser,
): boolean {
  const userId = toId(user);
  const roleMatches =
    !notification.roles.length ||
    notification.roles.some((role) => user.roles?.includes(role));
  const recipientMatches =
    !notification.recipients.length ||
    notification.recipients.some((recipient) => toId(recipient) === userId);

  return roleMatches && recipientMatches;
}

function hasReceived(notification: AudienceNotification, userId: string) {
  return notification.received.some((item) => toId(item) === userId);
}

function notificationTextLinks(text?: string): string[] {
  if (typeof text !== 'string') return [];
  // Bot renders [label](url) even when the next label immediately follows.
  const prose = text.replace(/\]\((https?:\/\/[^\s()]+)\)/gi, ' $1 ');
  return (prose.match(/\bhttps?:\/\/[^\s<>"'«»“”‘’]+/gi) ?? []).map((url) => {
    // Trim prose only. Explicit entity targets and encoded bytes are exact.
    let end = url.length;
    while (end && /[.,;:!?…)\]}]/u.test(url[end - 1])) end--;
    return url.slice(0, end);
  });
}

type ApplicationLinkSource = Pick<
  CreateNotificationDto,
  'title' | 'message' | 'messageEntities'
> & {
  type?: NotificationTypes;
  applicationEvent?: Notification['applicationEvent'];
};

function isFormattedApplicationEvent(data: ApplicationLinkSource): boolean {
  const event = data.applicationEvent;
  if (
    data.type !== NotificationTypes.MESSAGE ||
    event?.version !== 1 ||
    !(event.applicationId instanceof Types.ObjectId) ||
    !validateObjectId(event.eventId) ||
    !['creation', 'reply'].includes(event.kind) ||
    (event.kind === 'creation' &&
      event.eventId !== String(event.applicationId)) ||
    typeof data.message !== 'string' ||
    !Array.isArray(data.messageEntities)
  )
    return false;

  // The private marker alone does not establish formatter provenance. Custom
  // and legacy text must retain full scanning, even with an arbitrary marker.
  const entities = data.messageEntities;
  const applicationLink = entities.find(
    (entity) =>
      entity?.type === 'text_link' &&
      data.message.slice(entity.offset, entity.offset + entity.length) ===
        'Открыть заявку',
  );
  if (applicationLink?.type !== 'text_link') return false;
  try {
    const applicationUrl = new URL(applicationLink.url);
    if (
      !['http:', 'https:'].includes(applicationUrl.protocol) ||
      applicationLink.url !==
        buildApplicationAdminUrl(
          applicationUrl.origin,
          String(event.applicationId),
        )
    )
      return false;
    const lines = data.message.split('\n');
    const name = lines[event.kind === 'reply' ? 1 : 3];
    if (!name?.startsWith('Имя: ')) return false;
    const input = {
      applicantName: name.slice('Имя: '.length),
      applicationUrl: applicationLink.url,
    };
    const candidates =
      event.kind === 'reply'
        ? [formatApplicationReplyNotification(input)]
        : Object.values(ApplicationFormType).map((formType) =>
            formatApplicationNotification({
              ...input,
              formType,
              publicWebOrigin: applicationUrl.origin,
              targetTitle: lines[4]?.replace(/^(Программа|Мероприятие): /u, ''),
            }),
          );
    return candidates.some(
      (candidate) =>
        candidate.message === data.message &&
        candidate.messageEntities.every((expected) =>
          entities.some(
            (entity) =>
              entity?.type === 'text_link' &&
              entity.url === expected.url &&
              entity.offset === expected.offset &&
              entity.length === expected.length,
          ),
        ),
    );
  } catch {
    return false; // Malformed provenance retains conservative scanning.
  }
}

export function applicationLinks(
  data: ApplicationLinkSource,
): Types.ObjectId[] {
  const ids = new Set<string>();
  const urls = [
    ...(Array.isArray(data.messageEntities) ? data.messageEntities : []).map(
      (entity) => {
        if (!entity || typeof entity !== 'object') return;
        // Hydrated subdocuments expose absent schema paths through `in` too.
        // Old records may have a target but no discriminator.
        if ('url' in entity && typeof entity.url === 'string' && entity.url)
          return entity.url;
        if (entity.type === 'url' && typeof data.message === 'string') {
          const value = data.message.slice(
            entity.offset,
            entity.offset + entity.length,
          );
          // Telegram accepts schemeless host/path only in url entities.
          return /^(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::[0-9]+)?[/?]/i.test(value)
            ? `http://${value}`
            : value;
        }
      },
    ),
    ...notificationTextLinks(data.title),
    ...(isFormattedApplicationEvent(data)
      ? []
      : notificationTextLinks(data.message)),
  ];
  for (const value of urls) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      for (const parameter of url.searchParams.getAll('applicationId')) {
        const id = validateObjectId(parameter);
        if (id) ids.add(String(new Types.ObjectId(id)));
      }
    } catch {
      /* Non-link entities cannot introduce an application reference. */
    }
  }
  return [...ids].sort().map((id) => new Types.ObjectId(id));
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  constructor(
    @InjectModel(Notification.name)
    private notificationModel: Model<NotificationDocument>,
    private userService: UsersService,
  ) {}

  async getAll(): Promise<Array<NotificationDocument>> {
    return this.notificationModel.find().populate(submodels).exec();
  }

  // A derived reason belongs only to the Admin history. Never serialize
  // raw application references, grant state or event ownership.
  async getAdminHistory() {
    const rows = await this.notificationModel
      .find()
      .select('+dispatchClosed')
      .populate(submodels)
      .exec();
    return rows.map((row) => {
      const item = row.toJSON();
      if (!row.dispatchClosed) return item;
      return {
        ...item,
        status: NotificationStatuses.INACTIVE,
        deliveryRestriction: {
          code: 'application_dispatch_closed',
          canResume: false,
        },
      };
    });
  }

  async getById(id: string): Promise<NotificationDocument> {
    const validId = validateObjectId(id);
    if (!validId) return null;
    return this.notificationModel.findById(validId).populate(submodels).exec();
  }

  async getAllActive(
    extraFilters: Array<QueryFilter<Notification>> = [],
    needPopulate = false,
  ): Promise<Array<NotificationDocument>> {
    return await this.notificationModel
      .find({
        $and: [
          ...extraFilters,
          {
            // NOTICE: only active notifications
            status: { $eq: NotificationStatuses.ACTIVE },
            dispatchClosed: { $ne: true },
          },
          {
            // NOTICE: only events that have occurred
            startsAt: { $lte: new Date() },
          },
          {
            // NOTICE: only events that have not ended
            $or: [
              { finishAt: { $gte: new Date() } },
              { finishAt: { $exists: false } },
            ],
          },
        ],
      })
      .select('+therapyReturn')
      .populate(needPopulate ? submodels : undefined)
      .exec();
  }

  async getAllByUserId(userId: string): Promise<Array<NotificationDocument>> {
    const user = await this.userService.getById(userId);
    if (!user) return [];

    const notifications = await this.getAllActive();
    const visible = await Promise.all(
      notifications.map(async (notification) =>
        isNotificationAudience(notification, user) &&
        !hasReceived(notification, toId(user)) &&
        (!notification.therapyReturn ||
          (await this.therapyReturnAudience(notification, toId(user))))
          ? notification
          : null,
      ),
    );
    return visible.filter(
      (notification): notification is NotificationDocument => !!notification,
    );
  }

  // Active notifications for the bot. When the bot sends the user ids it has
  // sessions for, each notification lists which of them may still receive it,
  // judged by current database roles rather than the bot's stored tokens.
  async getAllActiveForBot(
    candidateUserIds?: unknown,
  ): Promise<Array<NotificationDocument | Record<string, unknown>>> {
    const uniqueIds = [
      ...new Set(
        (Array.isArray(candidateUserIds) ? candidateUserIds : [])
          .map((id) => validateObjectId(id))
          .filter((id): id is string => !!id),
      ),
    ];
    if (uniqueIds.length > MAX_BOT_CANDIDATES) {
      this.logger.warn(
        JSON.stringify({
          event: 'notifications.bot_candidates_truncated',
          received: uniqueIds.length,
          kept: MAX_BOT_CANDIDATES,
        }),
      );
    }
    const ids = uniqueIds.slice(0, MAX_BOT_CANDIDATES);
    const users = ids.length ? await this.userService.getRolesByIds(ids) : [];
    await isolateDeliveryRecovery('therapy_return_materialization', () =>
      this.materializeTherapyReturns(ids),
    );
    const notifications = await this.getAllActive();
    return Promise.all(
      notifications.map(async (notification) => ({
        ...notification.toObject(),
        eligibleUserIds: notification.therapyReturn
          ? (await this.therapyReturnAudience(
              notification,
              notification.therapyReturn.authorId,
            )) &&
            ids.includes(notification.therapyReturn.authorId) &&
            !hasReceived(notification, notification.therapyReturn.authorId)
            ? [notification.therapyReturn.authorId]
            : []
          : users
              .filter(
                (user) =>
                  isNotificationAudience(notification, user) &&
                  !hasReceived(notification, toId(user)),
              )
              .map((user) => toId(user)),
      })),
    );
  }

  // This durable duty is outside assignment reminder stages. A captured _id
  // makes creation recoverable; the existing receipt remains the one send grant.
  private async materializeTherapyReturns(ids: string[]) {
    if (!ids.length) return;
    const requests = this.notificationModel.db.collection('therapyrequests');
    const cursor = requests
      .find({
        'returnNotifications.state': 'pending',
        'returnNotifications.authorId': { $in: ids },
        returnNotifications: {
          $elemMatch: {
            state: 'pending',
            authorId: { $in: ids },
          },
        },
      })
      .batchSize(100);
    try {
      for await (const row of cursor) {
        for (const event of row.returnNotifications ?? []) {
          if (
            event.state !== 'pending' ||
            !ids.includes(event.authorId) ||
            !(event.notificationId instanceof Types.ObjectId)
          )
            continue;
          const marker = {
            requestId: String(row._id),
            assignmentRevision: event.assignmentRevision,
            authorId: event.authorId,
          };
          const candidate = {
            _id: event.notificationId,
            therapyReturn: marker,
          };
          const audience = await this.therapyReturnEligibility(
            candidate,
            event.authorId,
          );
          const duty = {
            _id: row._id,
            returnNotifications: {
              $elemMatch: {
                notificationId: event.notificationId,
                state: 'pending',
              },
            },
          };
          if (audience !== 'eligible') {
            if (audience === 'ineligible')
              await requests.updateOne(duty, {
                $set: { 'returnNotifications.$.state': 'ineligible' },
              });
            continue;
          }
          const data = joiCreateNotificationSchema.validate({
            type: NotificationTypes.MESSAGE,
            roles: [Role.Admin, Role.Editor],
            recipients: [event.authorId],
            message:
              'Психолог вернул вашу заявку. Назначьте другого психолога в разделе „Заявки → Новые заявки“.',
          });
          if (data.error) continue;
          await this.notificationModel
            .updateOne(
              { _id: event.notificationId },
              {
                $setOnInsert: {
                  ...data.value,
                  recipients: [oid(event.authorId)],
                  received: [],
                  therapyReturn: marker,
                  startsAt: new Date(),
                  finishAt: new Date(
                    Date.now() + NOTIFICATION_DAYS_LIFETIME * 86400000,
                  ),
                  status: NotificationStatuses.ACTIVE,
                },
              },
              { upsert: true },
            )
            .exec()
            .catch((error) => {
              if (error?.code !== 11000) throw error;
            });
          await requests.updateOne(duty, {
            $set: { 'returnNotifications.$.state': 'created' },
          });
        }
      }
    } finally {
      await cursor.close();
    }
  }

  private async therapyReturnAudience(
    notification: {
      _id?: unknown;
      therapyReturn?: Notification['therapyReturn'];
    },
    userId: string,
    deliveryKey?: string,
  ) {
    return (
      (await this.therapyReturnEligibility(
        notification,
        userId,
        deliveryKey,
      )) === 'eligible'
    );
  }

  private async therapyReturnEligibility(
    notification: {
      _id?: unknown;
      therapyReturn?: Notification['therapyReturn'];
    },
    userId: string,
    deliveryKey?: string,
  ) {
    const marker = notification.therapyReturn;
    if (!marker || marker.authorId !== userId || !validateObjectId(userId))
      return 'ineligible' as const;
    const db = this.notificationModel.db.db;
    const row = await new TherapyRequestRelations(db).read(marker.requestId);
    const user = await db
      .collection('users')
      .findOne({ _id: oid(userId) }, { projection: { roles: 1 } });
    if (
      !row ||
      originalCreator(row) !== userId ||
      !user?.roles?.some(
        (role: Role) => role === Role.Admin || role === Role.Editor,
      ) ||
      !row.returnNotifications?.some(
        (event) =>
          String(event.notificationId) === String(notification._id) &&
          event.state !== 'ineligible' &&
          event.authorId === userId &&
          event.assignmentRevision === marker.assignmentRevision,
      )
    )
      return 'ineligible' as const;
    const relation = await new TherapyRequestRelations(db).classify(row);
    if (relation.kind === 'ordinary') return 'eligible' as const;
    if (relation.kind !== 'linked') return 'blocked' as const;
    const app = relation.application;
    if (
      !applicationAvailable({
        ...app,
        ...(deliveryKey && app.deliveryOperation?.key === deliveryKey
          ? { deliveryOperation: null }
          : {}),
      })
    )
      return 'blocked' as const;
    return user.roles.includes(Role.Admin) ||
      (!row.accepted &&
        !row.acceptancePending &&
        !row.acceptance &&
        !row.legacyHandoffAcceptance &&
        row.status !== 'archived' &&
        ['awaiting', 'needs_psychologist', 'revoked'].includes(
          app.handoff.state,
        ))
      ? ('eligible' as const)
      : ('ineligible' as const);
  }

  private async grantTherapyReturn(
    notification: NotificationDocument,
    userId: string,
  ) {
    if (!(await this.therapyReturnAudience(notification, userId))) return false;
    const db = this.notificationModel.db.db;
    const request = await new TherapyRequestRelations(db).read(
      notification.therapyReturn.requestId,
    );
    const write = async (deliveryKey?: string) => {
      if (
        !(await this.therapyReturnAudience(notification, userId, deliveryKey))
      )
        return false;
      const changed = await this.notificationModel.collection.updateOne(
        {
          _id: notification._id,
          dispatchClosed: { $ne: true },
          status: NotificationStatuses.ACTIVE,
          received: { $ne: oid(userId) },
        },
        { $addToSet: { received: oid(userId) } },
      );
      return changed.modifiedCount === 1;
    };
    const result =
      request?.sourceApplicationId instanceof Types.ObjectId
        ? (
            await runDeliveryOperation(
              db,
              request.sourceApplicationId,
              'notification_dispatch',
              { notificationId: String(notification._id), userId },
              (operation) => write(operation.key),
            )
          )?.value ?? false
        : await write();
    if (result)
      await isolateDeliveryRecovery('notification_status', () =>
        this.updateNotificationStatus(String(notification._id)),
      );
    return result;
  }

  async create(
    createData: CreateNotificationDto,
  ): Promise<NotificationDocument | false> {
    const validationResult = joiCreateNotificationSchema.validate(createData);

    if (!validationResult.error) {
      const startsAt =
        parseDateValue(validationResult.value.startsAt) ?? new Date();
      const finishAt =
        parseDateValue(validationResult.value.finishAt) ??
        new Date(
          startsAt.getTime() + NOTIFICATION_DAYS_LIFETIME * 24 * 60 * 60 * 1000,
        );

      const newNotificationData = {
        ...validationResult.value,
        startsAt,
        // NOTICE: finishAt = startAt + NOTIFICATION_DAYS_LIFETIME, if not set another
        finishAt,
        recipients: validationResult.value.recipients
          ? validationResult.value.recipients.map(valueToObjectId)
          : undefined,
      };

      const applicationReferences = applicationLinks(newNotificationData);
      if (!applicationReferences.length)
        return this.notificationModel.create(newNotificationData);
      const _id = new Types.ObjectId();
      return this.withApplicationReferences(
        applicationReferences,
        'notification_custom',
        { notificationId: String(_id) },
        () =>
          this.notificationModel.create({
            ...newNotificationData,
            _id,
            applicationReferences,
          }),
      );
    }

    return false;
  }

  // Trusted server-only entry point. Public DTO/Joi deliberately cannot set
  // event ownership, replace an event's audience or reopen its dispatch.
  async createApplicationEvent(
    data: CreateNotificationDto,
    event: {
      version: 1;
      kind: 'creation' | 'reply';
      eventId: string;
      applicationId: Types.ObjectId;
    },
  ): Promise<NotificationDocument | false> {
    const result = joiCreateNotificationSchema.validate(data);
    if (result.error || !data.recipients?.length) return false;
    const parent = await this.notificationModel.db
      .collection('applications')
      .findOne({
        _id: event.applicationId,
        trash: null,
        intakePending: { $exists: false },
        'deliveryOperation.kind': 'notification',
        'deliveryOperation.command.kind': event.kind,
        'deliveryOperation.command.eventId': event.eventId,
      });
    if (!parent) return false;
    const query = {
      'applicationEvent.kind': event.kind,
      'applicationEvent.eventId': event.eventId,
    };
    const existing = await this.notificationModel.findOne(query).exec();
    if (existing) return existing;
    const startsAt = parseDateValue(result.value.startsAt) ?? new Date();
    try {
      return await this.notificationModel.create({
        ...result.value,
        startsAt,
        finishAt:
          parseDateValue(result.value.finishAt) ??
          new Date(startsAt.getTime() + NOTIFICATION_DAYS_LIFETIME * 86400000),
        recipients: result.value.recipients.map(valueToObjectId),
        applicationEvent: event,
        dispatchClosed: false,
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      return await this.notificationModel.findOne(query).exec();
    }
  }

  async update(
    id: string,
    updateData: UpdateNotificationDto,
  ): Promise<NotificationDocument | false> {
    const validId = validateObjectId(id);
    if (!validId) return false;
    const validationResult = joiUpdateNotificationSchema.validate(updateData);

    if (!validationResult.error) {
      const updatePayload = { ...validationResult.value };
      if (
        Object.prototype.hasOwnProperty.call(updatePayload, 'message') &&
        !Object.prototype.hasOwnProperty.call(updatePayload, 'messageEntities')
      ) {
        updatePayload.messageEntities = [];
      }

      const recipients: Array<mongoose.Types.ObjectId> | undefined =
        updatePayload.recipients
          ? updatePayload.recipients.map(valueToObjectId)
          : undefined;

      const received: Array<mongoose.Types.ObjectId> | undefined =
        updatePayload.received
          ? updatePayload.received.map(valueToObjectId)
          : undefined;

      const existing = await this.notificationModel
        .findOne({
          _id: validId,
          applicationEvent: { $exists: false },
          therapyReturn: { $exists: false },
        })
        .select('+applicationReferences +dispatchClosed')
        .lean()
        .exec();
      if (!existing) return false;
      // Bot can hold an old copy until its grant arrives. A new dispatch
      // must have a different ID, even after the application is restored.
      if (
        existing.dispatchClosed &&
        updatePayload.status === NotificationStatuses.ACTIVE
      )
        applicationError(409, 'application_dispatch_closed');
      const references = [
        ...(existing.applicationReferences ?? []),
        ...applicationLinks(existing),
        ...applicationLinks({ ...existing, ...updatePayload }),
      ];
      const write = () =>
        this.notificationModel
          .findOneAndUpdate(
            {
              _id: validId,
              therapyReturn: { $exists: false },
              applicationEvent: { $exists: false },
              dispatchClosed: existing.dispatchClosed ?? { $ne: true },
            },
            {
              ...updatePayload,
              ...(existing.dispatchClosed
                ? { status: NotificationStatuses.INACTIVE }
                : {}),
              recipients,
              received,
              ...(references.length
                ? {
                    $addToSet: { applicationReferences: { $each: references } },
                  }
                : {}),
            },
          )
          .exec();
      return references.length
        ? this.withApplicationReferences(
            references,
            'notification_custom',
            { notificationId: id },
            write,
          )
        : write();
    }

    return false;
  }

  async addReceived(notificationId: string, userId: string): Promise<boolean> {
    const validNotificationId = validateObjectId(notificationId);
    if (!validNotificationId) return false;

    const user = await this.userService.getById(userId);
    if (!user) return false;

    // NOTICE: the user must still be in the audience by current roles.
    const notification = await this.notificationModel
      .findById(validNotificationId)
      .select(
        '+applicationEvent +dispatchClosed +applicationReferences +therapyReturn',
      )
      .exec();
    if (
      !notification ||
      notification.dispatchClosed ||
      !isNotificationAudience(notification, user)
    ) {
      return false;
    }

    if (notification.therapyReturn)
      return this.grantTherapyReturn(notification, String(user._id));

    const linkedIds = [
      ...(notification.applicationEvent
        ? [notification.applicationEvent.applicationId]
        : []),
      ...(notification.applicationReferences ?? []),
      ...applicationLinks(notification),
    ];
    if (linkedIds.length) {
      const ids = linkedIds;
      const result = await this.withApplicationReferences(
        ids,
        'notification_dispatch',
        {
          notificationId: validNotificationId,
          userId: String(user._id),
        },
        async () => {
          const granted = await this.notificationModel.collection.updateOne(
            {
              _id: notification._id,
              dispatchClosed: { $ne: true },
              received: { $ne: user._id },
            },
            { $addToSet: { received: user._id } },
          );
          return granted.modifiedCount === 1;
        },
      );
      if (result)
        await isolateDeliveryRecovery('notification_status', () =>
          this.updateNotificationStatus(validNotificationId),
        );
      return result;
    }

    // NOTICE: add user to received list; the filter makes the claim atomic.
    const updatedNotification = await this.notificationModel
      .findOneAndUpdate(
        {
          _id: validNotificationId,
          dispatchClosed: { $ne: true },
          received: {
            $not: { $elemMatch: { $eq: user._id } },
          },
        },
        {
          $addToSet: { received: user._id },
        },
      )
      .exec();

    if (!updatedNotification) {
      return false;
    }

    await this.updateNotificationStatus(validNotificationId);

    return true;
  }

  async updateNotificationStatus(notificationId: string) {
    const validId = validateObjectId(notificationId);
    if (!validId) return;
    const notification = await this.notificationModel.findById(validId);
    if (!notification) {
      return;
    }

    let isEveryoneWasNotified = false;
    const isTimeOver = notification.finishAt
      ? notification.finishAt < new Date()
      : false;

    if (!isTimeOver) {
      if (
        notification.recipients.length > 0 &&
        notification.recipients.length === notification.received.length
      ) {
        isEveryoneWasNotified =
          [...notification.recipients]
            .sort()
            .map((item) => item.toString())
            .join() ===
          [...notification.received]
            .sort()
            .map((item) => item.toString())
            .join();
      }
    }

    if (isEveryoneWasNotified || isTimeOver) {
      // A concurrent trash/purge may close or remove this copy after the
      // authorization. Never save a stale document or recreate a removed one.
      await this.notificationModel
        .updateOne(
          {
            _id: notification._id,
            status: notification.status,
            recipients: notification.recipients,
            received: notification.received,
            finishAt: notification.finishAt ?? null,
          },
          { $set: { status: NotificationStatuses.INACTIVE } },
        )
        .exec();
    }
  }

  async remove(id: string): Promise<boolean> {
    const validId = validateObjectId(id);
    if (!validId) return false;
    return !!(await this.notificationModel
      .findOneAndDelete({
        _id: validId,
        applicationEvent: { $exists: false },
        therapyReturn: { $exists: false },
      })
      .exec());
  }

  async recoverApplicationDispatches() {
    await recoverDeliveryOperations(
      this.notificationModel.db.db,
      ['notification_dispatch', 'notification_custom'],
      async (_row, operation) => {
        // addReceived itself is the atomic authorization. Recovery never grants
        // it again, regardless of whether the original caller saw the response.
        if (
          operation.uncertain &&
          !(await this.notificationModel.collection.findOne({
            _id: new Types.ObjectId(operation.command.notificationId),
            ...(operation.kind === 'notification_dispatch'
              ? { received: new Types.ObjectId(operation.command.userId) }
              : {}),
          }))
        )
          return false;
        if (operation.kind === 'notification_dispatch')
          await isolateDeliveryRecovery('notification_status', () =>
            this.updateNotificationStatus(operation.command.notificationId),
          );
      },
    );
  }

  private async withApplicationReferences<T>(
    ids: Types.ObjectId[],
    kind: string,
    command: Record<string, unknown>,
    write: () => Promise<T>,
  ): Promise<T | false> {
    ids = [...new Set(ids.map(String))]
      .sort()
      .map((id) => new Types.ObjectId(id));
    const dispatch = kind === 'notification_dispatch';
    const next = async (index: number): Promise<T | false> => {
      if (index === ids.length) return write();
      const parent = await this.notificationModel.db
        .collection('applications')
        .findOne(
          {
            _id: ids[index],
          },
          { projection: { _id: 1, trash: 1, intakePending: 1 } },
        );
      // Only historical dispatch may outlive its parent. New dependencies
      // require an inbox parent, including after a successful purge.
      if (!parent && dispatch) return next(index + 1);
      if (!parent || parent.trash || parent.intakePending !== undefined) {
        if (dispatch) return false;
        applicationError(404, 'application_not_found');
      }
      const result = await runDeliveryOperation(
        this.notificationModel.db.db,
        ids[index],
        kind,
        command,
        () => next(index + 1),
      );
      if (!result) {
        if (dispatch) return false;
        applicationError(409, 'application_busy');
      }
      return result.value;
    };
    return next(0);
  }
}
