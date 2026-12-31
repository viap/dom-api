import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import { validReminderHistory } from '@/therapy-requests/therapy-reminder-delivery';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import { Optional } from '@nestjs/common';
import { TherapyRequestClock } from '@/therapy-requests/therapy-request-clock';
import {
  TherapyRequestRelations,
  applicationAvailable,
} from '@/therapy-requests/therapy-request-relations';
import {
  AssignmentSelection,
  SystemArchiveReason,
  assertAssignmentAuthority,
  assertAssignmentSelection,
  assertContinuation,
  sameSelection,
  selectedAssignmentFence,
  assignmentFence,
  beginAssignment,
  endAssignment,
  originalCreator,
  requestVersion,
  isLinkedArchivedRequest,
  canManageLinked,
  LinkedManagementCommand,
  returnObligation,
  isBotActor,
} from '@/therapy-requests/therapy-request-assignment';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  BeforeApplicationShutdown,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model, mongo, Types } from 'mongoose';
import { Role } from '@/roles/enums/roles.enum';
import { UsersService } from '@/users/users.service';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import {
  CourseRecords,
  idCollation,
  newId,
  oid,
  rawId,
  refs,
} from '@/psychologists/course-records';
import {
  isLegacyCourseSchema,
  requirePreparedCourseSchema,
  withLegacyRosterWrite,
} from '@/psychologists/course-runtime';
import { DEFAULT_TIMEZONE } from '@/common/const/timezone';
import { CourseActor, CourseArchive } from '@/psychologists/course-archive';
import { RequestAcceptance } from '@/therapy-requests/request-acceptance';
import { AcceptTherapyRequestDto } from '@/therapy-requests/dto/accept-therapy-request.dto';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import {
  applicationError,
  ApplicationLifecycleOperation,
  inboxApplication,
  publishedApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import { classifyTherapyRequestAnalytics } from '@/therapy-requests/therapy-request-classifier.core';
import {
  TherapyRequest,
  TherapyRequestDocument,
  sourceApplicationIndexName,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { Application, ApplicationDocument } from './schemas/application.schema';
import { ApplicationFormType } from './enums/application-form-type.enum';
import { UpdateApplicationDto } from './dto/update-application.dto';
import {
  assignmentDelayMs,
  canManageApplication,
  commandDigest,
  directContact,
  handoffContacts,
  intakePhoneContact,
  isClosedApplication,
} from './application-editor';
import {
  ApplicationHandoff,
  AssignmentNotice,
  HandoffReservation,
  HandoffSnapshot,
  initialHandoff,
} from './types/application-handoff';

export interface LinkedRequestSelection {
  owner: string;
  revision: number;
}

export const assignmentNotice = (
  operation: string,
  dueAt: Date,
): AssignmentNotice => ({
  operation,
  dueAt,
  state: 'pending',
});

type ApplicationRow = Application & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
type HandoffPatch = Pick<Application, 'handoff' | 'reservation'>;

@Injectable()
export class ApplicationHandoffService
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private shutdownStarted = false;
  private readonly logger = new Logger(ApplicationHandoffService.name);
  private readonly running = new Map<string, Promise<ApplicationRow>>();
  private timer?: NodeJS.Timeout;
  private sweep?: Promise<void>;
  readonly enabled: boolean;

  constructor(
    @InjectModel(Application.name)
    private readonly applications: Model<ApplicationDocument>,
    @InjectModel(TherapyRequest.name)
    private readonly therapy: Model<TherapyRequestDocument>,
    private readonly users: UsersService,
    private readonly psychologists: PsychologistsService,
    config: ConfigService,
    @Optional() private readonly clock?: TherapyRequestClock,
  ) {
    this.enabled =
      config.get<string>('APPLICATION_ASSIGNMENTS_ENABLED') === 'true';
  }

  private now() {
    return this.clock?.now() ?? new Date();
  }

  onApplicationBootstrap() {
    if (this.shutdownStarted) return;
    this.timer = setInterval(() => {
      if (this.sweep) return;
      this.sweep = this.processDue()
        .catch((error: Error) =>
          this.logger.error(`Application handoff worker: ${error.name}`),
        )
        .finally(() => {
          this.sweep = undefined;
        });
    }, 1000);
    this.timer.unref();
  }

  beforeApplicationShutdown() {
    this.shutdownStarted = true;
    return this.onApplicationShutdown();
  }

  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.sweep;
    await Promise.allSettled([...this.running.values()]);
  }

  private get records() {
    return new CourseRecords(this.therapy.db.db);
  }

  async findApplication(id: string): Promise<ApplicationRow> {
    const validId = validateObjectId(id);
    if (!validId) throw new NotFoundException();
    const application = await this.applications
      .findOne({ _id: validId, ...publishedApplication() })
      .lean()
      .exec();
    if (!application) throw new NotFoundException('Application not found');
    return application as unknown as ApplicationRow;
  }

  async eligiblePsychologist(id: string) {
    const profile = rawId(id) && (await this.psychologists.getById(id, false));
    const userId = profile && rawId(profile.user);
    if (!userId) return null;
    const [user] = await this.users.getByRolesOrIds([], [userId]);
    if (!user?.roles?.includes(Role.Psychologist)) return null;
    return {
      psychologistId: rawId(id),
      recipientId: userId,
      psychologistName: user.name,
    };
  }

  async candidates() {
    const users = await this.users.getByRolesOrIds([Role.Psychologist]);
    const lookup = new Map(users.map((user) => [String(user._id), user]));
    const profiles = await this.records.profiles
      .find(
        { user: { $in: users.flatMap((user) => refs(String(user._id))) } },
        { projection: { user: 1 } },
      )
      .toArray();
    return profiles
      .map((profile) => ({
        id: String(profile._id),
        name: lookup.get(rawId(profile.user))?.name ?? String(profile._id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  summarize(application: Application) {
    if (application.formType !== ApplicationFormType.SpecialistRequest)
      return undefined;
    const handoff = application.handoff ?? initialHandoff;
    const direct = directContact(application);
    const open = !isClosedApplication(application.status);
    const mutable =
      open &&
      !application.trash &&
      !application.lifecycleOperation &&
      !application.replyOperation &&
      !application.deliveryOperation &&
      !application.writeAttempt &&
      !application.registrationWrite &&
      !application.activeSave &&
      !application.reservation &&
      handoff.state !== 'accepted' &&
      handoff.reason !== 'deleted';
    const needsContact =
      open &&
      !direct &&
      ['not_transferred', 'needs_psychologist', 'revoked'].includes(
        handoff.state,
      );
    const { revision, psychologistId, psychologistName, reason } = handoff;
    return {
      revision,
      psychologistId,
      psychologistName,
      // The lifecycle reason is stored in history; legacy Web summaries have
      // a closed reason vocabulary. Retained cancellations describe it there.
      reason: reason === 'trashed' ? undefined : reason,
      state:
        needsContact && handoff.state !== 'needs_psychologist'
          ? 'contact_required'
          : handoff.state,
      hasDirectContact: !!direct,
      hasIntakeDirectContact: !!directContact({
        applicant: application.applicant,
      }),
      hasIntakePhoneContact: !!intakePhoneContact(application),
      canAssignAfterClarification: mutable && this.enabled && !direct,
      allowedActions: [
        ...(mutable && direct && this.enabled ? ['assign'] : []),
        ...(mutable && handoff.state === 'planned' ? ['cancel'] : []),
        ...(mutable && handoff.state === 'awaiting' ? ['revoke'] : []),
      ],
    };
  }

  async planSave(
    application: ApplicationRow,
    effective: ApplicationRow,
    command: UpdateApplicationDto,
    actorId: string,
    operation: string,
    now: Date,
  ): Promise<HandoffPatch> {
    const intent = command.handoff;
    const previous = application.handoff ?? initialHandoff;
    if (effective.formType !== ApplicationFormType.SpecialistRequest) {
      if (intent || command.clarifiedContact !== undefined) {
        throw new BadRequestException('A specialist request is required');
      }
      return {};
    }
    if (!intent && command.status === undefined) return {};
    if (intent && command.handoffRevision !== previous.revision) {
      throw new ConflictException({
        code: 'handoff_changed',
        message: 'The psychologist assignment has changed',
        handoff: this.summarize(application),
      });
    }
    const closed = isClosedApplication(effective.status);
    if (intent?.action === 'assign') {
      if (!this.enabled)
        applicationError(503, 'application_assignments_disabled');
      if (
        closed ||
        previous.state === 'accepted' ||
        previous.reason === 'deleted'
      ) {
        throw new BadRequestException('The application cannot be handed off');
      }
      if (!directContact(effective)) {
        throw new BadRequestException({
          code: 'direct_contact_required',
          message: 'A direct contact is required',
        });
      }
      const psychologist = await this.eligiblePsychologist(
        intent.psychologistId,
      );
      if (!psychologist)
        throw new BadRequestException({
          code: 'psychologist_unavailable',
          message: 'The psychologist is unavailable',
        });
      if (previous.psychologistId === psychologist.psychologistId) return {};
      if (!previous.requestId) await this.assertIndexReady();
      const next: ApplicationHandoff = {
        ...psychologist,
        revision: previous.revision + 1,
        state: previous.requestId ? 'awaiting' : 'planned',
        requestId: previous.requestId,
        ...(!previous.requestId ? { plannedBy: actorId } : {}),
        notice: assignmentNotice(
          operation,
          new Date(now.getTime() + assignmentDelayMs),
        ),
      };
      return previous.requestId
        ? {
            reservation: await this.changeReservation(
              previous,
              next,
              actorId,
              now,
            ),
          }
        : { handoff: next };
    }
    if (intent?.action === 'cancel' && previous.state !== 'planned') {
      throw new BadRequestException('No planned handoff to cancel');
    }
    if (intent?.action === 'revoke' && previous.state !== 'awaiting') {
      throw new BadRequestException('No active handoff to revoke');
    }
    if (
      previous.state === 'planned' &&
      (closed || intent?.action === 'cancel')
    ) {
      return {
        handoff: { revision: previous.revision + 1, state: 'not_transferred' },
      };
    }
    if (
      closed &&
      previous.state === 'needs_psychologist' &&
      !previous.requestId
    ) {
      return {
        handoff: { revision: previous.revision + 1, state: 'not_transferred' },
      };
    }
    if (
      ((closed &&
        ['awaiting', 'needs_psychologist'].includes(previous.state)) ||
        intent?.action === 'revoke') &&
      previous.requestId
    ) {
      const next: ApplicationHandoff = {
        revision: previous.revision + 1,
        state: 'revoked',
        reason: closed ? 'closed' : 'revoked',
        requestId: previous.requestId,
      };
      return {
        reservation: await this.changeReservation(previous, next, actorId, now),
      };
    }
    return {};
  }

  private async changeReservation(
    previous: ApplicationHandoff,
    next: ApplicationHandoff,
    actorId: string,
    at: Date,
  ): Promise<HandoffReservation> {
    const row = await this.records.requests.findOne({
      _id: oid(previous.requestId),
    });
    if (!row) throw new ConflictException({ code: 'handoff_changed' });
    await new TherapyRequestRelations(this.records.db).require(row);
    await this.records.checkPending(row);
    const restoreArchived =
      isLinkedArchivedRequest(row) && !!next.psychologistId;
    if (
      row.acceptancePending ||
      row.accepted ||
      (row.status === 'archived' && !isLinkedArchivedRequest(row))
    )
      throw new ConflictException({ code: 'handoff_changed' });
    return {
      requestGuard: selectedAssignmentFence(row),
      restoreArchived,
      id: randomUUID(),
      kind: 'change',
      previous,
      next,
      requestId: previous.requestId,
      actorId,
      at,
    };
  }

  async assertIndexReady() {
    const indexes = await this.records.requests
      .indexes()
      .catch((error: Error & { code?: number }) => {
        if (error.code === 26) return [];
        throw error;
      });
    const index = indexes.find(
      ({ name }) => name === sourceApplicationIndexName,
    );
    if (
      !index?.unique ||
      Object.keys(index.key).length !== 1 ||
      index.key.sourceApplicationId !== 1 ||
      index.partialFilterExpression?.sourceApplicationId?.$type !==
        'objectId' ||
      Object.keys(index.partialFilterExpression).length !== 1 ||
      Object.keys(index.partialFilterExpression.sourceApplicationId).length !==
        1
    ) {
      throw new ServiceUnavailableException({
        code: 'handoff_index_unavailable',
        message: 'The website source index is unavailable',
      });
    }
  }

  async processDue(now = this.now()) {
    const cursor = this.applications
      .find({
        ...publishedApplication(),
        $or: [
          { 'reservation.id': { $exists: true } },
          {
            ...inboxApplication(),
            ...unownedApplication(),
            'handoff.state': 'planned',
            'handoff.notice.dueAt': { $lte: now },
            activeSave: null,
          },
        ],
      })
      .sort({ _id: 1 })
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const row of cursor) {
        if (this.shutdownStarted) break;
        const application = row as unknown as ApplicationRow;
        try {
          const current = application.reservation
            ? application
            : await this.reserveCreation(application, now);
          if (current?.reservation) await this.finish(current);
        } catch {
          this.logger.warn('handoff_recovery_failed');
        }
      }
    } finally {
      await cursor.close();
    }
  }

  private async reserveCreation(application: ApplicationRow, now: Date) {
    const previous = application.handoff;
    const contacts = handoffContacts(application);
    const psychologist =
      contacts && (await this.eligiblePsychologist(previous.psychologistId));
    const closed = isClosedApplication(application.status);
    if (closed || !contacts || !psychologist) {
      return this.changeApplication(application, {
        handoff: {
          revision: previous.revision + 1,
          state: closed || !contacts ? 'not_transferred' : 'needs_psychologist',
          reason: closed
            ? 'closed'
            : contacts
            ? 'ineligible'
            : 'contact_missing',
          ...(!closed && contacts
            ? {
                followup: assignmentNotice(
                  `${previous.notice.operation}:ineligible`,
                  now,
                ),
              }
            : {}),
        },
      });
    }
    await this.assertIndexReady();
    const requestId = newId();
    const { message, specialization, consultationFormat } =
      application.payload ?? {};
    const modern =
      application.schemaVersion === 2 || application.schemaVersion === 3;
    const snapshot: HandoffSnapshot = {
      name: application.applicant.name,
      ...(typeof message === 'string' && message.trim()
        ? { description: message.trim() }
        : {}),
      ...(!modern && typeof specialization === 'string' && specialization.trim()
        ? { specialization }
        : {}),
      ...(modern &&
      typeof consultationFormat === 'string' &&
      consultationFormat.trim()
        ? { consultationFormat }
        : {}),
      ...contacts,
    };
    const next: ApplicationHandoff = {
      ...previous,
      ...psychologist,
      requestId,
      state: 'awaiting',
    };
    return this.changeApplication(application, {
      reservation: {
        id: randomUUID(),
        kind: 'create',
        requestId,
        at: now,
        actorId: previous.plannedBy,
        previous,
        next,
        snapshot,
      },
    });
  }

  async changeApplication(
    application: ApplicationRow,
    patch: Record<string, unknown>,
    hiddenArchive = false,
  ) {
    return (await this.applications
      .findOneAndUpdate(
        {
          _id: application._id,
          editRevision: application.editRevision ?? null,
          ...(hiddenArchive
            ? {
                ...publishedApplication(),
                trash: application.trash,
                'handoff.state': 'revoked',
                'handoff.psychologistId': null,
                'handoff.revision': application.handoff.revision,
              }
            : inboxApplication()),
          ...unownedApplication(),
          visibilityRevision: application.visibilityRevision ?? null,
        },
        { $set: patch, $inc: { editRevision: 1 } },
        { new: true },
      )
      .lean()
      .exec()) as unknown as ApplicationRow;
  }

  finish(application: ApplicationRow): Promise<ApplicationRow> {
    const reservation = application.reservation;
    if (!reservation) return Promise.resolve(application);
    const existing = this.running.get(reservation.id);
    if (existing) return existing;
    const promise = this.commitReservation(application, reservation).finally(
      () => this.running.delete(reservation.id),
    );
    this.running.set(reservation.id, promise);
    return promise;
  }

  private requestFence(
    source: Types.ObjectId,
    reservation: HandoffReservation,
  ) {
    return {
      _id: oid(reservation.requestId),
      sourceApplicationId: source,
      'websiteHandoff.revision': reservation.previous.revision,
      psychologist: reservation.previous.psychologistId
        ? oid(reservation.previous.psychologistId)
        : null,
    };
  }

  private async commitReservation(
    application: ApplicationRow,
    reservation: HandoffReservation,
  ) {
    const current = await this.findApplication(String(application._id));
    if (current.reservation?.id !== reservation.id) return current;
    const requests = this.records.requests;
    const fence = this.requestFence(application._id, reservation);
    const next = reservation.next;
    const history = {
      state: next.state,
      owner: next.psychologistId,
      reason: next.reason,
      actorId: reservation.actorId,
      at: reservation.at,
      revision: next.revision,
      operationId: reservation.id,
    };
    if (reservation.kind === 'create') {
      await this.assertIndexReady();
      const { snapshot } = reservation;
      const contacts = [
        {
          network: snapshot.contact.type,
          username:
            snapshot.contact.type === 'phone'
              ? snapshot.contact.phoneE164
              : `@${snapshot.contact.username}`,
          hidden: false,
        },
      ];
      const analytics = classifyTherapyRequestAnalytics({
        name: snapshot.name,
        descr: snapshot.description,
        contacts,
      });
      const identity = { sourceApplicationId: application._id };
      await requests.updateOne(
        identity,
        {
          $setOnInsert: {
            _id: oid(reservation.requestId),
            ...identity,
            ...(reservation.actorId ? { createdBy: reservation.actorId } : {}),
            ...beginAssignment({}, reservation.at).$set,
            name: snapshot.name,
            ...(snapshot.description ? { descr: snapshot.description } : {}),
            contacts,
            psychologist: oid(next.psychologistId),
            accepted: false,
            handoffSnapshot: snapshot,
            websiteHandoff: { revision: next.revision, state: next.state },
            handoffHistory: [history],
            ...analytics,
            createdAt: reservation.at,
            updatedAt: reservation.at,
          },
        },
        { upsert: true },
      );
      const inserted = await requests.findOne(identity, {
        projection: { _id: 1 },
      });
      if (String(inserted?._id) !== reservation.requestId) {
        throw new ConflictException('Unexpected linked request identity');
      }
    } else if (reservation.kind === 'reminder_initialize') {
      const row = await requests.findOne({ _id: fence._id });
      if (!row) throw new ConflictException({ code: 'handoff_changed' });
      if (!Object.prototype.hasOwnProperty.call(row, 'assignmentRevision')) {
        await new TherapyRequestRelations(this.records.db).require(row);
        await this.records.checkPending(row);
        const assignment = reservation.assignedAt
          ? beginAssignment(row, reservation.assignedAt)
          : endAssignment(row);
        const creator = originalCreator(row);
        const result = await requests.updateOne(
          {
            ...fence,
            ...reservation.requestGuard,
            assignmentRevision: { $exists: false },
          },
          {
            $set: {
              ...assignment.$set,
              ...(!row.createdBy && creator ? { createdBy: creator } : {}),
            },
          },
        );
        if (!result.matchedCount)
          throw new ConflictException({
            code: TherapyReminderError.AssignmentStale,
          });
      }
    } else if (reservation.kind === 'waiting') {
      const row = await requests.findOne({ _id: fence._id });
      if (!row) throw new ConflictException({ code: 'handoff_changed' });
      await new TherapyRequestRelations(this.records.db).require(row);
      const result = await requests.updateOne(
        {
          ...fence,
          ...reservation.requestGuard,
          accepted: { $ne: true },
          acceptancePending: { $ne: true },
          status: { $ne: 'archived' },
        },
        {
          $set: {
            waitingForClientAt: row.waitingForClientAt ?? reservation.at,
          },
        },
      );
      if (!result.matchedCount)
        throw new ConflictException({
          code: TherapyReminderError.AssignmentStale,
        });
    } else if (reservation.kind === 'edit') {
      const row = await requests.findOne({ _id: fence._id });
      if (!row) throw new ConflictException({ code: 'handoff_changed' });
      if (
        !row.handoffHistory?.some(
          (event: mongo.Document) => event.operationId === reservation.id,
        )
      ) {
        await new TherapyRequestRelations(this.records.db).require(row);
        await this.records.checkPending(row);
        const changed = await requests.updateOne(
          { ...fence, ...reservation.requestGuard },
          {
            $set: { ...reservation.patch, updatedAt: reservation.at },
            $unset: { lastTransition: '' },
            $inc: { courseRevision: 1 },
            $push: { handoffHistory: history } as mongo.Document,
          },
        );
        if (!changed.matchedCount)
          throw new ConflictException({
            code: TherapyReminderError.AssignmentStale,
          });
      }
    } else if (
      reservation.kind === 'manual_archive' ||
      reservation.kind === 'system_archive' ||
      reservation.kind === 'system_restore'
    ) {
      await this.commitSystemTransition(
        application,
        reservation,
        fence,
        history,
      );
    } else if (reservation.kind === 'delete') {
      const row = await requests.findOne({ _id: fence._id });
      if (row && !next.deletedRequest) {
        await new TherapyRequestRelations(this.records.db).require(row);
        await this.records.checkPending(row);
        const attempts = await this.records.db
          .collection('applicationassignmentdeliveries')
          .find({
            applicationId: String(application._id),
            channel: reminderCapability,
            requestId: reservation.requestId,
          })
          .toArray();
        const deliveries = [];
        for (const attempt of attempts) {
          if (!attempt.grantedAt) continue;
          if (!(await validReminderHistory(this.records.db, attempt)))
            throw new ConflictException({
              code: TherapyReminderError.HistoryInvalid,
            });
          deliveries.push({
            claimId: String(attempt._id),
            handoffRevision: attempt.parts[0].revision,
            assignmentRevision: attempt.assignmentRevision,
          });
        }
        const proof = { requestId: reservation.requestId, deliveries };
        const saved = await this.applications
          .updateOne(
            { _id: application._id, 'reservation.id': reservation.id },
            { $set: { 'reservation.next.deletedRequest': proof } },
          )
          .exec();
        if (!saved.matchedCount)
          throw new ConflictException({ code: 'handoff_changed' });
        next.deletedRequest = proof;
      }
      if (!row && !next.deletedRequest)
        throw new ConflictException({
          code: TherapyReminderError.HistoryInvalid,
        });
      await requests.deleteOne({
        ...fence,
        ...reservation.requestGuard,
        accepted: { $ne: true },
        acceptancePending: { $ne: true },
        clientEntryId: null,
        status: { $ne: 'archived' },
      });
      if (await requests.findOne({ _id: fence._id }))
        throw new ConflictException('The linked request is protected');
    } else if (reservation.kind === 'accept') {
      await this.completeAcceptance(application, reservation, fence, history);
    } else {
      const legacy = isLegacyCourseSchema();
      const row = await requests.findOne({ _id: fence._id });
      const applied = row?.handoffHistory?.some(
        (event: mongo.Document) => event.operationId === reservation.id,
      );
      if (!applied && row)
        await new TherapyRequestRelations(this.records.db).require(row);
      const assignment = next.psychologistId
        ? beginAssignment(row ?? {}, reservation.at)
        : endAssignment(row ?? {});
      const restored =
        reservation.restoreArchived && row?.status === 'archived';
      const result = applied
        ? { matchedCount: 1 }
        : await requests.updateOne(
            {
              ...fence,
              ...reservation.requestGuard,
              accepted: { $ne: true },
              acceptancePending: { $ne: true },
              status: isLinkedArchivedRequest(row ?? {})
                ? 'archived'
                : { $ne: 'archived' },
            },
            {
              $set: {
                ...assignment.$set,
                ...(restored
                  ? { status: 'pending', transitionedAt: reservation.at }
                  : {}),
                websiteHandoff: { revision: next.revision, state: next.state },
                updatedAt: reservation.at,
                ...(next.psychologistId
                  ? { psychologist: oid(next.psychologistId) }
                  : {}),
              },
              $unset: {
                ...assignment.$unset,
                ...(!legacy ? { lastTransition: '' } : {}),
                ...(!next.psychologistId ? { psychologist: '' } : {}),
              },
              ...(!legacy ? { $inc: { courseRevision: 1 } } : {}),
              $push: {
                handoffHistory: history,
                ...(reservation.returned
                  ? { returnNotifications: reservation.returned }
                  : {}),
                ...(restored
                  ? {
                      history: {
                        action: 'restore',
                        at: reservation.at,
                        by: reservation.actorId,
                        inputVersion: requestVersion(row),
                      },
                    }
                  : {}),
              } as mongo.Document,
            },
          );
      if (
        !result.matchedCount &&
        !(await requests.findOne({
          _id: fence._id,
          sourceApplicationId: application._id,
          'websiteHandoff.revision': next.revision,
          'handoffHistory.operationId': reservation.id,
        }))
      ) {
        throw new ConflictException('The linked request has changed');
      }
    }
    await this.applications
      .updateOne(
        { _id: application._id, 'reservation.id': reservation.id },
        {
          $set: { handoff: next },
          $unset: { reservation: 1 },
          $inc: { editRevision: 1 },
        },
      )
      .exec();
    return this.findApplication(String(application._id));
  }

  async managementPermission(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
  ) {
    if (
      !isBotActor(actor) ||
      !canManageLinked(request, actor) ||
      isLegacyCourseSchema()
    )
      return null;
    if (
      request.accepted ||
      (request.accepted != null && typeof request.accepted !== 'boolean') ||
      request.acceptancePending ||
      request.acceptance ||
      request.legacyHandoffAcceptance ||
      request.status === 'archived'
    )
      return null;
    const relation = await new TherapyRequestRelations(this.records.db).require(
      request,
    );
    if (
      relation.kind !== 'linked' ||
      !applicationAvailable(relation.application) ||
      !['awaiting', 'needs_psychologist', 'revoked'].includes(
        relation.application.handoff.state,
      ) ||
      relation.application.handoff.reason === 'deleted'
    )
      return null;
    await this.records.checkPending(request);
    return {
      handoffRevision: relation.application.handoff.revision as number,
      actions: [
        'transfer',
        'edit',
        'close',
        ...(actor.roles.includes(Role.Admin) ? ['delete'] : []),
      ],
    };
  }

  private async currentManager(request: mongo.Document, actor: CourseActor) {
    const id = validateObjectId(actor.userId);
    const user =
      id &&
      (await this.records.db
        .collection('users')
        .findOne({ _id: oid(id) }, { projection: { roles: 1 } }));
    const current = {
      ...actor,
      roles: actor.roles.filter((role) => user?.roles?.includes(role)),
    };
    if (!isBotActor(current) || !canManageLinked(request, current))
      throw new ForbiddenException();
    return current;
  }

  async manageLinked(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
    command: LinkedManagementCommand,
  ) {
    requirePreparedCourseSchema();
    actor = await this.currentManager(request, actor);
    if (command.context !== 'general') throw new ForbiddenException();
    const permission = await this.managementPermission(request, actor);
    if (!permission || permission.handoffRevision !== command.handoffRevision)
      throw new ConflictException({
        code: TherapyReminderError.AssignmentStale,
      });
    if (!permission.actions.includes(command.action))
      throw new ForbiddenException();
    assertAssignmentSelection(request, command);
    const application = await this.findApplication(
      String(request.sourceApplicationId),
    );
    if (
      !applicationAvailable(application) ||
      application.handoff.revision !== command.handoffRevision
    )
      throw new ConflictException({ code: 'handoff_changed' });
    const previous = application.handoff;
    const at = this.now(),
      id = randomUUID();
    let next = previous;
    if (command.action === 'transfer') {
      if (!this.enabled)
        applicationError(503, 'application_assignments_disabled');
      if (!directContact(application))
        throw new BadRequestException({ code: 'direct_contact_required' });
      const target = await this.eligiblePsychologist(command.psychologist);
      if (!target)
        throw new BadRequestException({ code: 'psychologist_unavailable' });
      if (previous.psychologistId === target.psychologistId) return true;
      next = {
        ...target,
        revision: previous.revision + 1,
        requestId: previous.requestId,
        state: 'awaiting',
        notice: assignmentNotice(
          id,
          new Date(at.getTime() + assignmentDelayMs),
        ),
      };
    } else if (command.action === 'close' || command.action === 'delete') {
      next = {
        revision: previous.revision + 1,
        requestId: previous.requestId,
        state: 'revoked',
        reason: command.action === 'delete' ? 'deleted' : 'closed',
      };
    }
    if (!Number.isSafeInteger(next.revision))
      throw new ConflictException({ code: 'handoff_changed' });
    // Recheck current roles after asynchronous contact/target/history checks.
    actor = await this.currentManager(request, actor);
    if (command.action === 'delete' && !actor.roles.includes(Role.Admin))
      throw new ForbiddenException();
    const common = {
      id,
      requestId: String(request._id),
      at,
      actorId: actor.userId,
      previous,
      next,
      requestGuard: {
        ...selectedAssignmentFence(request),
        createdBy: request.createdBy ?? null,
      },
      selection: command,
    };
    const reservation: HandoffReservation =
      command.action === 'edit'
        ? {
            ...common,
            kind: 'edit',
            patch: {
              ...(command.name !== undefined ? { name: command.name } : {}),
              ...(command.descr !== undefined ? { descr: command.descr } : {}),
            },
          }
        : command.action === 'close'
        ? { ...common, kind: 'manual_archive', comment: command.comment }
        : {
            ...common,
            kind: command.action === 'delete' ? 'delete' : 'change',
          };
    const reserved = await this.changeApplication(application, { reservation });
    if (!reserved) throw new ConflictException({ code: 'handoff_changed' });
    await this.finish(reserved);
    return true;
  }

  async initializeReminders(
    request: mongo.WithId<mongo.Document>,
    assignedAt?: Date,
  ) {
    const relation = await new TherapyRequestRelations(this.records.db).require(
      request,
    );
    if (
      relation.kind !== 'linked' ||
      !applicationAvailable(relation.application)
    )
      return false;
    const app = await this.findApplication(String(relation.application._id));
    const reservation: HandoffReservation = {
      id: randomUUID(),
      kind: 'reminder_initialize',
      requestId: String(request._id),
      at: this.now(),
      previous: app.handoff,
      next: app.handoff,
      requestGuard: selectedAssignmentFence(request),
      assignedAt,
    };
    const reserved = await this.changeApplication(app, { reservation });
    if (!reserved) return false;
    await this.finish(reserved);
    return true;
  }

  async systemArchive(
    request: mongo.WithId<mongo.Document>,
    reason: SystemArchiveReason,
    at: Date,
    boundary?: { monthStart: Date; cutoverAt: Date },
  ) {
    const relation = await new TherapyRequestRelations(this.records.db).require(
      request,
    );
    if (relation.kind !== 'linked')
      throw new ConflictException({ code: 'REQUEST_LINK_INVALID' });
    const application = await this.findApplication(
      String(relation.application._id),
    );
    const previous = application.handoff;
    const hidden =
      reason === 'initial_cleanup' &&
      !!application.trash &&
      previous.state === 'revoked' &&
      !previous.psychologistId;
    const passive =
      reason === 'initial_cleanup' &&
      previous.state === 'revoked' &&
      !previous.psychologistId;
    if (
      (!passive && !applicationAvailable(application)) ||
      [
        'reservation',
        'activeSave',
        'writeAttempt',
        'registrationWrite',
        'lifecycleOperation',
        'replyOperation',
        'deliveryOperation',
      ].some((key) => application[key] != null)
    )
      return false;
    if (
      !['awaiting', 'revoked', 'needs_psychologist'].includes(previous.state) ||
      request.accepted ||
      request.acceptancePending ||
      request.status === 'archived'
    )
      return false;
    await this.records.checkPending(request);
    const next: ApplicationHandoff =
      previous.state === 'awaiting'
        ? {
            revision: previous.revision + 1,
            state: 'revoked',
            reason: 'revoked',
            requestId: previous.requestId,
          }
        : previous;
    const reservation: HandoffReservation = {
      id: randomUUID(),
      kind: 'system_archive',
      requestId: String(request._id),
      previous,
      next,
      at,
      reason,
      ...boundary,
      requestGuard: selectedAssignmentFence(request),
    };
    const reserved = await this.changeApplication(
      application,
      { reservation },
      hidden,
    );
    if (!reserved) return false;
    await this.finish(reserved);
    return true;
  }

  async restorePermission(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
  ) {
    if (!actor.roles.includes(Role.Admin) || !isLinkedArchivedRequest(request))
      return null;
    const relation = await new TherapyRequestRelations(this.records.db).require(
      request,
    );
    if (
      relation.kind !== 'linked' ||
      !applicationAvailable(relation.application) ||
      !directContact(relation.application as unknown as Application)
    )
      return null;
    const event = request.history[request.history.length - 1];
    if (
      !event.operationId ||
      request.psychologist != null ||
      !['revoked', 'needs_psychologist'].includes(
        relation.application.handoff.state,
      )
    )
      return null;
    const targetOwner = rawId(event.previousOwner);
    if (targetOwner && !(await this.eligiblePsychologist(targetOwner)))
      return null;
    await this.records.checkPending(request);
    return { expectedVersion: requestVersion(request), targetOwner };
  }

  async restoreSystemArchive(
    id: string,
    actor: CourseActor,
    command: {
      expectedVersion: string;
      operationId?: string;
      targetOwner?: string | null;
    },
  ) {
    if (!actor.roles.includes(Role.Admin)) throw new ForbiddenException();
    if (
      !command.operationId ||
      !Object.prototype.hasOwnProperty.call(command, 'targetOwner')
    )
      throw new BadRequestException({
        code: TherapyReminderError.RestoreSelectionRequired,
      });
    let request = await this.linkedRequest(id);
    if (!request) throw new NotFoundException();
    let app = await this.findApplication(String(request.sourceApplicationId));
    if (
      app.reservation?.kind === 'system_restore' &&
      app.reservation.requestId === id &&
      app.reservation.id === command.operationId &&
      app.reservation.actorId === actor.userId &&
      app.reservation.inputVersion === command.expectedVersion &&
      app.reservation.targetOwner === command.targetOwner
    ) {
      await this.finish(app);
      request = await this.linkedRequest(id);
      app = await this.findApplication(String(app._id));
    }
    await new TherapyRequestRelations(this.records.db).require(request);
    const last = request.lastTransition;
    if (
      last?.operationId === command.operationId &&
      last.action === 'restore' &&
      last.by === actor.userId &&
      last.inputVersion === command.expectedVersion &&
      last.targetOwner === command.targetOwner &&
      request.status === 'pending' &&
      rawId(request.psychologist) === command.targetOwner &&
      last.resultCourseRevision === (request.courseRevision ?? 0) &&
      last.assignmentRevision === request.assignmentRevision &&
      last.handoffRevision === app.handoff.revision
    )
      return this.restoreReceipt(request);
    if (
      request.history?.some(
        (event: mongo.Document) => event.operationId === command.operationId,
      )
    )
      throw new ConflictException({ code: 'VERSION_STALE' });
    const permission = await this.restorePermission(request, actor);
    if (
      !permission ||
      permission.expectedVersion !== command.expectedVersion ||
      permission.targetOwner !== command.targetOwner
    )
      throw new ConflictException({ code: 'VERSION_STALE' });
    const previous = app.handoff;
    const target =
      permission.targetOwner &&
      (await this.eligiblePsychologist(permission.targetOwner));
    const next: ApplicationHandoff = target
      ? {
          ...target,
          state: 'awaiting',
          revision: previous.revision + 1,
          requestId: id,
        }
      : previous;
    const reservation: HandoffReservation = {
      id: command.operationId,
      kind: 'system_restore',
      actorId: actor.userId,
      inputVersion: command.expectedVersion,
      targetOwner: permission.targetOwner,
      requestId: id,
      at: this.now(),
      previous,
      next,
      requestGuard: selectedAssignmentFence(request),
    };
    const reserved = await this.changeApplication(app, { reservation });
    if (!reserved) throw new ConflictException({ code: 'handoff_changed' });
    await this.finish(reserved);
    return this.restoreSystemArchive(id, actor, command);
  }

  restoreReceipt(request: mongo.Document) {
    const event = request.lastTransition;
    return {
      therapyRequestId: String(request._id),
      psychologistId: rawId(request.psychologist),
      clientEntryId: null,
      status: request.status,
      transitionedAt: request.transitionedAt,
      operationId: event.operationId,
      inputVersion: event.inputVersion,
      assignmentRevision: request.assignmentRevision,
      handoffRevision: request.websiteHandoff.revision,
      expectedVersion: requestVersion(request),
    };
  }

  private async commitSystemTransition(
    application: ApplicationRow,
    reservation: Extract<
      HandoffReservation,
      { kind: 'system_archive' | 'manual_archive' | 'system_restore' }
    >,
    fence: mongo.Document,
    history: mongo.Document,
  ) {
    const requests = this.records.requests;
    const request = await requests.findOne({ _id: oid(reservation.requestId) });
    if (!request) throw new ConflictException({ code: 'handoff_changed' });
    if (
      request.history?.some(
        (event: mongo.Document) => event.operationId === reservation.id,
      )
    ) {
      if (
        request.history[request.history.length - 1].operationId ===
          reservation.id &&
        request.websiteHandoff?.revision === reservation.next.revision
      )
        return;
      throw new ConflictException({ code: 'VERSION_STALE' });
    }
    const relation = await new TherapyRequestRelations(this.records.db).require(
      request,
    );
    if (
      relation.kind !== 'linked' ||
      relation.application.reservation?.id !== reservation.id
    )
      throw new ConflictException({ code: 'handoff_changed' });
    if (
      reservation.kind === 'system_archive' ||
      reservation.kind === 'manual_archive'
    ) {
      const changed = await new CourseArchive(this.records, () =>
        this.now(),
      ).archivePending(
        request,
        reservation.kind === 'system_archive' ? reservation.reason : null,
        reservation.at,
        {
          ...(reservation.kind === 'system_archive'
            ? {
                monthStart: reservation.monthStart,
                cutoverAt: reservation.cutoverAt,
              }
            : {
                manual: {
                  by: reservation.actorId,
                  comment: reservation.comment,
                },
              }),
          operationId: reservation.id,
          expected: reservation.requestGuard,
          set: {
            websiteHandoff: {
              revision: reservation.next.revision,
              state: reservation.next.state,
            },
            updatedAt: reservation.at,
          },
          unset: { psychologist: '' },
          handoffHistory: history,
        },
      );
      if (!changed) throw new ConflictException({ code: 'VERSION_STALE' });
    } else {
      if (
        !isLinkedArchivedRequest(request) ||
        requestVersion(request) !== reservation.inputVersion
      )
        throw new ConflictException({ code: 'VERSION_STALE' });
      await this.records.checkPending(request);
      const target = reservation.targetOwner;
      const assignment = target
        ? beginAssignment(request, reservation.at)
        : endAssignment(request);
      const creator = originalCreator(request);
      const event = {
        action: 'restore',
        at: reservation.at,
        by: reservation.actorId,
        inputVersion: reservation.inputVersion,
        operationId: reservation.id,
      };
      const changed = await requests.updateOne(
        {
          ...fence,
          ...reservation.requestGuard,
          status: 'archived',
          accepted: { $ne: true },
          acceptancePending: { $ne: true },
          clientEntryId: null,
        },
        {
          $set: {
            ...assignment.$set,
            ...(!request.createdBy && creator ? { createdBy: creator } : {}),
            status: 'pending',
            transitionedAt: reservation.at,
            updatedAt: reservation.at,
            ...(target ? { psychologist: oid(target) } : {}),
            websiteHandoff: {
              revision: reservation.next.revision,
              state: reservation.next.state,
            },
            lastTransition: {
              ...event,
              targetOwner: target,
              resultCourseRevision: (request.courseRevision ?? 0) + 1,
              assignmentRevision: assignment.$set.assignmentRevision,
              handoffRevision: reservation.next.revision,
            },
          },
          $unset: {
            ...assignment.$unset,
            ...(!target ? { psychologist: '' } : {}),
          },
          $inc: { courseRevision: 1 },
          $push: { history: event, handoffHistory: history } as mongo.Document,
        },
      );
      if (!changed.matchedCount)
        throw new ConflictException({ code: 'VERSION_STALE' });
    }
  }

  private async completeAcceptance(
    application: ApplicationRow,
    reservation: Extract<HandoffReservation, { kind: 'accept' }>,
    fence: ReturnType<ApplicationHandoffService['requestFence']>,
    history: mongo.Document,
  ) {
    const records = this.records;
    const { next } = reservation;
    const committed = () =>
      records.requests.findOne({
        _id: fence._id,
        sourceApplicationId: application._id,
        'websiteHandoff.revision': next.revision,
        accepted: true,
      });
    const current = await records.requests.findOne(fence);
    if (!current) {
      if (await committed()) return;
      throw new ConflictException('The linked request has changed');
    }
    try {
      if (isLegacyCourseSchema()) {
        await this.acceptLegacy(current, reservation, fence);
      } else {
        await new RequestAcceptance(records, () => this.now()).accept(
          reservation.requestId,
          next.psychologistId,
          { ...reservation.choice, ...reservation.selection },
          reservation.previous.revision,
        );
      }
    } catch (error) {
      if (error instanceof ConflictException) {
        const after = await records.requests.findOne(fence);
        if (!after && (await committed())) return;
        if (
          after &&
          !after.accepted &&
          !after.acceptancePending &&
          !after.legacyHandoffAcceptance
        ) {
          await this.applications
            .updateOne(
              { _id: application._id, 'reservation.id': reservation.id },
              { $unset: { reservation: 1 }, $inc: { editRevision: 1 } },
            )
            .exec();
        }
      }
      throw error;
    }
    const accepted = await records.requests.updateOne(
      { ...fence, accepted: true },
      {
        $set: {
          websiteHandoff: { revision: next.revision, state: next.state },
        },
        $push: { handoffHistory: history } as mongo.Document,
      },
    );
    if (!accepted.matchedCount && !(await committed()))
      throw new ConflictException('The linked acceptance is unfinished');
  }

  private async acceptLegacy(
    request: mongo.WithId<mongo.Document>,
    reservation: Extract<HandoffReservation, { kind: 'accept' }>,
    fence: ReturnType<ApplicationHandoffService['requestFence']>,
  ) {
    if (request.accepted) return;
    if (reservation.choice)
      throw new ConflictException({ code: 'COURSE_MIGRATION_REQUIRED' });
    await withLegacyRosterWrite(async () => {
      const records = this.records;
      const owner = reservation.previous.psychologistId;
      const profile = await records.profiles.findOne({ _id: oid(owner) });
      if (!(await records.ownerExists(profile)))
        throw new ConflictException({ code: 'OWNER_MISSING' });
      const existingUser = rawId(request.user);
      const userId =
        existingUser ??
        commandDigest(['linked-acceptance', reservation.id]).slice(0, 24);
      if (
        existingUser &&
        !(await records.users.findOne({ _id: oid(userId) }))
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'CLIENT_USER_MISSING',
        });
      }
      await records.requests.updateOne(
        { ...fence, accepted: { $ne: true } },
        {
          $set: {
            legacyHandoffAcceptance: {
              id: reservation.id,
              userId,
              ownerUserId: rawId(profile.user),
            },
          },
        },
      );
      if (!existingUser) {
        await records.users.updateOne(
          { _id: oid(userId) },
          {
            $setOnInsert: {
              name: request.name,
              contacts: request.contacts,
              roles: [Role.User],
              timeZone: DEFAULT_TIMEZONE,
            },
          },
          { upsert: true },
        );
      }
      const client = {
        user: oid(userId),
        descr: '',
        therapyRequest: fence._id,
      };
      const requestMatch = { $in: refs(reservation.requestId) };
      await records.profiles.updateOne(
        {
          _id: oid(owner),
          'clients.therapyRequest': { $nin: refs(reservation.requestId) },
        },
        { $push: { clients: client } },
        { collation: idCollation },
      );
      if (
        !(await records.profiles.findOne(
          {
            _id: oid(owner),
            clients: {
              $elemMatch: {
                therapyRequest: requestMatch,
                user: { $in: refs(userId) },
              },
            },
          },
          { collation: idCollation },
        ))
      )
        throw new ConflictException('The linked client entry is unfinished');
      await records.requests.updateOne(
        {
          ...fence,
          'legacyHandoffAcceptance.id': reservation.id,
          accepted: { $ne: true },
        },
        {
          $set: {
            ...endAssignment(request).$set,
            accepted: true,
            user: oid(userId),
            updatedAt: new Date(),
          },
          $unset: {
            legacyHandoffAcceptance: '',
            ...endAssignment(request).$unset,
          },
        },
      );
    });
  }

  /** Lifecycle owns the parent throughout both writes; never invokes status closure. */
  async applyLifecycleTrash(
    id: string,
    operation: ApplicationLifecycleOperation,
  ) {
    const row = await this.findApplication(id);
    if (
      row.lifecycleOperation?.key !== operation.key ||
      row.lifecycleOperation.generation !== operation.generation ||
      row.lifecycleOperation.phase !== 'issues_closed'
    )
      applicationError(409, 'application_busy');
    const previous = operation.handoff;
    if (
      !previous ||
      previous.state === 'accepted' ||
      !['planned', 'awaiting', 'needs_psychologist'].includes(previous.state)
    )
      return;
    const next: ApplicationHandoff = {
      revision: previous.revision + 1,
      state: previous.requestId ? 'revoked' : 'not_transferred',
      reason: 'trashed',
      ...(previous.requestId ? { requestId: previous.requestId } : {}),
    };
    if (previous.requestId) {
      const requestId = validateObjectId(previous.requestId);
      if (!requestId) applicationError(409, 'application_version_conflict');
      const request = await this.records.requests.findOne({
        _id: oid(requestId),
      });
      const applied = request?.handoffHistory?.some(
        (entry: mongo.Document) =>
          entry.operationId === operation.key &&
          entry.revision === next.revision,
      );
      if (!applied) {
        if (!request) applicationError(409, 'application_version_conflict');
        await new TherapyRequestRelations(this.records.db).require(request);
        const result = await this.records.requests.updateOne(
          {
            _id: oid(requestId),
            sourceApplicationId: row._id,
            'websiteHandoff.revision': previous.revision,
            accepted: { $ne: true },
            acceptancePending: { $ne: true },
            clientEntryId: null,
            status: isLinkedArchivedRequest(request ?? {})
              ? 'archived'
              : { $ne: 'archived' },
            ...assignmentFence(request),
          },
          {
            $set: {
              ...endAssignment(request).$set,
              websiteHandoff: { state: next.state, revision: next.revision },
              updatedAt: operation.startedAt,
            },
            $unset: { psychologist: '', ...endAssignment(request).$unset },
            $push: {
              handoffHistory: {
                state: next.state,
                reason: 'trashed',
                actorId: operation.actorId,
                at: operation.startedAt,
                revision: next.revision,
                operationId: operation.key,
              },
            },
            ...(!isLegacyCourseSchema() ? { $inc: { courseRevision: 1 } } : {}),
          },
        );
        if (!result.matchedCount) {
          const repeated = await this.records.requests.findOne({
            _id: oid(requestId),
            sourceApplicationId: row._id,
            handoffHistory: {
              $elemMatch: {
                operationId: operation.key,
                revision: next.revision,
              },
            },
          });
          if (!repeated) applicationError(409, 'application_version_conflict');
        }
      }
    }
    await this.applications
      .updateOne(
        {
          _id: row._id,
          'lifecycleOperation.key': operation.key,
          'lifecycleOperation.generation': operation.generation,
          'lifecycleOperation.phase': 'issues_closed',
          'handoff.revision': previous.revision,
        },
        { $set: { handoff: next }, $inc: { editRevision: 1 } },
      )
      .exec();
  }

  async linkedRequest(id: string) {
    if (!rawId(id)) return null;
    return this.records.requests.findOne({
      _id: oid(id),
      sourceApplicationId: { $type: 'objectId' },
    });
  }

  async linkedRequests(ids: string[]) {
    const keys = ids
      .map(rawId)
      .filter((id): id is string => !!id)
      .map(oid);
    if (!keys.length) return new Map<string, mongo.WithId<mongo.Document>>();
    const rows = await this.records.requests
      .find({ _id: { $in: keys }, sourceApplicationId: { $type: 'objectId' } })
      .toArray();
    return new Map(rows.map((row) => [String(row._id), row]));
  }

  async visibleLinked(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
    selection?: LinkedRequestSelection,
  ) {
    const application = await this.findApplication(
      rawId(request.sourceApplicationId),
    );
    const handoff = application.handoff;
    // Accepted therapy retains its independent access after the source is hidden.
    if (
      (application.trash || application.lifecycleOperation) &&
      handoff?.state !== 'accepted'
    ) {
      throw new NotFoundException();
    }
    const reservation = application.reservation;
    if (
      handoff?.requestId !== String(request._id) ||
      (handoff.revision !== request.websiteHandoff?.revision &&
        !(
          reservation?.kind === 'accept' &&
          reservation.requestId === String(request._id) &&
          reservation.previous.revision === handoff.revision &&
          reservation.next.revision === request.websiteHandoff?.revision &&
          request.accepted === true &&
          request.handoffHistory?.some(
            (event: mongo.Document) => event.operationId === reservation.id,
          )
        )) ||
      (reservation && reservation.kind !== 'accept')
    ) {
      throw new ConflictException({ statusCode: 409, code: 'handoff_changed' });
    }
    if (selection || !canManageApplication(actor.roles)) {
      if (
        !actor.roles.includes(Role.Psychologist) ||
        actor.owner !== selection?.owner ||
        selection?.owner !== handoff.psychologistId ||
        selection?.revision !== handoff.revision ||
        !['awaiting', 'accepted'].includes(handoff.state)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'handoff_changed',
        });
      }
    }
    return application;
  }

  async mutateLinked(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
    action: 'accept' | 'decline' | 'redirect' | 'delete' | 'waiting',
    selection?: LinkedRequestSelection,
    target?: string,
    choice?: AcceptTherapyRequestDto,
    decision?: AcceptTherapyRequestDto,
  ) {
    if (action === 'delete' && isBotActor(actor))
      throw new ConflictException({ code: 'handoff_selection_required' });
    if (action === 'accept') {
      const source = await this.findApplication(
        rawId(request.sourceApplicationId),
      );
      const reservation = source.reservation;
      if (reservation?.kind === 'accept') {
        await this.visibleLinked(request, actor, selection);
        if (decision?.continuation) {
          if (
            !actor.roles.includes(Role.Psychologist) ||
            actor.owner !== decision.continuation.owner
          )
            throw new ForbiddenException();
          assertContinuation(request, decision.continuation, reservation);
        } else if (isBotActor(actor) || decision) {
          assertAssignmentAuthority(
            actor,
            decision as AssignmentSelection,
            'accept',
          );
          if (
            !sameSelection(
              reservation.selection,
              decision as AssignmentSelection,
            )
          )
            throw new ConflictException({
              code: TherapyReminderError.AssignmentStale,
            });
        }
        if (
          source.trash ||
          source.activeSave ||
          source.lifecycleOperation ||
          source.writeAttempt ||
          source.registrationWrite ||
          source.replyOperation ||
          source.deliveryOperation ||
          reservation.requestId !== String(request._id) ||
          (choice?.mode &&
            commandDigest(choice) !== commandDigest(reservation.choice))
        )
          throw new ConflictException({ code: 'handoff_busy' });
        // The source reservation proves this operation. Only its own two-document
        // acceptance may temporarily have the next state on the request side.
        if (
          ![reservation.previous.revision, reservation.next.revision].includes(
            request.websiteHandoff?.revision,
          ) ||
          rawId(request.psychologist) !== reservation.previous.psychologistId
        )
          throw new ConflictException({ code: 'handoff_changed' });
        await new TherapyRequestRelations(this.records.db).require({
          ...request,
          accepted: false,
          websiteHandoff: {
            state: reservation.previous.state,
            revision: reservation.previous.revision,
          },
        });
        await this.finish(source);
        return true;
      }
    }
    if (
      action === 'accept' &&
      request.accepted &&
      decision &&
      selection &&
      request.acceptance?.selection &&
      (decision.continuation ||
        sameSelection(
          request.acceptance.selection,
          decision as AssignmentSelection,
        ))
    ) {
      const original = request.acceptance.selection as AssignmentSelection;
      assertAssignmentAuthority(actor, original, 'accept');
      if (decision.continuation) {
        // The bot confirmed the source reservation UUID, not the internal
        // course opening id. A completed handoff retains that UUID in history.
        const event = request.handoffHistory?.at(-1);
        if (
          event?.state !== 'accepted' ||
          event.owner !== selection.owner ||
          event.revision !== request.websiteHandoff?.revision ||
          event.actorId !== actor.userId ||
          !event.operationId ||
          choice
        )
          throw new ConflictException({
            code: TherapyReminderError.ContinuationStale,
          });
        assertContinuation(request, decision.continuation, {
          id: event.operationId,
          selection: original,
        });
      }
      const relation = await new TherapyRequestRelations(
        this.records.db,
      ).require(request);
      if (
        relation.kind !== 'linked' ||
        !applicationAvailable(relation.application) ||
        request.websiteHandoff?.revision !== selection.revision + 1 ||
        request.assignmentRevision !==
          (original.expectedAssignmentRevision ?? 0) ||
        rawId(request.psychologist) !== selection.owner
      )
        throw new ConflictException({
          code: TherapyReminderError.AssignmentStale,
        });
      return new RequestAcceptance(this.records, () => this.now()).accept(
        String(request._id),
        actor.owner,
        { ...choice, ...original },
        request.websiteHandoff.revision,
      );
    }
    const application = await this.visibleLinked(request, actor, selection);
    const previous = application.handoff;
    if (
      action !== 'delete' &&
      (isBotActor(actor) || decision || action === 'waiting')
    ) {
      if (decision?.continuation && action === 'accept') {
        if (
          !actor.roles.includes(Role.Psychologist) ||
          actor.owner !== decision.continuation.owner
        )
          throw new ForbiddenException();
        assertContinuation(
          request,
          decision.continuation,
          application.reservation ?? request.acceptance,
        );
      } else {
        assertAssignmentAuthority(
          actor,
          decision as AssignmentSelection,
          action === 'redirect' ? 'transfer' : action,
        );
        if (application.reservation?.kind === 'accept') {
          if (
            !sameSelection(
              application.reservation.selection,
              decision as AssignmentSelection,
            )
          )
            throw new ConflictException({
              code: TherapyReminderError.AssignmentStale,
            });
        } else
          assertAssignmentSelection(request, decision as AssignmentSelection);
      }
    }
    await new TherapyRequestRelations(this.records.db).require(request);
    if (
      application.trash ||
      application.lifecycleOperation ||
      application.writeAttempt ||
      application.registrationWrite ||
      application.replyOperation ||
      application.deliveryOperation
    )
      throw new ConflictException({ statusCode: 409, code: 'handoff_busy' });
    if (application.reservation) {
      const reservation = application.reservation;
      if (
        action !== 'accept' ||
        reservation.kind !== 'accept' ||
        (choice && commandDigest(choice) !== commandDigest(reservation.choice))
      ) {
        throw new ConflictException({ statusCode: 409, code: 'handoff_busy' });
      }
      await this.finish(application);
      return true;
    }
    if (application.activeSave)
      throw new ConflictException({ statusCode: 409, code: 'handoff_busy' });
    if (
      previous.state !== 'awaiting' &&
      (action !== 'delete' || previous.state === 'accepted')
    ) {
      throw new ConflictException({ statusCode: 409, code: 'handoff_changed' });
    }
    if (action !== 'delete' && isClosedApplication(application.status)) {
      throw new ConflictException({ statusCode: 409, code: 'handoff_changed' });
    }
    if (
      action !== 'delete' &&
      (await this.eligiblePsychologist(previous.psychologistId)) === null
    ) {
      throw new ForbiddenException();
    }
    if (action === 'waiting') {
      if (request.waitingForClientAt) return true;
      const reserved = await this.changeApplication(application, {
        reservation: {
          id: randomUUID(),
          kind: 'waiting',
          requestId: String(request._id),
          at: this.now(),
          actorId: actor.userId,
          previous,
          next: previous,
          requestGuard: selectedAssignmentFence(request),
          selection: decision,
        },
      });
      if (!reserved) throw new ConflictException({ code: 'handoff_changed' });
      await this.finish(reserved);
      return true;
    }
    const revision = previous.revision + 1;
    const requestId = previous.requestId;
    const at = this.now();
    const id = randomUUID();
    const returned =
      action === 'decline' ? returnObligation(request, at, actor) : undefined;
    let next: ApplicationHandoff;
    if (action === 'redirect') {
      const psychologist = await this.eligiblePsychologist(target);
      if (!psychologist)
        throw new BadRequestException('The psychologist is unavailable');
      if (previous.psychologistId === psychologist.psychologistId) return true;
      next = {
        ...psychologist,
        revision,
        requestId,
        state: 'awaiting',
        notice: assignmentNotice(
          id,
          new Date(at.getTime() + assignmentDelayMs),
        ),
      };
    } else if (action === 'accept') {
      next = { ...previous, revision, state: 'accepted', notice: undefined };
    } else {
      next = {
        revision,
        requestId,
        state: action === 'delete' ? 'revoked' : 'needs_psychologist',
        reason: action === 'delete' ? 'deleted' : 'declined',
        ...(action === 'decline'
          ? {
              followup: {
                ...assignmentNotice(id, at),
                returnAuthorId: returned?.authorId ?? null,
              },
            }
          : {}),
      };
    }
    const actorId = actor.userId;
    const reservation: HandoffReservation =
      action === 'accept'
        ? {
            id,
            requestId,
            at,
            previous,
            next,
            kind: 'accept',
            actorId,
            choice,
            selection: decision as AssignmentSelection,
            requestGuard: selectedAssignmentFence(request),
          }
        : {
            id,
            requestId,
            at,
            previous,
            next,
            kind: action === 'delete' ? 'delete' : 'change',
            returned,
            actorId,
            selection: decision as AssignmentSelection,
            requestGuard: selectedAssignmentFence(request),
          };
    const reserved = await this.changeApplication(application, { reservation });
    if (!reserved)
      throw new ConflictException({ statusCode: 409, code: 'handoff_changed' });
    await this.finish(reserved);
    return true;
  }
}
