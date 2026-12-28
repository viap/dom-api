import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  BeforeApplicationShutdown,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  inboxApplication,
  publishedApplication,
  applicationError,
} from '@/applications/application-inbox-policy';
import {
  runDeliveryOperation,
  recoverDeliveryOperations,
  isolateDeliveryRecovery,
} from '@/applications/application-delivery-operation';
import { applyPendingApplicationReply } from '@/applications/application-message-recovery';
import {
  finishApplicationNotification,
  initializeApplicationNotification,
  deliveryVersion,
  assignmentCollection,
} from '@/applications/application-delivery-lifecycle';
import { ReconcileApplicationDeliveryDto } from '@/applications/dto/application-message.dto';
import { ApplicationMessagingPolicyService } from '@/common/application-messaging/application-messaging-policy.service';
import { UserContext } from '@/common/user-context/user-context.interface';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { parsePublicWebUrl } from '@/common/utils/web-origin';
import { NotificationsService } from '@/notifications/notifications.service';
import { TelegramContactService } from '@/telegram-contact/telegram-contact.service';
import { UsersService } from '@/users/users.service';
import { Role } from '@/roles/enums/roles.enum';
import {
  ClaimApplicationMessageDto,
  CreateApplicationMessageDto,
  ListApplicationMessageThreadsDto,
  ReceiveApplicationReplyDto,
  ReportApplicationMessageDto,
} from './dto/application-message.dto';
import {
  ApplicationMessageDirection,
  ApplicationMessageStatus,
} from './enums/application-message.enum';
import {
  ApplicationMessage,
  ApplicationMessageDocument,
} from './schemas/application-message.schema';
import { Application, ApplicationDocument } from './schemas/application.schema';
import { PreferredContactType } from './types/preferred-contact.type';
import { ApplicationNotificationRoutesService } from './notification-routing/application-notification-routes.service';

const DELIVERY_LEASE_MS = 2 * 60 * 1000;
const APPLICATION_THREAD_PAGE_SIZE = 10;

export type MessageRecoveryQueue =
  | 'reply_parents'
  | 'pending_replies'
  | 'creation_notifications'
  | 'reply_notifications'
  | 'expired_messages';

// Share the complete page with explain tests, including the source policy.
export function messageRecoveryPage(
  name: MessageRecoveryQueue,
  after?: Types.ObjectId,
  now = new Date(),
) {
  const queues = {
    reply_parents: {
      collection: 'applications',
      filter: {
        ...publishedApplication(),
        replyOperation: { $exists: true, $ne: null },
      },
    },
    pending_replies: {
      collection: 'application_messages',
      filter: { replyEffect: 'pending' as const },
    },
    creation_notifications: {
      collection: 'applications',
      filter: {
        ...inboxApplication(),
        creationProtocolVersion: 1,
        'initialNotification.state': 'pending',
      },
    },
    reply_notifications: {
      collection: 'application_messages',
      filter: { 'notification.state': 'pending' },
    },
    expired_messages: {
      collection: 'application_messages',
      filter: {
        status: ApplicationMessageStatus.Sending,
        $or: [
          { claimedAt: { $lte: new Date(now.getTime() - DELIVERY_LEASE_MS) } },
          { claimedAt: null },
        ],
      },
    },
  };
  const queue = queues[name];
  return {
    collection: queue.collection,
    filter: { ...queue.filter, ...(after ? { _id: { $gt: after } } : {}) },
    sort: { _id: 1 } as const,
    limit: 100,
  };
}

