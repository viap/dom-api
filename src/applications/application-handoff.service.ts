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
  withLegacyRosterWrite,
} from '@/psychologists/course-runtime';
import { DEFAULT_TIMEZONE } from '@/common/const/timezone';
import { CourseActor } from '@/psychologists/course-archive';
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
  ) {
    this.enabled =
      config.get<string>('APPLICATION_ASSIGNMENTS_ENABLED') === 'true';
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
        ? { reservation: this.changeReservation(previous, next, actorId, now) }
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
        reservation: this.changeReservation(previous, next, actorId, now),
      };
    }
    return {};
  }

  private changeReservation(
    previous: ApplicationHandoff,
    next: ApplicationHandoff,
    actorId: string,
    at: Date,
  ): HandoffReservation {
    return {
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

  async processDue(now = new Date()) {
    const due = await this.applications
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
      .sort({ 'handoff.notice.dueAt': 1 })
      .limit(100)
      .lean()
      .exec();
    await Promise.all(
      due.map(async (row) => {
        const application = row as unknown as ApplicationRow;
        try {
          const current = application.reservation
            ? application
            : await this.reserveCreation(application, now);
          if (current?.reservation) await this.finish(current);
        } catch (error) {
          this.logger.warn(
            `Application handoff ${application._id}: ${(error as Error).name}`,
          );
        }
      }),
    );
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
  ) {
    return (await this.applications
      .findOneAndUpdate(
        {
          _id: application._id,
          editRevision: application.editRevision ?? null,
          ...inboxApplication(),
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
    } else if (reservation.kind === 'delete') {
      await requests.deleteOne({
        ...fence,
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
      const result = await requests.updateOne(
        {
          ...fence,
          accepted: { $ne: true },
          acceptancePending: { $ne: true },
          status: { $ne: 'archived' },
        },
        {
          $set: {
            websiteHandoff: { revision: next.revision, state: next.state },
            updatedAt: reservation.at,
            ...(next.psychologistId
              ? { psychologist: oid(next.psychologistId) }
              : {}),
          },
          $unset: {
            ...(!legacy ? { lastTransition: '' } : {}),
            ...(!next.psychologistId ? { psychologist: '' } : {}),
          },
          ...(!legacy ? { $inc: { courseRevision: 1 } } : {}),
          $push: { handoffHistory: history } as mongo.Document,
        },
      );
      if (
        !result.matchedCount &&
        !(await requests.findOne({
          _id: fence._id,
          sourceApplicationId: application._id,
          'websiteHandoff.revision': next.revision,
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
        await new RequestAcceptance(records).accept(
          reservation.requestId,
          next.psychologistId,
          reservation.choice,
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
            accepted: true,
            user: oid(userId),
            updatedAt: new Date(),
          },
          $unset: { legacyHandoffAcceptance: '' },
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
        const result = await this.records.requests.updateOne(
          {
            _id: oid(requestId),
            sourceApplicationId: row._id,
            'websiteHandoff.revision': previous.revision,
            accepted: { $ne: true },
            acceptancePending: { $ne: true },
            clientEntryId: null,
            status: { $ne: 'archived' },
          },
          {
            $set: {
              websiteHandoff: { state: next.state, revision: next.revision },
              updatedAt: operation.startedAt,
            },
            $unset: { psychologist: '' },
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
      .find(
        { _id: { $in: keys }, sourceApplicationId: { $type: 'objectId' } },
        { projection: { sourceApplicationId: 1, websiteHandoff: 1 } },
      )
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
      handoff.revision !== request.websiteHandoff?.revision ||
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
    action: 'accept' | 'decline' | 'redirect' | 'delete',
    selection?: LinkedRequestSelection,
    target?: string,
    choice?: AcceptTherapyRequestDto,
  ) {
    const application = await this.visibleLinked(request, actor, selection);
    const previous = application.handoff;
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
    const revision = previous.revision + 1;
    const requestId = previous.requestId;
    const at = new Date();
    const id = randomUUID();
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
        ...(action === 'decline' ? { followup: assignmentNotice(id, at) } : {}),
      };
    }
    const actorId = actor.userId;
    const reservation: HandoffReservation =
      action === 'accept'
        ? { id, requestId, at, previous, next, kind: 'accept', actorId, choice }
        : {
            id,
            requestId,
            at,
            previous,
            next,
            kind: action === 'delete' ? 'delete' : 'change',
            actorId,
          };
    const reserved = await this.changeApplication(application, { reservation });
    if (!reserved)
      throw new ConflictException({ statusCode: 409, code: 'handoff_changed' });
    await this.finish(reserved);
    return true;
  }
}
