import {
  BadRequestException,
  ConflictException,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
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

@Injectable()
export class ApplicationsService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ApplicationsService.name);
  private readonly publicWebOrigin: string;
  private receiptTimer?: NodeJS.Timeout;
  private receiptSweep?: Promise<void>;

  constructor(
    @InjectModel(Application.name)
    private applicationModel: Model<ApplicationDocument>,
    private readonly contextResolver: ApplicationContextResolver,
    private readonly domainsService: DomainsService,
    private usersService: UsersService,
    private readonly notificationRoutesService: ApplicationNotificationRoutesService,
    private notificationsService: NotificationsService,
    private telegramContactService: TelegramContactService,
    configService: ConfigService,
    private readonly messagingPolicy: ApplicationMessagingPolicyService,
    @InjectModel(ApplicationEditorOperation.name)
    private readonly operations: Model<ApplicationEditorOperationDocument>,
    private readonly handoffs: ApplicationHandoffService,
  ) {
    this.publicWebOrigin = parsePublicWebUrl(
      configService.get<string>('PUBLIC_WEB_URL'),
    );
  }

  onApplicationBootstrap() {
    this.receiptTimer = setInterval(() => {
      if (this.receiptSweep) return;
      this.receiptSweep = this.reconcileReceipts()
        .catch((error: Error) =>
          this.logger.warn(`Application save recovery: ${error.name}`),
        )
        .finally(() => {
          this.receiptSweep = undefined;
        });
    }, 1000);
    this.receiptTimer.unref();
  }

  async onApplicationShutdown() {
    clearInterval(this.receiptTimer);
    await this.receiptSweep;
  }

  private async reconcileReceipts() {
    const rows = await this.applicationModel
      .find({ activeSave: { $exists: true }, reservation: null })
      .limit(100)
      .lean()
      .exec();
    await Promise.all(rows.map((row) => this.confirmSave(row)));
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
      .distinct('assignedTo', { assignedTo: { $ne: null } })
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
  ): Promise<ApplicationDocument> {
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
  ): Promise<ApplicationDocument> {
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
  ): Promise<ApplicationDocument> {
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

    const application = new this.applicationModel({
      ...createApplicationDto,
      applicant,
      domainId: context.domainId,
      ...(context.source ? { source: context.source } : {}),
    });
    const savedApplication = await application.save();
    await this.createApplicationNotification(
      savedApplication,
      context.targetTitle,
    );
    return savedApplication;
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
    const query: Record<string, unknown> = {};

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
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit)
      .lean()
      .exec();
    return this.adminProjection(rows);
  }

  countInbox(): Promise<number> {
    return this.applicationModel
      .countDocuments({ status: ApplicationStatus.New })
      .exec();
  }

  async findOne(id: string) {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid application ID format');
    }

    const application = await this.applicationModel
      .findById(validId)
      .lean()
      .exec();
    if (!application) {
      throw new NotFoundException('Application not found');
    }

    return (await this.adminProjection([application]))[0];
  }

  async handoffSummary(id: string) {
    return {
      handoffSummary: this.handoffs.summarize(
        await this.handoffs.findApplication(id),
      ),
    };
  }

  private async adminProjection(
    rows: Array<
      Application & { _id: unknown; createdAt: Date; updatedAt: Date }
    >,
  ) {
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
      };
    });
  }

  async update(id: string, command: UpdateApplicationDto, actorId?: string) {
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
    const key = command.operationId
      ? commandDigest([validId, actorId, command.operationId])
      : undefined;
    const fingerprint = key ? commandDigest(command) : undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const receipt = key
        ? await this.operations.findOne({ _id: key }).lean().exec()
        : null;
      if (
        receipt?.fingerprint !== undefined &&
        receipt.fingerprint !== fingerprint
      ) {
        throw new ConflictException({
          code: 'operation_reused',
          message: 'Save operation already has different edits',
        });
      }
      if (receipt?.result) return receipt.result;
      const current = await this.applicationModel
        .findById(validId)
        .lean()
        .exec();
      if (!current) throw new NotFoundException('Application not found');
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
      if (key) {
        const saved = await this.operations
          .findOneAndUpdate(
            { _id: key },
            { $setOnInsert: { fingerprint } },
            { upsert: true, new: true },
          )
          .lean()
          .exec()
          .catch((error: { code?: number }) => {
            if (error.code === 11000) return null;
            throw error;
          });
        if (!saved || saved.result) continue;
        if (saved.fingerprint !== fingerprint) {
          throw new ConflictException({
            code: 'operation_reused',
            message: 'Save operation already has different edits',
          });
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
      const application = await this.applicationModel
        .findOneAndUpdate(
          {
            _id: validId,
            editRevision: current.editRevision ?? null,
            activeSave: null,
            reservation: null,
          },
          {
            ...edit,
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
          },
          { new: true },
        )
        .lean()
        .exec();
      if (!application) continue;
      const completed = application.reservation
        ? await this.handoffs.finish(application)
        : application;
      if (key) return this.confirmSave(completed);
      return (await this.adminProjection([completed]))[0];
    }
    throw new ConflictException({
      code: 'application_changed',
      message: 'The application changed while saving',
    });
  }

  private async confirmSave(
    application: Application & {
      _id: Types.ObjectId;
      createdAt: Date;
      updatedAt: Date;
    },
  ) {
    const key = application.activeSave;
    const [result] = await this.adminProjection([application]);
    if (!key) return result;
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