type MongoDuplicateError = { code?: number };
type ApplicationMessageViewSource = {
  _id: unknown;
  applicationId: unknown;
  direction: ApplicationMessageDirection;
  text: string;
  status: ApplicationMessageStatus;
  senderUserId?: unknown;
  senderDisplayName?: string;
  telegramMessageId?: number;
  deliveryErrorCode?: string;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type ApplicationThreadAggregate = {
  _id: Types.ObjectId | string;
  lastMessageAt: Date;
};

type ApplicationThreadSource = {
  _id: unknown;
  formType: string;
  source?: { entityType?: string };
  applicant?: { name?: string };
  payload?: Record<string, unknown>;
  createdAt: Date | string;
};

type TelegramApplicantIdentity = {
  displayName?: string;
  username?: string;
};

function isDuplicateKeyError(error: unknown): error is MongoDuplicateError {
  return (error as MongoDuplicateError | null)?.code === 11000;
}

function normalizeDisplayName(value: string | undefined): string {
  return (value || '').replace(/\s+/gu, ' ').trim().slice(0, 129) || 'DOM';
}

function normalizeApplicantName(value: string | undefined): string | undefined {
  return (value || '').replace(/\s+/gu, ' ').trim().slice(0, 150) || undefined;
}

function resolveApplicantDisplayName(
  applicationName: string | undefined,
  identity: TelegramApplicantIdentity | null | undefined,
): string | undefined {
  return (
    normalizeApplicantName(applicationName) ||
    normalizeApplicantName(identity?.displayName) ||
    (identity?.username?.trim() ? `@${identity.username.trim()}` : undefined)
  );
}

function getInitialApplicationMessage(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  const value =
    typeof payload?.message === 'string'
      ? payload.message
      : typeof payload?.requestText === 'string'
      ? payload.requestText
      : undefined;
  return value?.trim() || undefined;
}

@Injectable()
export class ApplicationMessagesService
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private shutdownStarted = false;
  private timer?: NodeJS.Timeout;
  private recovery?: Promise<void>;
  private stopping = false;
  private clock = () => new Date();
  private readonly scanPositions = new Map<string, Types.ObjectId>();

  setClock(clock: () => Date) {
    this.clock = clock;
  }

  private async scan(name: MessageRecoveryQueue) {
    const after = this.scanPositions.get(name);
    const page = messageRecoveryPage(name, after);
    const rows = this.applicationModel.db.db.collection(page.collection);
    let batch = await rows
      .find(page.filter)
      .sort(page.sort)
      .limit(page.limit)
      .toArray();
    if (!batch.length && after) {
      const first = messageRecoveryPage(name);
      batch = await rows
        .find(first.filter)
        .sort(first.sort)
        .limit(first.limit)
        .toArray();
    }
    if (batch.length) this.scanPositions.set(name, batch[batch.length - 1]._id);
    else this.scanPositions.delete(name);
    return batch;
  }
  private readonly logger = new Logger(ApplicationMessagesService.name);
  private readonly publicWebOrigin: string;

  constructor(
    @InjectModel(ApplicationMessage.name)
    private readonly messageModel: Model<ApplicationMessageDocument>,
    @InjectModel(Application.name)
    private readonly applicationModel: Model<ApplicationDocument>,
    private readonly telegramContactService: TelegramContactService,
    private readonly usersService: UsersService,
    private readonly notificationRoutesService: ApplicationNotificationRoutesService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly messagingPolicy: ApplicationMessagingPolicyService,
  ) {
    this.publicWebOrigin = parsePublicWebUrl(
      configService.get<string>('PUBLIC_WEB_URL'),
    );
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.shutdownStarted) return;
    this.stopping = false;
    const connected = !!this.messageModel.db?.db;
    this.recovery = connected
      ? isolateDeliveryRecovery('application_delivery_startup', () =>
          this.sweep(),
        )
      : isolateDeliveryRecovery('disabled_messaging_startup', () =>
          this.cancelDisabledMessages(),
        );
    await this.recovery;
    this.recovery = undefined;
    if (this.stopping || !connected) return;
    this.timer = setInterval(() => {
      if (this.recovery) return;
      this.recovery = this.sweep()
        .catch((error) =>
          this.logger.error(`application_delivery_recovery:${error.name}`),
        )
        .finally(() => {
          this.recovery = undefined;
        });
    }, 1000);
    this.timer.unref();
  }

  private async cancelDisabledMessages() {
    if (this.messagingPolicy.enabled) return;
    await Promise.all([
      this.messageModel
        .updateMany(
          { status: ApplicationMessageStatus.Pending },
          {
            $set: {
              status: ApplicationMessageStatus.Failed,
              deliveryErrorCode: 'messaging_disabled',
            },
          },
        )
        .exec(),
      this.messageModel
        .updateMany(
          { status: ApplicationMessageStatus.Sending },
          {
            $set: {
              status: ApplicationMessageStatus.Unknown,
              deliveryErrorCode: 'messaging_disabled_during_delivery',
            },
          },
        )
        .exec(),
    ]);
  }

  async getThread(applicationId: string, trash = false, actor?: UserContext) {
    if (trash && !actor?.roles.includes(Role.Admin))
      throw new ForbiddenException();
    const application = await this.getApplication(applicationId, trash);
    const contact = application.applicant?.preferredContact;
    const available = contact?.type === PreferredContactType.TelegramIdentity;
    const identity = available
      ? await this.telegramContactService.getIdentityForMessaging(
          contact.identityId.toString(),
        )
      : null;
    const applicantDisplayName = resolveApplicantDisplayName(
      application.applicant?.name,
      identity,
    );
    const messages = await this.messageModel
      .find({ applicationId: application._id })
      .sort({ createdAt: 1 })
      .lean()
      .exec();

    return {
      enabled: !trash && this.messagingPolicy.enabled,
      available,
      ...(applicantDisplayName ? { applicantDisplayName } : {}),
      messages: messages.map((message) => this.toAdminMessage(message)),
    };
  }

  async createOutbound(
    applicationId: string,
    dto: CreateApplicationMessageDto,
    userContext: UserContext,
  ) {
    this.assertEnabled();
    const application = await this.getApplication(applicationId);
    const contact = application.applicant?.preferredContact;
    if (contact?.type !== PreferredContactType.TelegramIdentity) {
      throw new BadRequestException(
        'Official Telegram messaging requires a verified identity',
      );
    }

    const identity = await this.telegramContactService.getIdentityForMessaging(
      contact.identityId.toString(),
    );
    if (!identity) {
      throw new BadRequestException(
        'Verified Telegram identity is unavailable',
      );
    }

    const text = dto.text.trim();
    const existing = await this.messageModel
      .findOne({ clientMessageId: dto.clientMessageId })
      .exec();
    if (existing) {
      this.assertIdempotentMatch(
        existing,
        applicationId,
        userContext.userId,
        text,
      );
      return this.toAdminMessage(existing);
    }

    const sender = await this.usersService.getById(userContext.userId);
    if (!sender) throw new UnauthorizedException('Current user is unavailable');

    const result = await runDeliveryOperation(
      this.applicationModel.db.db,
      new Types.ObjectId(applicationId),
      'message_queue',
      { clientMessageId: dto.clientMessageId },
      async () => {
        try {
          const created = await this.messageModel.create({
            applicationId: application._id,
            telegramIdentityId: identity._id,
            direction: ApplicationMessageDirection.Outbound,
            text,
            status: ApplicationMessageStatus.Pending,
            senderUserId: sender._id,
            senderDisplayName: normalizeDisplayName(sender.name),
            clientMessageId: dto.clientMessageId,
          });
          return this.toAdminMessage(created);
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
          const raced = await this.messageModel
            .findOne({ clientMessageId: dto.clientMessageId })
            .exec();
          if (!raced) throw error;
          this.assertIdempotentMatch(
            raced,
            applicationId,
            userContext.userId,
            text,
          );
          return this.toAdminMessage(raced);
        }
      },
      {
        expected: {
          visibilityRevision: application.visibilityRevision ?? {
            $in: [null, 0],
          },
        },
      },
    );
    if (!result) applicationError(409, 'application_busy');
    return result.value;
  }

  async claimNext(_dto: ClaimApplicationMessageDto) {
    void _dto;
    if (!this.messagingPolicy.enabled) return { enabled: false, message: null };

    await this.sweepExpired();
    const candidates = this.messageModel
      .find({ status: ApplicationMessageStatus.Pending })
      .sort({ createdAt: 1, _id: 1 })
      .cursor({ batchSize: 100 });
    try {
      for await (const message of candidates) {
        const identity =
          await this.telegramContactService.getIdentityForMessaging(
            String(message.telegramIdentityId),
          );
        const result = await runDeliveryOperation(
          this.applicationModel.db.db,
          message.applicationId,
          'message_claim',
          { messageId: String(message._id) },
          async () => {
            const claimed = await this.messageModel
              .findOneAndUpdate(
                { _id: message._id, status: ApplicationMessageStatus.Pending },
                {
                  $set: identity
                    ? {
                        status: ApplicationMessageStatus.Sending,
                        claimedAt: this.clock(),
                      }
                    : {
                        status: ApplicationMessageStatus.Failed,
                        deliveryErrorCode: 'telegram_identity_missing',
                      },
                },
                { new: true },
              )
              .exec();
            if (!identity || !claimed) return null;
            return {
              id: String(message._id),
              applicationId: String(message.applicationId),
              privateChatId: identity.privateChatId,
              text: `DOM — ${normalizeDisplayName(
                message.senderDisplayName,
              )}\n\n${message.text}`,
            };
          },
        );
        if (result?.value) return { enabled: true, message: result.value };
      }
      return { enabled: true, message: null };
    } finally {
      await candidates.close();
    }
  }

  async reportDelivery(dto: ReportApplicationMessageDto) {
    return this.reportDeliveryAttempt(dto, true);
  }

  private async reportDeliveryAttempt(
    dto: ReportApplicationMessageDto,
    retryOnRace: boolean,
  ) {
    const messageId = validateObjectId(dto.messageId);
    if (!messageId) throw new NotFoundException('Invalid message ID');

    const existing = await this.messageModel.findById(messageId).exec();
    if (!existing) throw new NotFoundException('Application message not found');
    if (existing.status === ApplicationMessageStatus.Sent) {
      if (
        dto.status === ApplicationMessageStatus.Sent &&
        existing.telegramMessageId === dto.telegramMessageId
      ) {
        return this.toAdminMessage(existing);
      }
      throw new ConflictException('Application message delivery is terminal');
    }
    if (existing.status === ApplicationMessageStatus.Failed) {
      if (
        dto.status === ApplicationMessageStatus.Failed &&
        existing.deliveryErrorCode === dto.errorCode
      ) {
        return this.toAdminMessage(existing);
      }
      throw new ConflictException('Application message delivery is terminal');
    }
    if (
      existing.status === ApplicationMessageStatus.Unknown &&
      dto.status === ApplicationMessageStatus.Unknown
    ) {
      return this.toAdminMessage(existing);
    }
    if (
      existing.status !== ApplicationMessageStatus.Sending &&
      existing.status !== ApplicationMessageStatus.Unknown
    ) {
      throw new ConflictException('Application message is not being delivered');
    }

    const set: Record<string, unknown> = { status: dto.status };
    if (dto.status === ApplicationMessageStatus.Sent) {
      set.telegramMessageId = dto.telegramMessageId;
      set.sentAt = new Date();
    } else {
      set.deliveryErrorCode = dto.errorCode;
    }

    const unset: Record<string, 1> = {};
    if (dto.status === ApplicationMessageStatus.Sent) {
      unset.deliveryErrorCode = 1;
    } else {
      unset.telegramMessageId = 1;
      unset.sentAt = 1;
    }
    const updated = await this.messageModel
      .findOneAndUpdate(
        {
          _id: messageId,
          status: { $in: [existing.status] },
        },
        { $set: set, $unset: unset },
        { new: true },
      )
      .exec();
    if (!updated) {
      if (retryOnRace) {
        return this.reportDeliveryAttempt(dto, false);
      }
      throw new ConflictException('Application message report raced');
    }
    return this.toAdminMessage(updated);
  }

  async listThreads(dto: ListApplicationMessageThreadsDto) {
    const page = dto.page ?? 0;
    if (!this.messagingPolicy.enabled) {
      return { enabled: false, threads: [], page, hasMore: false };
    }

    const identity = await this.telegramContactService.findIdentityForReply(
      dto.telegramUserId,
      dto.privateChatId,
    );
    if (!identity) {
      return { enabled: true, threads: [], page, hasMore: false };
    }

    const applicationId = dto.applicationId
      ? validateObjectId(dto.applicationId)
      : undefined;
    if (dto.applicationId && !applicationId) {
      return { enabled: true, threads: [], page, hasMore: false };
    }

    const match: Record<string, unknown> = {
      telegramIdentityId: identity._id,
      ...(applicationId
        ? { applicationId: new Types.ObjectId(applicationId) }
        : {}),
    };
    const grouped = (await this.messageModel
      .aggregate([
        { $match: match },
        {
          $lookup: {
            from: 'applications',
            localField: 'applicationId',
            foreignField: '_id',
            as: 'source',
          },
        },
        {
          $match: {
            'source.0': { $exists: true },
            'source.intakePending': { $exists: false },
          },
        },
        {
          $group: {
            _id: '$applicationId',
            lastMessageAt: { $max: '$createdAt' },
            outboundCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      {
                        $eq: [
                          '$direction',
                          ApplicationMessageDirection.Outbound,
                        ],
                      },
                      { $eq: ['$status', ApplicationMessageStatus.Sent] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
        { $match: { outboundCount: { $gt: 0 } } },
        { $sort: { lastMessageAt: -1, _id: -1 } },
        { $skip: page * APPLICATION_THREAD_PAGE_SIZE },
        { $limit: APPLICATION_THREAD_PAGE_SIZE + 1 },
      ])
      .exec()) as Array<ApplicationThreadAggregate>;

    const visible = grouped.slice(0, APPLICATION_THREAD_PAGE_SIZE);
    const applications = visible.length
      ? ((await this.applicationModel
          .find({
            ...publishedApplication(),
            _id: { $in: visible.map((thread) => thread._id) },
          })
          .lean()
          .exec()) as Array<ApplicationThreadSource>)
      : [];
    const applicationsById = new Map(
      applications.map((application) => [String(application._id), application]),
    );
    const selectedMessages =
      applicationId && visible.length
        ? await this.messageModel
            .find({
              applicationId: new Types.ObjectId(applicationId),
              telegramIdentityId: identity._id,
              $or: [
                { direction: ApplicationMessageDirection.Inbound },
                {
                  direction: ApplicationMessageDirection.Outbound,
                  status: ApplicationMessageStatus.Sent,
                },
              ],
            })
            .sort({ createdAt: 1 })
            .lean()
            .exec()
        : [];
    const threads = visible.flatMap((thread) => {
      const application = applicationsById.get(String(thread._id));
      if (!application) return [];
      const applicantDisplayName = resolveApplicantDisplayName(
        application.applicant?.name,
        identity,
      );
      const initialMessage = getInitialApplicationMessage(application.payload);
      return [
        {
          applicationId: String(application._id),
          formType: application.formType,
          ...(application.source?.entityType
            ? { sourceEntityType: application.source.entityType }
            : {}),
          ...(applicantDisplayName ? { applicantDisplayName } : {}),
          createdAt: new Date(application.createdAt).toISOString(),
          lastMessageAt: new Date(thread.lastMessageAt).toISOString(),
          ...(applicationId
            ? {
                ...(initialMessage ? { initialMessage } : {}),
                messages: selectedMessages.map((message) =>
                  this.toThreadMessage(message),
                ),
              }
            : {}),
        },
      ];
    });

    return {
      enabled: true,
      threads,
      page,
      hasMore: grouped.length > APPLICATION_THREAD_PAGE_SIZE,
    };
  }

  async receiveReply(dto: ReceiveApplicationReplyDto) {
    this.assertEnabled();
    if (Boolean(dto.replyToTelegramMessageId) === Boolean(dto.applicationId)) {
      return { accepted: false };
    }
    const identity = await this.telegramContactService.findIdentityForReply(
      dto.telegramUserId,
      dto.privateChatId,
    );
    if (!identity) return { accepted: false };

    const validApplicationId = dto.applicationId
      ? validateObjectId(dto.applicationId)
      : undefined;
    if (dto.applicationId && !validApplicationId) return { accepted: false };

    const outboundQuery = this.messageModel.findOne({
      telegramIdentityId: identity._id,
      direction: ApplicationMessageDirection.Outbound,
      status: ApplicationMessageStatus.Sent,
      ...(dto.replyToTelegramMessageId
        ? { telegramMessageId: dto.replyToTelegramMessageId }
        : { applicationId: validApplicationId }),
    });
    const outbound = dto.applicationId
      ? await outboundQuery.sort({ createdAt: -1 }).exec()
      : await outboundQuery.exec();
    if (!outbound) return { accepted: false };
    const parent = await this.applicationModel
      .findOne({
        _id: outbound.applicationId,
        ...publishedApplication(),
      })
      .lean()
      .exec();
    if (!parent) return { accepted: false };

    const text = dto.text?.trim() || '';
    if (!text) {
      return {
        accepted: true,
        stored: false,
        reason: 'text_required',
        applicationId: outbound.applicationId.toString(),
      };
    }

    const key = {
      telegramIdentityId: identity._id,
      telegramMessageId: dto.telegramMessageId,
      direction: ApplicationMessageDirection.Inbound,
    };
    const address = dto.applicationId
      ? { kind: 'selected' as const, value: validApplicationId }
      : {
          kind: 'native' as const,
          value: String(dto.replyToTelegramMessageId),
        };
    const acknowledge = (row: ApplicationMessageDocument) => {
      const savedAddress =
        row.replyAddress ??
        (row.replyToTelegramMessageId
          ? { kind: 'native', value: String(row.replyToTelegramMessageId) }
          : { kind: 'selected', value: String(row.applicationId) });
      if (
        String(row.applicationId) !== String(outbound.applicationId) ||
        String(row.telegramIdentityId) !== String(identity._id) ||
        row.text !== text ||
        savedAddress.kind !== address.kind ||
        savedAddress.value !== address.value
      ) {
        throw new ConflictException('application_reply_conflict');
      }
      return {
        accepted: true,
        stored: true,
        applicationId: String(row.applicationId),
      };
    };
    const find = () =>
      this.messageModel.findOne(key).select('+replyAddress').exec();
    const existing = await find();
    if (existing) return acknowledge(existing);
    try {
      const created = await this.messageModel.create({
        ...key,
        applicationId: outbound.applicationId,
        text,
        status: ApplicationMessageStatus.Received,
        replyEffect: 'pending',
        replyAddress: address,
        replySourceId: outbound._id,
        ...(dto.replyToTelegramMessageId
          ? { replyToTelegramMessageId: dto.replyToTelegramMessageId }
          : {}),
        receivedAt: this.clock(),
      });
      return acknowledge(created);
    } catch (error) {
      const confirmed = await find();
      if (confirmed) return acknowledge(confirmed);
      throw error;
    }
  }

  beforeApplicationShutdown() {
    this.shutdownStarted = true;
    return this.onApplicationShutdown();
  }
  async onApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.recovery;
  }

  async sweepExpired() {
    const now = this.clock();
    const page = messageRecoveryPage(
      'expired_messages',
      this.scanPositions.get('expired_messages'),
      now,
    );
    const rows = await this.messageModel
      .find(page.filter)
      .sort(page.sort)
      .limit(page.limit)
      .lean()
      .exec();
    // Продвигаемся и после отказа строки; следующий проход вернётся к началу.
    if (rows.length)
      this.scanPositions.set('expired_messages', rows[rows.length - 1]._id);
    else this.scanPositions.delete('expired_messages');
    for (const row of rows) {
      await isolateDeliveryRecovery('message_expiry_row', () =>
        this.messageModel
          .updateOne(
            {
              _id: row._id,
              status: ApplicationMessageStatus.Sending,
              claimedAt: row.claimedAt ?? null,
            },
            {
              $set: {
                status: ApplicationMessageStatus.Unknown,
                deliveryErrorCode: row.claimedAt
                  ? 'delivery_lease_expired'
                  : 'delivery_claim_time_missing',
              },
            },
          )
          .exec(),
      );
    }
  }

  async sweep() {
    const db = this.applicationModel.db.db;
    await this.cancelDisabledMessages();
    await this.sweepExpired();
    await this.notificationsService.recoverApplicationDispatches();
    await recoverDeliveryOperations(
      db,
      ['message_queue', 'message_claim', 'notification', 'reconciliation'],
      async (row, op) => {
        if (op.uncertain) {
          const confirmed =
            op.kind === 'notification'
              ? await db.collection('notifications').findOne({
                  'applicationEvent.kind': op.command.kind,
                  'applicationEvent.eventId': op.command.eventId,
                  'applicationEvent.applicationId': row._id,
                })
              : op.kind === 'message_queue'
              ? await db.collection('application_messages').findOne({
                  clientMessageId: op.command.clientMessageId,
                  applicationId: row._id,
                })
              : op.kind === 'message_claim'
              ? await db.collection('application_messages').findOne({
                  _id: new Types.ObjectId(op.command.messageId),
                  status: { $ne: 'pending' },
                })
              : await db
                  .collection<any>(
                    op.command.kind === 'message'
                      ? 'application_messages'
                      : assignmentCollection,
                  )
                  .findOne({
                    _id:
                      op.command.kind === 'message'
                        ? new Types.ObjectId(op.command.deliveryId)
                        : op.command.deliveryId,
                    'reconciliation.operationId': op.command.operationId,
                  });
          if (!confirmed) return false;
        }
        if (op.kind === 'notification')
          await finishApplicationNotification(
            db,
            row._id,
            this.notificationsService,
            this.notificationRoutesService,
            this.publicWebOrigin,
            op.command.kind === 'reply'
              ? new Types.ObjectId(op.command.eventId)
              : undefined,
          );
      },
    );
    const parents = await this.scan('reply_parents');
    for (const parent of parents)
      await isolateDeliveryRecovery('reply_parent_row', () =>
        applyPendingApplicationReply(db, parent._id),
      );
    const pending = await this.scan('pending_replies');
    pending.sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
        String(a._id).localeCompare(String(b._id)),
    );
    for (const row of pending)
      await isolateDeliveryRecovery('pending_reply_row', () =>
        applyPendingApplicationReply(db, row.applicationId),
      );
    const creations = await this.scan('creation_notifications');
    for (const row of creations)
      await isolateDeliveryRecovery('creation_notification_row', () =>
        initializeApplicationNotification(
          db,
          row._id,
          this.notificationsService,
          this.notificationRoutesService,
          row.initialNotification.targetTitle,
          this.publicWebOrigin,
        ),
      );
    const notifications = await this.scan('reply_notifications');
    for (const row of notifications)
      await isolateDeliveryRecovery('reply_notification_row', () =>
        runDeliveryOperation(
          db,
          row.applicationId,
          'notification',
          { kind: 'reply', eventId: String(row._id) },
          async () => {
            await finishApplicationNotification(
              db,
              row.applicationId,
              this.notificationsService,
              this.notificationRoutesService,
              this.publicWebOrigin,
              row._id,
            );
          },
          { hidden: true },
        ),
      );
  }

  async reconcileDelivery(
    applicationId: string,
    dto: ReconcileApplicationDeliveryDto,
    actor: UserContext,
  ) {
    if (!actor.roles.includes(Role.Admin)) throw new ForbiddenException();
    const validId = validateObjectId(applicationId);
    if (!validId) applicationError(404, 'application_not_found');
    const db = this.applicationModel.db.db;
    const id = new Types.ObjectId(validId);
    const parent = await db
      .collection('applications')
      .findOne({ _id: id, ...publishedApplication() });
    if (!parent) applicationError(404, 'application_not_found');
    const messageId =
      dto.kind === 'message' ? validateObjectId(dto.deliveryId) : null;
    if (dto.kind === 'message' && !messageId)
      applicationError(400, 'application_command_invalid');
    const collection = db.collection<any>(
      dto.kind === 'message' ? 'application_messages' : assignmentCollection,
    );
    const target = {
      _id:
        dto.kind === 'message' ? new Types.ObjectId(messageId) : dto.deliveryId,
      applicationId: dto.kind === 'message' ? id : String(id),
    };
    const fingerprint = JSON.stringify([
      dto.operationId,
      dto.kind,
      dto.deliveryId,
      dto.expectedDeliveryVersion,
      dto.basis,
    ]);
    const receipt = () => ({
      operationId: dto.operationId,
      applicationId: validId,
      action: 'delivery_reconciliation',
      state: 'completed',
    });
    const findReceipt = async () => {
      const [message, assignment] = await Promise.all([
        db.collection('application_messages').findOne({
          applicationId: id,
          'reconciliation.operationId': dto.operationId,
        }),
        db.collection(assignmentCollection).findOne({
          applicationId: String(id),
          'reconciliation.operationId': dto.operationId,
        }),
      ]);
      const prior = (message ?? assignment)?.reconciliation;
      if (
        prior &&
        (prior.actorId !== actor.userId || prior.fingerprint !== fingerprint)
      )
        applicationError(409, 'application_operation_conflict');
      return !!prior;
    };
    if (await findReceipt()) return receipt();
    if (this.configService.get<string>('APPLICATION_TRASH_ENABLED') !== 'true')
      applicationError(403, 'application_feature_disabled');
    const result = await runDeliveryOperation(
      db,
      id,
      'reconciliation',
      { ...dto, actorId: actor.userId, fingerprint },
      async () => {
        if (await findReceipt()) return receipt();
        const row = await collection.findOne(target);
        if (!row) applicationError(404, 'application_not_found');
        if (row.reconciliation?.operationId === dto.operationId) {
          if (
            row.reconciliation.actorId !== actor.userId ||
            row.reconciliation.fingerprint !== fingerprint
          )
            applicationError(409, 'application_operation_conflict');
        } else {
          if (deliveryVersion(dto.kind, row) !== dto.expectedDeliveryVersion)
            applicationError(409, 'application_version_conflict');
          if (
            row.reconciliation ||
            (dto.kind === 'message'
              ? row.status !== 'unknown'
              : row.result?.outcome !== 'unknown')
          )
            applicationError(409, 'application_delivery_unresolved');
          const changed = await collection.updateOne(
            {
              ...target,
              reconciliation: null,
              ...(dto.kind === 'message'
                ? { status: 'unknown' }
                : { 'result.outcome': 'unknown' }),
            },
            {
              $set: {
                reconciliation: {
                  operationId: dto.operationId,
                  actorId: actor.userId,
                  fingerprint,
                  basis: dto.basis,
                  at: this.clock(),
                },
              },
            },
          );
          if (!changed.matchedCount)
            applicationError(409, 'application_version_conflict');
        }
        return receipt();
      },
      { hidden: true },
    );
    if (!result) applicationError(409, 'application_busy');
    return result.value;
  }

  private async getApplication(
    applicationId: string,
    trash = false,
  ): Promise<ApplicationDocument> {
    const validApplicationId = validateObjectId(applicationId);
    if (!validApplicationId) {
      throw new NotFoundException('Invalid application ID format');
    }
    const application = await this.applicationModel
      .findOne({
        _id: validApplicationId,
        ...publishedApplication(),
        trash: trash ? { $ne: null } : null,
      })
      .lean()
      .exec();
    if (!application) throw new NotFoundException('Application not found');
    return application as ApplicationDocument;
  }

  private assertIdempotentMatch(
    message: ApplicationMessageDocument,
    applicationId: string,
    senderUserId: string,
    text: string,
  ): void {
    const normalizedApplicationId = validateObjectId(applicationId);
    if (
      !normalizedApplicationId ||
      message.applicationId.toString() !== normalizedApplicationId ||
      message.senderUserId?.toString() !== senderUserId ||
      message.text !== text
    ) {
      throw new ConflictException(
        'clientMessageId was already used for another message',
      );
    }
  }

  private assertEnabled(): void {
    if (!this.messagingPolicy.enabled) {
      throw new ServiceUnavailableException(
        'Application Telegram messaging is disabled',
      );
    }
  }

  private toAdminMessage(
    message: ApplicationMessageDocument | Record<string, unknown>,
  ) {
    const value = message as unknown as ApplicationMessageViewSource;
    return {
      id: String(value._id),
      applicationId: String(value.applicationId),
      direction: value.direction,
      text: value.text,
      status: value.status,
      ...(value.senderUserId
        ? { senderUserId: String(value.senderUserId) }
        : {}),
      ...(value.senderDisplayName
        ? { senderDisplayName: value.senderDisplayName }
        : {}),
      ...(value.telegramMessageId
        ? { telegramMessageId: value.telegramMessageId }
        : {}),
      ...(value.deliveryErrorCode
        ? { deliveryErrorCode: value.deliveryErrorCode }
        : {}),
      createdAt: new Date(value.createdAt).toISOString(),
      updatedAt: new Date(value.updatedAt).toISOString(),
    };
  }

  private toThreadMessage(
    message: ApplicationMessageDocument | Record<string, unknown>,
  ) {
    const value = message as unknown as ApplicationMessageViewSource;
    return {
      direction: value.direction,
      text: value.text,
      ...(value.senderDisplayName
        ? { senderDisplayName: value.senderDisplayName }
        : {}),
      createdAt: new Date(value.createdAt).toISOString(),
    };
  }
}
