import { EventRegistrationService } from '@/events/event-registration.service';
import {
  BadRequestException,
  HttpException,
  ConflictException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import {
  parsePaginationLimit,
  parsePaginationOffset,
} from '@/common/utils/pagination';
import {
  safeFindParams,
  validateObjectId,
} from '@/common/utils/mongo-sanitizer';
import { UsersService } from '@/users/users.service';
import { DomainsService } from '@/domains/domains.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { NotificationTypes } from '@/notifications/enums/notification-types.enum';
import { parsePublicWebUrl } from '@/common/utils/web-origin';
import { CreateApplicationDto } from './dto/create-application.dto';
import { CreatePublicApplicationDto } from './dto/create-public-application.dto';
import { UpdateApplicationDto } from './dto/update-application.dto';
import { ApplicationFormType } from './enums/application-form-type.enum';
import { ApplicationStatus } from './enums/application-status.enum';
import { ApplicationQueryParams } from './types/query-params.interface';
import { Application, ApplicationDocument } from './schemas/application.schema';
import {
  PreferredContact,
  PreferredContactInput,
  PreferredContactType,
} from './types/preferred-contact.type';
import { TelegramContactService } from '@/telegram-contact/telegram-contact.service';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import { ApplicationMessagingPolicyService } from '@/common/application-messaging/application-messaging-policy.service';
import {
  buildApplicationAdminUrl,
  formatApplicationNotification,
} from './application-notification';
import {
  ApplicationContextResolver,
  ApplicationSourceContext,
  PAYLOAD_TARGET_KEY,
  toApplicationIdString,
} from './application-context-resolver.service';
import { ApplicationNotificationRoutesService } from './notification-routing/application-notification-routes.service';
import {
  applicationTelegramContact,
  assignmentDelayMs,
  canCoordinate,
  commandDigest,
  coordinatorRoles,
  editedPayload,
  noteToAppend,
} from './application-editor';
import {
  ApplicationHandoffService,
  assignmentNotice,
} from './application-handoff.service';
import {
  ApplicationEditorOperation,
  ApplicationEditorOperationDocument,
} from './schemas/application-editor-operation.schema';
import {
  PublicApplicationDto,
  publicApplicationDto,
} from '@/applications/dto/public-application.dto';
import {
  applicationCapabilities,
  applicationError,
  inboxApplication,
  publishedApplication,
  inboxVisible,
  statusControl,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import { Role } from '@/roles/enums/roles.enum';
import { quickStatusSchema } from '@/applications/schemas/joi.update-application.schema';
import { ApplicationAdminDto } from '@/applications/dto/application-admin.dto';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import {
  LifecycleCommand,
  RestoreApplicationCommand,
  PurgeApplicationCommand,
  TrashedApplicationDetail,
  TrashedApplication,
} from '@/applications/dto/application-lifecycle.dto';
import { UserContext } from '@/common/user-context/user-context.interface';
import { initializeApplicationNotification } from '@/applications/application-delivery-lifecycle';
import {
  EditorWriteAttempt,
  editorAttemptFilter,
  editorOwnerStopped,
  startEditorExecution,
  terminalEditorError,
} from '@/applications/application-write-attempt';

export function applicationRecoveryQuery(
  model: Model<ApplicationDocument>,
  stage: 'confirmation' | 'reserved' | 'initialization',
) {
  const filters = {
    confirmation: {
      ...publishedApplication(),
      activeSave: { $exists: true },
      reservation: null,
    },
    reserved: {
      'writeAttempt.phase': 'reserved',
      'writeAttempt.uncertain': { $ne: true },
      activeSave: null,
      reservation: null,
      registrationWrite: null,
      intakePending: { $exists: false },
    },
    initialization: {
      creationProtocolVersion: 1,
      'initialNotification.state': 'pending',
      intakePending: { $exists: false },
    },
  } as const;
  return model.find(filters[stage]).sort({ _id: 1 }).lean();
}

@Injectable()
export class ApplicationsService
  implements
    OnApplicationBootstrap,
    OnApplicationShutdown,
    BeforeApplicationShutdown
{
  private shutdownStarted = false;
  private readonly logger = new Logger(ApplicationsService.name);
  private readonly publicWebOrigin: string;
  private receiptTimer?: NodeJS.Timeout;
  private receiptSweep?: Promise<void>;
  // Keep only failed owner tokens from the preceding sweep. A new owner or a
  // successful read must not inherit an earlier transient failure.
  private failedEditorReads?: Set<string>;

  constructor(
    @InjectModel(Application.name)
    private applicationModel: Model<ApplicationDocument>,
    private readonly contextResolver: ApplicationContextResolver,
    private readonly domainsService: DomainsService,
    private usersService: UsersService,
    private readonly notificationRoutesService: ApplicationNotificationRoutesService,
    private notificationsService: NotificationsService,
    private telegramContactService: TelegramContactService,
    private readonly configService: ConfigService,
    private readonly messagingPolicy: ApplicationMessagingPolicyService,
    @InjectModel(ApplicationEditorOperation.name)
    private readonly operations: Model<ApplicationEditorOperationDocument>,
    private readonly handoffs: ApplicationHandoffService,
    @Optional() private readonly lifecycle?: ApplicationLifecycleService,
    private readonly registrations: EventRegistrationService = undefined,
  ) {
    this.publicWebOrigin = parsePublicWebUrl(
      configService.get<string>('PUBLIC_WEB_URL'),
    );
  }

  async onApplicationBootstrap() {
    if (this.shutdownStarted) return;
    const sweep = () => {
      if (this.receiptSweep) return;
      this.receiptSweep = this.reconcileReceipts()
        .catch(() => this.logger.warn('application_recovery_scan_failed'))
        .finally(() => {
          this.receiptSweep = undefined;
        });
      return this.receiptSweep;
    };
    this.receiptTimer = setInterval(sweep, 1000);
    this.receiptTimer.unref();
    await sweep();
  }

  async beforeApplicationShutdown() {
    this.shutdownStarted = true;
    await this.onApplicationShutdown();
  }

  async onApplicationShutdown() {
    clearInterval(this.receiptTimer);
    await this.receiptSweep;
  }

  private async reconcileReceipts() {
    const rows = applicationRecoveryQuery(
      this.applicationModel,
      'confirmation',
    ).cursor({ batchSize: 100 });
    try {
      for await (const row of rows) {
        try {
          await this.confirmSave(row);
        } catch {
          this.logger.warn('application_recovery_confirmation_failed');
        }
      }
    } finally {
      await rows.close();
    }
    const reserved = applicationRecoveryQuery(
      this.applicationModel,
      'reserved',
    ).cursor({ batchSize: 100 });
    const failedReads = new Set<string>();
    try {
      for await (const row of reserved) {
        const attempt = row.writeAttempt as EditorWriteAttempt;
        if (!editorOwnerStopped(attempt)) continue;
        try {
          if (attempt.cleanup) {
            await this.finishWriteAttempt(
              String(row._id),
              attempt,
              attempt.cleanup === 'reject'
                ? { code: attempt.rejection, status: attempt.rejectionStatus }
                : undefined,
            );
            continue;
          }
          await this.saveApplication(
            String(row._id),
            row.writeAttempt.command as UpdateApplicationDto,
            row.writeAttempt.actorId,
            attempt,
          );
        } catch (error) {
          // Once claimed, the owner token changes and this old token can no
          // longer match. A transient read gets one retry on the next sweep.
          if (!(error instanceof HttpException))
            failedReads.add(attempt.owner.token);
          this.logger.warn('application_recovery_editor_failed');
        }
      }
      this.failedEditorReads = failedReads;
    } finally {
      await reserved.close();
    }
    const pending = applicationRecoveryQuery(
      this.applicationModel,
      'initialization',
    ).cursor({ batchSize: 100 });
    try {
      for await (const row of pending) {
        try {
          await initializeApplicationNotification(
            this.applicationModel.db.db,
            row._id,
            this.notificationsService,
            this.notificationRoutesService,
            typeof row.initialNotification?.targetTitle === 'string'
              ? row.initialNotification.targetTitle
              : null,
            this.publicWebOrigin,
          );
        } catch {
          this.logger.warn('application_recovery_notification_failed');
        }
      }
    } finally {
      await pending.close();
    }
  }

  async coordinatorCandidates() {
    const eligible = await this.usersService.getByRolesOrIds(coordinatorRoles);
    return eligible
      .filter(({ roles }) => canCoordinate(roles))
      .map((user) => ({
        id: String(user._id),
        name: user.name,
        roles: user.roles,
        telegramLinked: !!user.telegramId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  psychologistCandidates() {
    return this.handoffs.candidates();
  }

  async coordinatorLabels() {
    const assigned = await this.applicationModel
      .distinct('assignedTo', {
        ...inboxApplication(),
        assignedTo: { $ne: null },
      })
      .exec();
    const ids = assigned.map(String);
    const users = await this.usersService.getByRolesOrIds([], ids);
    const names = new Map(users.map((user) => [String(user._id), user.name]));
    return ids
      .map((id) => ({ id, name: names.get(id) ?? id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(
    createApplicationDto: CreateApplicationDto,
  ): Promise<PublicApplicationDto> {
    if (
      createApplicationDto.schemaVersion === 3 &&
      createApplicationDto.applicant.preferredContact.type ===
        PreferredContactType.TelegramIdentity
    ) {
      throw new BadRequestException(
        'Verified Telegram contact requires a remembered session',
      );
    }

    return this.createResolved(createApplicationDto);
  }

  async createFromPublicWeb(
    dto: CreatePublicApplicationDto,
  ): Promise<PublicApplicationDto> {
    const { application } = dto;

    if (
      application.schemaVersion !== 3 ||
      application.applicant.preferredContact.type !==
        PreferredContactType.TelegramIdentity
    ) {
      return this.createResolved(application);
    }

    if (!dto.contactSessionToken) {
      this.throwContactUnavailable('Telegram contact session is required');
    }

    let resolvedContact: Awaited<
      ReturnType<TelegramContactService['resolveSession']>
    >;
    try {
      resolvedContact = await this.telegramContactService.resolveSession(
        dto.contactSessionToken,
      );
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        this.throwContactUnavailable('Telegram contact session is invalid');
      }
      throw error;
    }
    const { identity, summary } = resolvedContact;
    if (!this.messagingPolicy.canUseAsSoleContact(summary.username)) {
      this.throwContactUnavailable(
        'A Telegram account without a username cannot be the sole contact',
      );
    }

    const preferredContact: PreferredContact = {
      type: PreferredContactType.TelegramIdentity,
      identityId: identity._id.toString(),
      ...(summary.username ? { usernameSnapshot: summary.username } : {}),
      verifiedAt: summary.verifiedAt,
    };

    return this.createResolved({
      ...application,
      applicant: {
        ...application.applicant,
        preferredContact,
      },
    });
  }

  private throwContactUnavailable(message: string): never {
    throw new BadRequestException({
      statusCode: 400,
      code: 'contact_unavailable',
      message,
    });
  }

  private async createResolved(
    createApplicationDto: CreateApplicationDto,
  ): Promise<PublicApplicationDto> {
    const context = await this.contextResolver.resolve({
      domainId: createApplicationDto.domainId,
      formType: createApplicationDto.formType,
      source: createApplicationDto.source,
      payload: createApplicationDto.payload as unknown as Record<
        string,
        unknown
      >,
    });

    const applicant =
      createApplicationDto.schemaVersion === 3
        ? this.buildV3Applicant(createApplicationDto.applicant)
        : createApplicationDto.applicant;

    const input = {
      ...createApplicationDto,
      applicant,
      domainId: context.domainId,
      ...(context.source ? { source: context.source } : {}),
      creationProtocolVersion: 1,
      initialNotification: {
        state: 'pending',
        targetTitle: context.targetTitle,
      },
    };
    const savedApplication = await this.registrations.publish(
      input,
      createApplicationDto.formType === ApplicationFormType.EventRegistration
        ? context.source?.entityId
        : undefined,
    );
    const response = publicApplicationDto(
      savedApplication.toObject({ flattenMaps: true }),
    );
    await this.createApplicationNotification(
      savedApplication,
      context.targetTitle,
    );
    return response;
  }

  private buildV3Applicant(applicant: {
    name: string;
    preferredContact: PreferredContactInput;
  }): Application['applicant'] {
    const { preferredContact } = applicant;
    const contacts = (() => {
      if (preferredContact.type === PreferredContactType.TelegramUsername) {
        return [
          {
            network: SocialNetworks.Telegram,
            username: `@${preferredContact.username}`,
            hidden: false,
          },
        ];
      }

      if (preferredContact.type === PreferredContactType.TelegramIdentity) {
        if (!('identityId' in preferredContact)) {
          throw new BadRequestException(
            'Verified Telegram contact requires a remembered session',
          );
        }
        const identityContact = preferredContact as PreferredContact & {
          type: PreferredContactType.TelegramIdentity;
        };
        return identityContact.usernameSnapshot
          ? [
              {
                network: SocialNetworks.Telegram,
                username: `@${identityContact.usernameSnapshot}`,
                hidden: false,
              },
            ]
          : [];
      }

      return [
        {
          network: SocialNetworks.Phone,
          username: preferredContact.phoneE164,
          hidden: false,
        },
      ];
    })();

    return {
      name: applicant.name,
      preferredContact: preferredContact as PreferredContact,
      contacts,
    };
  }

  private async createApplicationNotification(
    application: ApplicationDocument,
    targetTitle: string | null,
  ): Promise<void> {
    if (this.applicationModel.db?.db) {
      try {
        await initializeApplicationNotification(
          this.applicationModel.db.db,
          application._id,
          this.notificationsService,
          this.notificationRoutesService,
          targetTitle,
          this.publicWebOrigin,
        );
      } catch (error) {
        this.logNotificationFailure(
          String(application._id),
          'initialize',
          error,
          'error',
        );
      }
      return;
    }
    const applicationId = application._id.toString();
    let stage = 'audience';

    try {
      const audience = await this.notificationRoutesService.resolveAudience(
        application.formType,
      );
      if (audience.mode === 'unavailable') {
        this.logger.error(
          JSON.stringify({
            event: 'application.notification.unavailable',
            applicationId,
            formType: application.formType,
            reason: audience.reason,
          }),
        );
        return;
      }
      if (audience.mode === 'admin_fallback') {
        this.logger.warn(
          JSON.stringify({
            event: 'application.notification.fallback',
            applicationId,
            formType: application.formType,
            reason: audience.reason,
          }),
        );
      }
      if (audience.mode === 'configured') {
        this.logger.log(
          JSON.stringify({
            event: 'application.notification.configured',
            applicationId,
            formType: application.formType,
            routeRevision: audience.routeRevision,
          }),
        );
      }

      stage = 'format';
      const applicationUrl = buildApplicationAdminUrl(
        this.publicWebOrigin,
        applicationId,
      );

      const { message, messageEntities } = formatApplicationNotification({
        formType: application.formType,
        applicantName: application.applicant.name,
        targetTitle,
        publicWebOrigin: this.publicWebOrigin,
        applicationUrl,
      });

      stage = 'create';
      const notification = await this.notificationsService.create({
        type: NotificationTypes.MESSAGE,
        message,
        messageEntities,
        roles: audience.roles,
        recipients: audience.recipientIds,
      });

      if (!notification) {
        this.logNotificationFailure(
          applicationId,
          stage,
          new Error('Notification validation rejected the payload'),
          'warn',
        );
      }
    } catch (error) {
      this.logNotificationFailure(applicationId, stage, error, 'error');
    }
  }

  private logNotificationFailure(
    applicationId: string,
    stage: string,
    error: unknown,
    level: 'error' | 'warn',
  ): void {
    const reason = error instanceof Error ? error.name : typeof error;
    const message = [
      'Application notification failed',
      `applicationId=${applicationId}`,
      `stage=${stage}`,
      `reason=${reason}`,
    ]
      .filter(Boolean)
      .join(' ');
    this.logger[level](message);
  }

  async findAll(queryParams: ApplicationQueryParams = {}) {
    const safeParams = safeFindParams(queryParams);
    const limit = parsePaginationLimit(safeParams.limit);
    const offset = parsePaginationOffset(safeParams.offset);
    const query: Record<string, unknown> = { ...inboxApplication() };

    if (safeParams.domainId && typeof safeParams.domainId === 'string') {
      await this.domainsService.getActiveById(safeParams.domainId);
      query.domainId = safeParams.domainId;
    }

    if (safeParams.formType && typeof safeParams.formType === 'string') {
      query.formType = safeParams.formType;
    }

    if (safeParams.status && typeof safeParams.status === 'string') {
      query.status = safeParams.status;
    }

    if (safeParams.assignedTo && typeof safeParams.assignedTo === 'string') {
      query.assignedTo = safeParams.assignedTo;
    }

    if (safeParams.followup === 'psychologist') {
      query['handoff.state'] = 'needs_psychologist';
    }
    if (safeParams.followup === 'contact') {
      if (
        query.formType &&
        query.formType !== ApplicationFormType.SpecialistRequest
      )
        return [];
      query.formType = ApplicationFormType.SpecialistRequest;
      query.status = query.status ?? {
        $nin: [ApplicationStatus.Archived, ApplicationStatus.Rejected],
      };
      query['handoff.state'] = { $nin: ['accepted', 'awaiting', 'planned'] };
      const telegram = /^\s*@?[A-Za-z0-9_]{5,32}\s*$/;
      const phone = /^[\s().-]*\+[\s().-]*[1-9](?:[\s().-]*\d){6,14}[\s().-]*$/;
      query.$nor = [
        {
          'clarifiedContact.type': 'phone',
          'clarifiedContact.phoneE164': phone,
        },
        {
          'applicant.preferredContact.type': 'telegram_identity',
          'applicant.preferredContact.usernameSnapshot': telegram,
        },
        {
          'applicant.preferredContact.type': { $ne: 'telegram_identity' },
          $or: [
            {
              'clarifiedContact.type': 'telegram',
              'clarifiedContact.username': telegram,
            },
            { telegramUsernameOverride: telegram },
            {
              telegramUsernameOverride: { $exists: false },
              $or: [
                { clarifiedTelegramUsername: telegram },
                {
                  'applicant.preferredContact.type': 'telegram_username',
                  'applicant.preferredContact.username': telegram,
                },
                {
                  'applicant.contacts': {
                    $elemMatch: {
                      network: 'telegram',
                      hidden: { $ne: true },
                      username: telegram,
                    },
                  },
                },
              ],
            },
          ],
        },
        {
          'applicant.preferredContact.type': 'phone',
          'applicant.preferredContact.phoneE164': phone,
        },
        {
          'applicant.contacts': {
            $elemMatch: {
              network: { $in: ['phone', 'whatsapp'] },
              hidden: { $ne: true },
              username: phone,
            },
          },
        },
      ];
      if (
        query.status === ApplicationStatus.Archived ||
        query.status === ApplicationStatus.Rejected
      )
        return [];
    }

    const rows = await this.applicationModel
      .find(query)
      .sort({ createdAt: -1, _id: -1 })
      .skip(offset)
      .limit(limit)
      .lean()
      .exec();
    return this.adminProjection(rows);
  }

  countInbox(): Promise<number> {
    return this.applicationModel
      .countDocuments({ ...inboxApplication(), status: ApplicationStatus.New })
      .exec();
  }

  async findOne(id: string) {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid application ID format');
    }

    const application = await this.applicationModel
      .findOne({ _id: validId, ...inboxApplication() })
      .lean()
      .exec();
    if (!application) {
      applicationError(404, 'application_not_found');
    }

    return (await this.adminProjection([application]))[0];
  }

  async handoffSummary(id: string) {
    const row = await this.findOne(id);
    return {
      handoffSummary: row.handoffSummary,
      statusControl: row.statusControl,
    };
  }

  capabilities(roles: Role[]) {
    return applicationCapabilities(roles, (name) =>
      this.configService.get(name),
    );
  }

  private statusControl(row: Application & { _id?: unknown }) {
    return statusControl(
      row,
      this.configService.get('APPLICATION_QUICK_STATUS_ENABLED') === 'true',
      this.configService.get('JWT_SECRET'),
    );
  }

  private async adminProjection(
    rows: Array<
      Application & { _id: unknown; createdAt: Date; updatedAt: Date }
    >,
  ): Promise<ApplicationAdminDto[]> {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.assignedTo) ids.add(String(row.assignedTo));
      for (const note of row.notes ?? []) ids.add(String(note.authorId));
    }
    const users = ids.size
      ? await this.usersService.getByRolesOrIds([], [...ids])
      : [];
    const labels = new Map(users.map((user) => [String(user._id), user]));
    return rows.map((row) => {
      const {
        _id,
        domainId,
        formType,
        source,
        applicant,
        payload,
        status,
        assignedTo,
        schemaVersion,
        createdAt,
        updatedAt,
      } = row;
      const coordinator = assignedTo && labels.get(String(assignedTo));
      const telegram = applicationTelegramContact(row);
      return {
        _id,
        domainId,
        formType,
        source,
        applicant,
        payload,
        status,
        assignedTo,
        schemaVersion: schemaVersion ?? 1,
        createdAt,
        updatedAt,
        coordinatorRevision: row.coordinatorRevision ?? 0,
        coordinator: assignedTo
          ? {
              id: String(assignedTo),
              name: coordinator?.name ?? String(assignedTo),
              eligible: !!coordinator && canCoordinate(coordinator.roles),
              exists: !!coordinator,
              telegramLinked: !!coordinator?.telegramId,
            }
          : null,
        notes: (row.notes ?? []).map((note) => ({
          text: note.text,
          authorId: note.authorId,
          createdAt: note.createdAt,
          authorName:
            labels.get(String(note.authorId))?.name ?? String(note.authorId),
        })),
        ...(row.clarifiedContact
          ? { clarifiedContact: row.clarifiedContact }
          : {}),
        ...(row.clarifiedTelegramUsername
          ? { clarifiedTelegramUsername: row.clarifiedTelegramUsername }
          : {}),
        telegramContact: {
          connected: telegram.connected,
          ...(telegram.username ? { username: telegram.username } : {}),
        },
        handoffSummary: this.handoffs.summarize(row),
        assignmentsEnabled: this.handoffs.enabled,
        statusControl: this.statusControl(row),
        ...(row.registrationCancelledAt
          ? { registrationCancelledAt: row.registrationCancelledAt }
          : {}),
      };
    });
  }

  private assertTrashAdmin(actor: UserContext) {
    if (!actor?.roles.includes(Role.Admin)) throw new ForbiddenException();
  }

  async findTrash(
    actor: UserContext,
    limit?: unknown,
    offset?: unknown,
  ): Promise<TrashedApplication[]> {
    this.assertTrashAdmin(actor);
    const rows = await this.applicationModel
      .find({
        trash: { $ne: null },
        intakePending: { $exists: false },
      })
      .sort({ 'trash.at': -1, _id: -1 })
      .skip(parsePaginationOffset(offset))
      .limit(parsePaginationLimit(limit))
      .lean()
      .exec();
    return this.trashProjection(rows);
  }

  async findTrashed(
    id: string,
    actor: UserContext,
  ): Promise<TrashedApplicationDetail> {
    this.assertTrashAdmin(actor);
    const valid = validateObjectId(id);
    if (!valid) applicationError(404, 'application_not_found');
    const row = await this.applicationModel
      .findOne({
        _id: valid,
        trash: { $ne: null },
        intakePending: { $exists: false },
      })
      .lean()
      .exec();
    if (!row) applicationError(404, 'application_not_found');
    const [card] = await this.trashProjection([row]);
    return {
      ...card,
      visibilityHistory: (row.visibilityHistory ?? []).flatMap((entry) =>
        ['trash', 'restore', 'reply_restore'].includes(String(entry.action)) &&
        entry.at
          ? [
              {
                action: entry.action as 'trash' | 'restore' | 'reply_restore',
                at: new Date(entry.at as string),
                by:
                  typeof entry.by === 'string' && entry.by.trim()
                    ? entry.by
                    : 'Администратор',
              },
            ]
          : [],
      ),
    };
  }

  private async trashProjection(
    rows: Array<
      Application & { _id: unknown; createdAt: Date; updatedAt: Date }
    >,
  ): Promise<TrashedApplication[]> {
    const ids = [
      ...new Set(
        rows.map((row) => validateObjectId(row.trash?.actorId)).filter(Boolean),
      ),
    ];
    const users = ids.length
      ? await this.usersService.getByRolesOrIds([], ids)
      : [];
    const names = new Map(users.map((user) => [String(user._id), user.name]));
    const cards = await this.adminProjection(rows);
    return cards.map((card, i) => ({
      ...card,
      trash: {
        at: rows[i].trash.at,
        by: names.get(rows[i].trash.actorId) || 'Администратор',
      },
    }));
  }

  removalPreview(id: string, actor: UserContext) {
    return this.lifecycle.preview(id, actor);
  }
  lifecycleCommand(
    id: string,
    action: 'trash' | 'restore' | 'purge',
    command:
      | LifecycleCommand
      | RestoreApplicationCommand
      | PurgeApplicationCommand,
    actor: UserContext,
  ) {
    return this.lifecycle.command(id, action, command, actor);
  }

  async update(id: string, command: UpdateApplicationDto, actorId?: string) {
    if (command.mode !== undefined || command.expectedVersion !== undefined) {
      if (quickStatusSchema.validate(command).error)
        applicationError(400, 'application_command_invalid');
    }
    return this.saveApplication(id, command, actorId);
  }
  private async saveApplication(
    id: string,
    command: UpdateApplicationDto,
    actorId?: string,
    recoveredAttempt?: EditorWriteAttempt,
  ) {
    id = validateObjectId(id)?.toLowerCase() ?? id;
    const execution: ReturnType<typeof startEditorExecution> & {
      attempt?: EditorWriteAttempt;
    } = startEditorExecution();
    try {
      const result = await this.executeSave(
        id,
        command,
        actorId,
        recoveredAttempt,
        execution,
      );
      if (execution.attempt)
        await this.finishWriteAttempt(id, execution.attempt);
      return result;
    } catch (error) {
      // A recovery read can fail before takeover. Its stopped owner's snapshot
      // still identifies the fence; the CAS must not touch a newer owner.
      const failedAttempt = execution.attempt ?? recoveredAttempt;
      if (failedAttempt) {
        if (!execution.attempt) {
          // Before takeover the stopped owner's reservation is still intact.
          // Never park a retryable busy response or a single failed read.
          const retry =
            error instanceof HttpException
              ? (error.getResponse() as { retryable?: boolean }).retryable
              : !this.failedEditorReads?.has(failedAttempt.owner.token);
          if (retry) throw error;
        }
        try {
          // Unclassified failures (including database and validation errors)
          // do not prove that prior writes failed. Stop blind retries.
          if (!execution.attempt || !(error instanceof HttpException)) {
            await this.markWriteAttemptUncertain(id, failedAttempt);
          } else {
            const code =
              execution.attempt.rejection ?? terminalEditorError(error);
            await this.finishWriteAttempt(
              id,
              execution.attempt,
              code
                ? {
                    code,
                    status:
                      execution.attempt.rejectionStatus ?? error.getStatus(),
                  }
                : undefined,
            );
          }
        } catch {
          this.logger.warn('application_editor_outcome_pending');
          // A failed uncertainty marker leaves the reservation guarded. Retry
          // once without hiding the original command error.
          try {
            await this.markWriteAttemptUncertain(id, failedAttempt);
          } catch {
            this.logger.warn('application_editor_outcome_pending');
          }
        }
      }
      throw error;
    } finally {
      execution.finish();
    }
  }

  private async markWriteAttemptUncertain(
    id: string,
    attempt: EditorWriteAttempt,
  ) {
    await this.applicationModel
      .updateOne(
        {
          _id: id,
          ...editorAttemptFilter(attempt),
          // A concurrent decision supersedes the stale recovery failure.
          'writeAttempt.cleanup': { $exists: false },
        },
        { $set: { 'writeAttempt.uncertain': true } },
        { timestamps: false },
      )
      .exec();
  }

  private async executeSave(
    id: string,
    command: UpdateApplicationDto,
    actorId: string | undefined,
    recoveredAttempt: EditorWriteAttempt | undefined,
    execution: ReturnType<typeof startEditorExecution> & {
      attempt?: EditorWriteAttempt;
    },
  ) {
    const validId = validateObjectId(id)?.toLowerCase();
    if (!validId) throw new NotFoundException('Invalid application ID format');
    if (
      (command.operationId ||
        command.notes ||
        command.note ||
        command.handoff) &&
      !validateObjectId(actorId)
    ) {
      throw new UnauthorizedException();
    }
    const quick = command.mode === 'quick_status';
    // The actor's key is global across applications; changing the target is a conflict.
    const key = command.operationId
      ? commandDigest([actorId, command.operationId])
      : undefined;
    const fingerprint = commandDigest({ applicationId: validId, command });
    const attemptKey = key ?? recoveredAttempt?.key ?? randomUUID();
    let generation: number | undefined;
    let registrationBusy = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      registrationBusy = false;
      const current = await this.applicationModel
        .findById(validId)
        .lean()
        .exec();
      // An owner may have finished after the cursor read its reservation.
      // Leave a newly recorded outcome for the cleanup-only sweep path.
      if (recoveredAttempt && !execution.attempt) {
        const latest = current?.writeAttempt as EditorWriteAttempt | undefined;
        if (
          !latest ||
          latest.key !== recoveredAttempt.key ||
          latest.generation !== recoveredAttempt.generation ||
          latest.owner?.token !== recoveredAttempt.owner?.token ||
          latest.cleanup ||
          latest.uncertain
        )
          return;
      }
      if (
        !current ||
        !inboxVisible(current) ||
        current.intakePending !== undefined
      )
        applicationError(404, 'application_not_found');
      generation ??= current.visibilityRevision ?? 0;
      if (generation !== (current.visibilityRevision ?? 0))
        applicationError(409, 'application_version_conflict');
      const receipt = key
        ? await this.operations.findOne({ _id: key }).lean().exec()
        : null;
      // Preserve receipts issued before this protocol.
      if (key && !receipt) {
        const old = await this.operations
          .findOne({
            _id: commandDigest([validId, actorId, command.operationId]),
          })
          .lean()
          .exec();
        if (old) {
          if (old.fingerprint !== commandDigest(command))
            applicationError(409, 'application_operation_conflict');
          if (old.result) return old.result;
        }
      }
      if (
        receipt &&
        (receipt.fingerprint !== fingerprint ||
          receipt.applicationId !== validId ||
          receipt.action !== (quick ? 'quick_status' : 'editor'))
      )
        applicationError(409, 'application_operation_conflict');
      if (current.writeAttempt?.key === attemptKey) {
        const previous = current.writeAttempt as EditorWriteAttempt;
        if (previous.fingerprint !== fingerprint)
          applicationError(409, 'application_operation_conflict');
        if (previous.cleanup) {
          if (receipt?.result) return receipt.result;
          if (receipt?.errorCode || previous.rejection)
            applicationError(
              receipt?.errorStatus ?? previous.rejectionStatus ?? 409,
              receipt?.errorCode ?? previous.rejection,
              false,
            );
          applicationError(409, 'application_busy');
        }
        if (
          execution.attempt &&
          (previous.owner?.token !== execution.owner.token ||
            previous.generation !== execution.attempt.generation)
        )
          applicationError(409, 'application_busy');
        if (previous.owner?.token !== execution.owner.token) {
          if (!editorOwnerStopped(previous)) {
            if (receipt?.result) return receipt.result;
            if (attempt === 24) applicationError(409, 'application_busy');
            await pause(20);
            continue;
          }
          if (
            current.registrationWrite ||
            current.activeSave ||
            current.reservation
          ) {
            if (receipt?.result) return receipt.result;
            applicationError(409, 'application_busy');
          }
          const claimed = await this.applicationModel
            .updateOne(
              {
                _id: validId,
                ...editorAttemptFilter(previous),
                'writeAttempt.cleanup': { $exists: false },
                'writeAttempt.uncertain': { $ne: true },
                activeSave: null,
                reservation: null,
                registrationWrite: null,
              },
              { $set: { 'writeAttempt.owner': execution.owner } },
              { timestamps: false },
            )
            .exec();
          if (!claimed.matchedCount) {
            // The fence can change between the read and takeover CAS. Never
            // exhaust this retry as a terminal rejection of admitted work.
            registrationBusy = true;
            await pause(20);
            continue;
          }
          current.writeAttempt = { ...previous, owner: execution.owner };
        }
        execution.attempt = current.writeAttempt as EditorWriteAttempt;
      }
      if (receipt?.result) return receipt.result;
      if (receipt?.errorCode) {
        if (execution.attempt) {
          await this.finishWriteAttempt(validId, execution.attempt);
          execution.attempt = undefined;
        }
        applicationError(receipt.errorStatus ?? 409, receipt.errorCode, false);
      }
      if (
        execution.attempt &&
        (current.writeAttempt?.key !== execution.attempt.key ||
          current.writeAttempt.owner?.token !== execution.owner.token)
      )
        applicationError(409, 'application_busy');
      if (execution.attempt?.rejection)
        applicationError(
          execution.attempt.rejectionStatus ?? 409,
          execution.attempt.rejection,
          false,
        );
      if (
        current.lifecycleOperation ||
        current.replyOperation ||
        current.deliveryOperation
      )
        applicationError(409, 'application_busy');
      if (current.writeAttempt && current.writeAttempt.key !== attemptKey) {
        if (quick) applicationError(409, 'application_busy');
        registrationBusy = true;
        await pause(20);
        continue;
      }
      if (
        current.writeAttempt?.generation !== undefined &&
        current.writeAttempt.generation !== generation
      ) {
        applicationError(409, 'application_version_conflict');
      }
      if (
        current.writeAttempt?.fingerprint != null &&
        current.writeAttempt.fingerprint !== fingerprint
      )
        applicationError(409, 'application_operation_conflict');
      if (current.activeSave === key && key) {
        const completed = current.reservation
          ? await this.handoffs.finish(current)
          : current;
        return this.confirmSave(completed);
      }
      if (current.reservation) {
        throw new ConflictException({
          code: 'handoff_busy',
          message: 'Another handoff operation is in progress',
        });
      }
      if (current.activeSave) {
        await this.confirmSave(current);
        continue;
      }

      const admitted = current.writeAttempt?.key === attemptKey;
      if (
        quick &&
        !admitted &&
        this.configService.get('APPLICATION_QUICK_STATUS_ENABLED') !== 'true'
      )
        applicationError(403, 'application_feature_disabled');
      if (
        quick &&
        command.expectedVersion !== this.statusControl(current).version
      ) {
        applicationError(409, 'application_version_conflict');
      }

      const coordinatorChanged =
        command.assignedTo !== undefined &&
        (command.assignedTo?.toLowerCase() ?? null) !==
          (current.assignedTo ? String(current.assignedTo) : null);
      const revision = current.coordinatorRevision ?? 0;
      if (
        command.assignedTo !== undefined &&
        ((command.coordinatorRevision !== undefined &&
          command.coordinatorRevision !== revision) ||
          (coordinatorChanged &&
            this.handoffs.enabled &&
            (command.coordinatorRevision === undefined || !key)))
      ) {
        const [latest] = await this.adminProjection([current]);
        throw new ConflictException({
          statusCode: 409,
          code: 'coordinator_changed',
          message: 'Reload the current coordinator before saving',
          coordinatorRevision: revision,
          coordinator: latest.coordinator,
          assignedTo: latest.assignedTo,
        });
      }
      if (coordinatorChanged && command.assignedTo) {
        const user = await this.usersService.getById(command.assignedTo);
        if (!user || !canCoordinate(user.roles)) {
          throw new BadRequestException({
            code: 'coordinator_unavailable',
            message: 'The coordinator is unavailable',
          });
        }
      }

      const note = noteToAppend(current.notes ?? [], command);
      const edit = await this.prepareEdit(current, command);
      const effective = { ...current, ...edit.$set } as typeof current;
      const operation = key ?? randomUUID();
      const handoff = await this.handoffs.planSave(
        current,
        effective,
        command,
        actorId,
        operation,
        new Date(),
      );
      const snapshot = this.saveSnapshot(current);
      const eventWrite =
        current.formType === ApplicationFormType.EventRegistration ||
        effective.formType === ApplicationFormType.EventRegistration;
      if (!admitted) {
        if (recoveredAttempt) return;
        const reserveFilter = {
          _id: validId,
          ...inboxApplication(),
          ...unownedApplication(),
          ...snapshot,
        };
        const reserveUpdate = {
          $set: {
            writeAttempt: {
              key: attemptKey,
              actorId,
              action: quick ? 'quick_status' : 'editor',
              fingerprint,
              generation,
              phase: 'reserved',
              startedAt: new Date(),
              owner: execution.owner,
              command,
            },
          },
        };
        // Remember ownership before awaiting: a lost acknowledgement may hide
        // a successful reservation. Cleanup still requires its exact CAS.
        execution.attempt = reserveUpdate.$set
          .writeAttempt as EditorWriteAttempt;
        const reserved = eventWrite
          ? await this.registrations.edit(
              current as any,
              effective,
              reserveFilter,
              reserveUpdate,
              true,
            )
          : await this.applicationModel
              .updateOne(reserveFilter, reserveUpdate, { timestamps: false })
              .exec();
        if (
          !reserved ||
          (!eventWrite &&
            !('modifiedCount' in reserved && reserved.modifiedCount))
        ) {
          execution.attempt = undefined;
          continue;
        }
      }
      if (key) {
        const saved = await this.operations
          .findOneAndUpdate(
            { _id: key },
            {
              $setOnInsert: {
                fingerprint,
                applicationId: validId,
                actorId,
                operationId: command.operationId,
                action: quick ? 'quick_status' : 'editor',
              },
            },
            { upsert: true, new: true },
          )
          .lean()
          .exec()
          .catch((error: { code?: number }) => {
            if (error.code === 11000) return null;
            throw error;
          });
        if (!saved || saved.result) {
          await this.finishWriteAttempt(validId, execution.attempt);
          execution.attempt = undefined;
          continue;
        }
        if (saved.fingerprint !== fingerprint) {
          await this.finishWriteAttempt(validId, execution.attempt);
          execution.attempt = undefined;
          applicationError(409, 'application_operation_conflict');
        }
      }
      const now = new Date(Date.now());
      const deadline = new Date(now.getTime() + assignmentDelayMs);
      const psychologistNotice =
        handoff.reservation?.next.notice ?? handoff.handoff?.notice;
      if (psychologistNotice) psychologistNotice.dueAt = deadline;
      if (handoff.reservation) handoff.reservation.at = now;
      Object.assign(edit.$set, handoff);
      if (coordinatorChanged) {
        Object.assign(edit.$set, {
          assignedTo: command.assignedTo,
          coordinatorRevision: revision + 1,
          coordinatorNotice:
            this.handoffs.enabled && command.assignedTo
              ? assignmentNotice(operation, deadline)
              : null,
        });
      }
      if (key) edit.$set.activeSave = key;
      const writeFilter = {
        _id: validId,
        ...snapshot,
        ...inboxApplication(),
        ...editorAttemptFilter(execution.attempt),
        activeSave: null,
        reservation: null,
        lifecycleOperation: null,
        replyOperation: null,
        deliveryOperation: null,
      };
      const writeUpdate = {
        ...edit,
        $unset: {
          ...edit.$unset,
          writeAttempt: 1,
        },
        $inc: { editRevision: 1 },
        ...(note !== undefined
          ? {
              $push: {
                notes: {
                  text: note,
                  authorId: new Types.ObjectId(actorId),
                  createdAt: now.toISOString(),
                },
              },
            }
          : {}),
      };
      registrationBusy = false;
      const application = eventWrite
        ? await this.registrations
            .edit(current as any, effective, writeFilter, writeUpdate)
            .catch(async (error) => {
              if (
                error instanceof HttpException &&
                error.getStatus() === 409 &&
                (error.getResponse() as { code?: string }).code ===
                  'application_busy'
              ) {
                registrationBusy = true;
                await pause(25);
                return null;
              }
              throw error;
            })
        : await this.applicationModel
            .findOneAndUpdate(writeFilter, writeUpdate, {
              new: true,
            })
            .lean()
            .exec();
      if (!application) {
        // Keep our reservation while re-reading legacy facts. Strict status
        // rejects the changed version and publishes its failure before release.
        continue;
      }
      const completed = application.reservation
        ? await this.handoffs.finish(application)
        : application;
      if (key) return this.confirmSave(completed);
      return (await this.adminProjection([completed]))[0];
    }
    if (registrationBusy) applicationError(409, 'application_busy');
    throw new ConflictException({
      code: 'application_changed',
      message: 'The application changed while saving',
    });
  }

  private saveSnapshot(row: Application) {
    return {
      editRevision: row.editRevision ?? null,
      // $ifNull не даёт Mongoose вывести тип пути и преобразовать BSON-снимок.
      // $literal сохраняет порядок полей, строки ObjectId и значения с «$».
      $expr: {
        $and: [
          'editRevision',
          'visibilityRevision',
          'replyRevision',
          'status',
          'coordinatorRevision',
          'coordinatorNotice',
          'assignedTo',
          'handoff',
          'trash',
          'registrationCancelledAt',
          'source',
          'payload',
          'applicant',
          'notes',
          'domainId',
          'schemaVersion',
          'clarifiedContact',
          'clarifiedTelegramUsername',
          'telegramUsernameOverride',
        ].map((field) => ({
          $eq: [
            { $ifNull: [`$${field}`, null] },
            { $literal: row[field] ?? null },
          ],
        })),
      },
    };
  }

  private async finishWriteAttempt(
    id: string,
    attempt: EditorWriteAttempt,
    rejection?: { code: string; status: number },
  ) {
    if (!attempt?.owner?.token) return;
    try {
      if (rejection)
        await this.rejectWriteAttempt(
          id,
          attempt,
          rejection.code,
          rejection.status,
        );
      else await this.releaseWriteAttempt(id, attempt);
    } catch {
      // Preserve the known response. A durable cleanup instruction belongs to
      // this key and generation and is never replayed as an editor command.
      this.logger.warn('application_editor_cleanup_pending');
      const defer = (uncertain: boolean) =>
        this.applicationModel
          .updateOne(
            {
              _id: id,
              ...editorAttemptFilter(attempt),
              'writeAttempt.uncertain': { $ne: true },
            },
            {
              $set: {
                'writeAttempt.cleanup': rejection ? 'reject' : 'release',
                ...(rejection
                  ? {
                      'writeAttempt.rejection': rejection.code,
                      'writeAttempt.rejectionStatus': rejection.status,
                    }
                  : {}),
                ...(uncertain ? { 'writeAttempt.uncertain': true } : {}),
              },
            },
            { timestamps: false },
          )
          .exec();
      try {
        // The next failure exhausts this reservation's cleanup budget.
        await defer(!!attempt.cleanup);
      } catch {
        // Even after operator resume, only cleanup may run. Preserve the
        // decision together with uncertainty if the first marker write failed.
        this.logger.warn('application_editor_outcome_pending');
        try {
          await defer(true);
        } catch {
          this.logger.warn('application_editor_outcome_pending');
        }
      }
    }
  }

  private async releaseWriteAttempt(id: string, attempt: EditorWriteAttempt) {
    if (!attempt?.owner?.token) return;
    await this.applicationModel
      .updateOne(
        {
          _id: id,
          ...editorAttemptFilter(attempt),
          activeSave: null,
          reservation: null,
          registrationWrite: null,
          'writeAttempt.uncertain': { $ne: true },
        },
        { $unset: { writeAttempt: 1 } },
        { timestamps: false },
      )
      .exec();
  }

  private async rejectWriteAttempt(
    id: string,
    attempt: EditorWriteAttempt,
    code: string,
    status: number,
  ) {
    // Record the terminal decision on the parent first, so interruption while
    // publishing the receipt cannot turn rejection into a fresh application.
    const rejected = await this.applicationModel
      .updateOne(
        {
          _id: id,
          ...editorAttemptFilter(attempt),
          activeSave: null,
          reservation: null,
          registrationWrite: null,
          'writeAttempt.uncertain': { $ne: true },
        },
        {
          $set: {
            'writeAttempt.rejection': attempt.rejection ?? code,
            'writeAttempt.rejectionStatus': attempt.rejectionStatus ?? status,
          },
        },
        { timestamps: false },
      )
      .exec();
    if (!rejected.matchedCount) return;
    if (attempt.command.operationId) {
      const receipt = await this.operations
        .findOneAndUpdate(
          { _id: attempt.key },
          {
            $setOnInsert: {
              applicationId: id,
              actorId: attempt.actorId,
              operationId: attempt.command.operationId,
              action: attempt.action,
              fingerprint: attempt.fingerprint,
            },
          },
          { upsert: true, new: true },
        )
        .lean()
        .exec();
      if (
        receipt.applicationId === id &&
        receipt.fingerprint === attempt.fingerprint
      ) {
        await this.operations
          .updateOne(
            {
              _id: attempt.key,
              applicationId: id,
              fingerprint: attempt.fingerprint,
              result: null,
              errorCode: null,
            },
            {
              $set: {
                errorCode: attempt.rejection ?? code,
                errorStatus: attempt.rejectionStatus ?? status,
              },
            },
          )
          .exec();
      }
    }
    await this.releaseWriteAttempt(id, attempt);
  }

  private async confirmSave(
    application: Application & {
      _id: Types.ObjectId;
      createdAt: Date;
      updatedAt: Date;
    },
  ) {
    const key = application.activeSave;
    const [card] = await this.adminProjection([
      key
        ? {
            ...application,
            activeSave: undefined,
            editRevision: (application.editRevision ?? 0) + 1,
          }
        : application,
    ]);
    if (!key) return card;
    const operation = await this.operations.findOne({ _id: key }).lean().exec();
    const result =
      operation?.action === 'quick_status'
        ? {
            operationId: operation.operationId,
            applicationId: String(application._id),
            action: 'quick_status',
            state: 'completed',
          }
        : card;
    const saved = await this.operations
      .findOneAndUpdate(
        { _id: key, result: null },
        { $set: { result } },
        { new: true },
      )
      .lean()
      .exec();
    const receipt =
      saved ?? (await this.operations.findOne({ _id: key }).lean().exec());
    if (!receipt?.result)
      throw new ConflictException({ code: 'save_unfinished' });
    await this.applicationModel
      .updateOne(
        { _id: application._id, activeSave: key, reservation: null },
        {
          $unset: { activeSave: 1 },
          $inc: { editRevision: 1 },
          $set: { updatedAt: application.updatedAt },
        },
        { timestamps: false },
      )
      .exec();
    return receipt.result;
  }

  private async prepareEdit(
    existingApplication: Application,
    updateApplicationDto: UpdateApplicationDto,
  ) {
    const {
      domainId,
      source,
      status,
      clarifiedContact,
      clarifiedTelegramUsername,
      telegramUsername,
    } = updateApplicationDto;
    if (
      (telegramUsername !== undefined ||
        clarifiedTelegramUsername !== undefined ||
        clarifiedContact?.type === 'telegram') &&
      existingApplication.applicant?.preferredContact?.type ===
        PreferredContactType.TelegramIdentity
    ) {
      throw new ConflictException({ code: 'telegram_contact_connected' });
    }
    if (
      (telegramUsername !== undefined &&
        clarifiedTelegramUsername !== undefined) ||
      ((telegramUsername !== undefined ||
        clarifiedTelegramUsername !== undefined) &&
        clarifiedContact?.type === 'telegram')
    ) {
      throw new BadRequestException('Specify one Telegram contact');
    }
    const updateData: Record<string, unknown> = Object.fromEntries(
      Object.entries({
        domainId,
        source,
        status,
        clarifiedContact,
        clarifiedTelegramUsername,
        telegramUsernameOverride: telegramUsername,
      }).filter(([, value]) => value !== undefined),
    );
    if (
      telegramUsername !== undefined &&
      clarifiedContact === undefined &&
      existingApplication.clarifiedContact?.type === 'telegram'
    ) {
      updateData.clarifiedContact = null;
    }
    const payload = editedPayload(existingApplication, updateApplicationDto);
    const hasDomainUpdate = typeof updateApplicationDto.domainId === 'string';
    const hasSourceUpdate = updateApplicationDto.source !== undefined;
    const hasPayloadUpdate = payload !== undefined;
    const existingSource = this.normalizeSource(
      existingApplication.source as unknown,
    );
    const effectiveSource = hasSourceUpdate
      ? this.mergeSource(existingSource, updateApplicationDto.source)
      : existingSource;
    const existingPayload = this.toRecord(existingApplication.payload);
    const replacementPayload = payload ?? existingPayload;
    const formType = existingApplication.formType as ApplicationFormType;
    const existingDomainId = toApplicationIdString(
      existingApplication.domainId,
    );
    const targetKey = PAYLOAD_TARGET_KEY[formType];
    // A supplied payload is a full replacement. Normalized target comparison avoids
    // refetching unchanged targets for payload-only updates. When context resolution
    // is needed, any payload target replaces inherited source identity canonically.
    const payloadTargetChanged =
      toApplicationIdString(existingPayload[targetKey]) !==
        toApplicationIdString(replacementPayload[targetKey]) ||
      (targetKey === 'personId' &&
        updateApplicationDto.payloadChanges?.personId === null &&
        existingSource?.entityType === 'person' &&
        !!existingSource.entityId);
    const changesTargetContext =
      (hasDomainUpdate && updateApplicationDto.domainId !== existingDomainId) ||
      this.hasSourceIdentityChanged(existingSource, effectiveSource) ||
      payloadTargetChanged;

    let unsetResolvedSource = false;

    if (changesTargetContext) {
      const sourceForResolution =
        payloadTargetChanged ||
        toApplicationIdString(replacementPayload[targetKey])
          ? this.buildSourceForResolvedTarget(
              effectiveSource,
              updateApplicationDto.source,
            )
          : effectiveSource;
      const context = await this.contextResolver.resolve({
        formType,
        domainId: hasDomainUpdate ? updateApplicationDto.domainId : undefined,
        fallbackDomainId: existingDomainId,
        source: sourceForResolution,
        payload: replacementPayload,
      });

      updateData.domainId = context.domainId;
      if (context.source) {
        updateData.source = context.source;
      } else {
        delete updateData.source;
        unsetResolvedSource = true;
      }
      if (hasPayloadUpdate) {
        updateData.payload = replacementPayload;
      }
    } else {
      if (hasSourceUpdate) {
        updateData.source = effectiveSource;
      }
      if (hasPayloadUpdate) {
        updateData.payload = replacementPayload;
      }
    }

    return {
      $set: updateData,
      ...(unsetResolvedSource ? { $unset: { source: 1 } } : {}),
    };
  }

  private normalizeSource(
    value: unknown,
  ): ApplicationSourceContext | undefined {
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const source = value as Record<string, unknown>;
    const entityId = toApplicationIdString(source.entityId);
    const utm = this.toStringRecord(source.utm);
    return {
      ...(typeof source.entityType === 'string'
        ? { entityType: source.entityType }
        : {}),
      ...(entityId ? { entityId } : {}),
      ...(utm ? { utm } : {}),
    };
  }

  private mergeSource(
    existing: ApplicationSourceContext | undefined,
    update: ApplicationSourceContext | undefined,
  ): ApplicationSourceContext | undefined {
    if (!update) {
      return existing;
    }
    return {
      ...existing,
      ...Object.fromEntries(
        Object.entries(update).filter(([, value]) => value !== undefined),
      ),
      ...(update.utm ? { utm: { ...existing?.utm, ...update.utm } } : {}),
    };
  }

  private toRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object'
      ? { ...(value as Record<string, unknown>) }
      : {};
  }

  private hasSourceIdentityChanged(
    existing: ApplicationSourceContext | undefined,
    effective: ApplicationSourceContext | undefined,
  ): boolean {
    return (
      existing?.entityType !== effective?.entityType ||
      existing?.entityId !== effective?.entityId
    );
  }

  private buildSourceForResolvedTarget(
    effective: ApplicationSourceContext | undefined,
    update: ApplicationSourceContext | undefined,
  ): ApplicationSourceContext | undefined {
    const source: ApplicationSourceContext = {
      ...(typeof update?.entityType === 'string'
        ? { entityType: update.entityType }
        : {}),
      ...(typeof update?.entityId === 'string'
        ? { entityId: update.entityId }
        : {}),
      ...(effective?.utm ? { utm: effective.utm } : {}),
    };
    return Object.keys(source).length > 0 ? source : undefined;
  }

  private toStringRecord(value: unknown): Record<string, string> | undefined {
    if (value instanceof Map) {
      return Object.fromEntries(value) as Record<string, string>;
    }
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    return { ...(value as Record<string, string>) };
  }
}
