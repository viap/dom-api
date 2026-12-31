import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import { Optional } from '@nestjs/common';
import {
  TherapyRequestClock,
  assignedThrough,
} from '@/therapy-requests/therapy-request-clock';
import {
  TherapyRequestRelations,
  applicationAvailable,
} from '@/therapy-requests/therapy-request-relations';
import {
  AssignmentSelection,
  assertAssignmentAuthority,
  assertAssignmentSelection,
  selectedAssignmentFence,
  assignmentView,
  assignmentFence,
  beginAssignment,
  endAssignment,
  isBotActor,
  continuationFor,
  isLinkedArchivedRequest,
  canManageLinked,
  originalCreator,
  LinkedManagementCommand,
  returnObligation,
} from '@/therapy-requests/therapy-request-assignment';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, mongo, Types } from 'mongoose';
import {
  CourseRecords,
  conflict,
  idCollation,
  oid,
  rawId,
  refs,
} from '@/psychologists/course-records';
import {
  isLegacyCourseSchema,
  requirePreparedCourseSchema,
} from '@/psychologists/course-runtime';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import {
  CourseArchive,
  courseVersion,
  mayManage,
  CourseActor,
} from '@/psychologists/course-archive';
import { RequestAcceptance } from './request-acceptance';
import { AcceptTherapyRequestDto } from './dto/accept-therapy-request.dto';
import { TherapyRequestFilters } from '@/common/types/therapy-request-params.types';
import {
  safeFindParams,
  validateObjectId,
} from '@/common/utils/mongo-sanitizer';
import { valueToObjectId } from '@/common/utils/value-to-object-id';
import { NotificationTypes } from '@/notifications/enums/notification-types.enum';
import { NotificationsService } from '@/notifications/notifications.service';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { PsychologistDocument } from '@/psychologists/schemas/psychologist.schema';
import { Role } from '@/roles/enums/roles.enum';
import { UserDocument } from '@/users/schemas/user.schema';
import { UsersService } from '@/users/users.service';
import { CreateTherapyRequestDto } from './dto/create-therapy-request.dto';
import { UpdateTherapyRequestAnalyticsDto } from './dto/update-therapy-request-analytics.dto';
import { UpdateTherapyRequestDto } from './dto/update-therapy-request.dto';
import {
  ApplicationHandoffService,
  LinkedRequestSelection,
} from '@/applications/application-handoff.service';
import { canManageApplication } from '@/applications/application-editor';
import {
  TherapyRequestCategory,
  TherapyRequestAnalyticsField,
  TherapyRequestClientGender,
  therapyRequestAnalyticsFields,
} from './enums/therapy-request-analytics.enum';
import {
  TherapyRequest,
  TherapyRequestDocument,
} from './schemas/therapy-request.schema';
import {
  computeTherapyRequestAnalyticsReviewRequired,
  TherapyRequestClassification,
} from './therapy-request-classifier.core';
import { TherapyRequestClassifierService } from './therapy-request-classifier.service';
import {
  AnalyticsFieldInferenceValue,
  TherapyRequestAnalyticsInference,
} from './types/therapy-request-analytics.types';

const submodels = [
  'user',
  'psychologist',
  {
    path: 'psychologist',
    select: 'user currency sessionDurations education isInTheClub',
    populate: {
      path: 'user',
      model: 'User',
    },
  },
];

type RequestActor = CourseActor & { clientName?: string };

function isBotAdmin(actor: RequestActor) {
  return (
    !!actor.clientName &&
    actor.clientName === process.env.BOT_CLIENT_NAME &&
    actor.roles.includes(Role.Admin)
  );
}

// Read persisted values before Mongoose can coerce a name or a Boolean.
function botRequestRow(
  request: mongo.WithId<mongo.Document>,
  missingName = 'Без имени',
) {
  const owner = rawId(request.psychologist);
  const accepted = request.accepted === true;
  return {
    _id: String(request._id),
    name:
      typeof request.name === 'string' && request.name.trim()
        ? request.name
        : missingName,
    createdAt: request.createdAt,
    accepted,
    status:
      request.status === 'archived'
        ? 'archived'
        : accepted
        ? 'accepted'
        : 'pending',
    psychologist: owner ? { _id: owner } : null,
    clientEntryId: rawId(request.clientEntryId),
  };
}

// A version on the card is required by the bot validator. The list omits
// it for read-only rows, so no command can be selected.
function readOnlyBotSelection(
  row: ReturnType<typeof botRequestRow>,
  revision: number,
) {
  const psychologistId = row.psychologist?._id ?? null;
  return {
    status: row.status,
    clientEntryId: row.clientEntryId,
    therapyRequestId: row._id,
    psychologistId,
    allowedActions: [],
    expectedVersion: courseVersion(
      row.accepted ? 'pair' : 'pending',
      psychologistId,
      row._id,
      row.clientEntryId,
      revision,
    ),
  };
}

@Injectable()
export class TherapyRequestsService {
  private readonly logger = new Logger(TherapyRequestsService.name);

  constructor(
    @InjectModel(TherapyRequest.name)
    private therapyRequestModel: Model<TherapyRequestDocument>,
    private psychologistService: PsychologistsService,
    private userService: UsersService,
    private notificationService: NotificationsService,
    private classifierService: TherapyRequestClassifierService,
    private readonly handoffs: ApplicationHandoffService,
    @Optional() private readonly clock?: TherapyRequestClock,
  ) {}

  archive() {
    requirePreparedCourseSchema();
    return new CourseArchive(
      new CourseRecords(this.therapyRequestModel.db.db),
      () => this.now(),
    );
  }

  private now() {
    return this.clock?.now() ?? new Date();
  }
  private get relations() {
    return new TherapyRequestRelations(this.therapyRequestModel.db.db);
  }
  private async ordinary(id: string) {
    const row = await this.relations.read(id);
    if (!row) throw new NotFoundException();
    if ((await this.relations.require(row)).kind !== 'ordinary')
      throw new ConflictException({ code: 'use_website_handoff' });
    return row;
  }
  private async decisionView(id: string, actor: RequestActor) {
    if (!isBotActor(actor)) return {};
    const row = await this.relations.read(id);
    if (!row) throw new NotFoundException();
    const relation = await this.relations.require(row);
    const own =
      actor.roles.includes(Role.Psychologist) &&
      actor.owner === rawId(row.psychologist);
    const available =
      relation.kind === 'ordinary' ||
      (relation.kind === 'linked' &&
        applicationAvailable(relation.application));
    return {
      ...assignmentView(row),
      canMarkWaiting:
        own &&
        available &&
        !row.accepted &&
        !row.acceptancePending &&
        row.status !== 'archived' &&
        !row.waitingForClientAt,
      ...(own &&
      (row.acceptancePending ||
        (relation.kind === 'linked' &&
          relation.application.reservation?.kind === 'accept'))
        ? {
            acceptanceContinuation: continuationFor(
              row,
              relation.kind === 'linked'
                ? relation.application.reservation ?? {}
                : undefined,
            ),
          }
        : {}),
    };
  }

  async markWaiting(
    id: string,
    actor: CourseActor,
    selection: AssignmentSelection,
  ) {
    assertAssignmentAuthority(actor, selection, 'waiting');
    const row = await this.ordinary(id);
    assertAssignmentSelection(row, selection);
    if (row.waitingForClientAt) return true;
    const updated = await this.therapyRequestModel.db
      .collection('therapyrequests')
      .updateOne(
        {
          _id: row._id,
          ...selectedAssignmentFence(row),
          waitingForClientAt: null,
        },
        { $set: { waitingForClientAt: this.now() } },
      );
    if (!updated.matchedCount) {
      const current = await this.ordinary(id);
      assertAssignmentSelection(current, selection);
      if (!current.waitingForClientAt)
        conflict(TherapyReminderError.AssignmentStale, id);
    }
    return true;
  }

  async attention(
    actor: RequestActor,
    query: { search?: string; limit: number; offset: number },
  ) {
    if (
      !isBotActor(actor) ||
      !actor.roles.some((role) => role === Role.Admin || role === Role.Editor)
    )
      throw new ForbiddenException();
    const records = new CourseRecords(this.therapyRequestModel.db.db);
    const cursor = records.requests
      .find({
        assignedAt: {
          $type: 'date',
          $lte: assignedThrough(this.now(), 'attention'),
        },
        accepted: { $ne: true },
        acceptancePending: { $ne: true },
        acceptance: null,
        legacyHandoffAcceptance: null,
        status: { $ne: 'archived' },
        psychologist: { $ne: null },
      })
      .sort({ assignedAt: 1, _id: 1 })
      .batchSize(100);
    let total = 0;
    const rows = [];
    let batch = [];
    const visit = async () => {
      const relations = await this.relations.classifyMany(batch);
      const counts = await records.listLinkCounts(
        batch.map((r) => String(r._id)),
        [],
        batch.map((r) => String(r._id)),
      );
      for (const row of batch) {
        const relation = relations.get(String(row._id));
        if (
          relation.kind === 'conflict' ||
          (relation.kind === 'linked' &&
            (!canManageLinked(row, actor) ||
              !applicationAvailable(relation.application) ||
              relation.application.handoff.state !== 'awaiting'))
        )
          continue;
        if (
          counts.requestCase(
            String(row._id),
            rawId(row.clientEntryId),
            rawId(row.psychologist),
            false,
          )
        )
          continue;
        if (
          query.search &&
          !String(row.name ?? '')
            .toLocaleLowerCase()
            .includes(query.search.toLocaleLowerCase())
        )
          continue;
        if (total >= query.offset && rows.length < query.limit)
          rows.push({
            ...botRequestRow(row),
            ...assignmentView(row),
            ...readOnlyBotSelection(botRequestRow(row), row.courseRevision),
            ...(relation.kind === 'linked'
              ? {
                  management:
                    (await this.handoffs.managementPermission(row, actor)) ??
                    undefined,
                }
              : {}),
            canMarkWaiting: false,
          });
        total++;
      }
      batch = [];
    };
    try {
      for await (const row of cursor) {
        batch.push(row);
        if (batch.length === 100) await visit();
      }
      if (batch.length) await visit();
    } finally {
      await cursor.close();
    }
    return { rows, total };
  }

  async reminderCard(
    id: string,
    actor: RequestActor,
    query: { route: 'p' | 'm'; assignmentRevision: number },
  ) {
    if (!isBotActor(actor)) throw new ForbiddenException();
    const row = await this.relations.read(id);
    if (
      !row ||
      row.assignmentRevision !== query.assignmentRevision ||
      row.accepted === true ||
      row.acceptancePending ||
      row.acceptance ||
      row.legacyHandoffAcceptance ||
      row.status === 'archived' ||
      !rawId(row.psychologist)
    )
      throw new NotFoundException();
    const relation = await this.relations.require(row);
    if (
      relation.kind === 'linked' &&
      (!applicationAvailable(relation.application) ||
        relation.application.handoff.state !== 'awaiting')
    )
      throw new NotFoundException();
    if (query.route === 'm') {
      if (
        originalCreator(row) !== actor.userId ||
        !actor.roles.some((r) => r === Role.Admin || r === Role.Editor) ||
        !(row.assignedAt instanceof Date) ||
        row.assignedAt > assignedThrough(this.now(), 'attention')
      )
        throw new ForbiddenException();
      return this.detail(id, actor);
    }
    if (
      !actor.roles.includes(Role.Psychologist) ||
      actor.owner !== rawId(row.psychologist)
    )
      throw new ForbiddenException();
    return relation.kind === 'linked'
      ? this.linkedDetail(id, actor, {
          owner: actor.owner,
          revision: row.websiteHandoff.revision,
        })
      : this.detail(id, actor);
  }

  async detail(id: string, actor: RequestActor) {
    let ordinary: ReturnType<typeof botRequestRow> | undefined;
    if (
      isBotActor(actor) &&
      actor.roles.some((r) => r === Role.Admin || r === Role.Editor)
    ) {
      const validId = validateObjectId(id);
      if (!validId) throw new NotFoundException();
      const records = new CourseRecords(this.therapyRequestModel.db.db);
      const request = await records.requests.findOne({ _id: oid(validId) });
      if (!request) throw new NotFoundException();
      if (request.sourceApplicationId instanceof Types.ObjectId)
        return this.botAdminLinkedDetail(request, actor);
      // The edit form resubmits nonempty defaults. Keep the display label
      // out of editable details, including for older bot versions.
      if (isBotAdmin(actor)) ordinary = botRequestRow(request, '');
    }
    const linked = ordinary ? null : await this.handoffs.linkedRequest(id);
    if (linked) {
      if (
        (actor.clientName &&
          actor.clientName === process.env.BOT_CLIENT_NAME) ||
        !canManageApplication(actor.roles)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'handoff_selection_required',
        });
      }
      await this.handoffs.visibleLinked(linked, actor);
    }
    const doc = await this.getById(id);
    const legacy = isLegacyCourseSchema();
    if (legacy && !ordinary) return doc;
    if (!doc) throw new NotFoundException();
    const base = {
      ...doc.toObject(),
      ...(await this.decisionView(id, actor)),
      ...(ordinary && {
        accepted: ordinary.accepted,
        name: ordinary.name,
        psychologist: doc.psychologist ?? ordinary.psychologist,
      }),
    };
    if (legacy && ordinary)
      return { ...base, ...readOnlyBotSelection(ordinary, doc.courseRevision) };
    try {
      return {
        ...base,
        ...(await this.archive().detail({ requestId: id }, actor)),
      };
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const own =
        rawId(doc.psychologist?._id) === actor.owner &&
        actor.roles.includes(Role.Psychologist);
      if (
        !own &&
        !actor.roles.some((r) => r === Role.Editor || r === Role.Admin)
      )
        throw new ForbiddenException();
      return {
        ...base,
        status:
          doc.status === 'archived'
            ? 'archived'
            : base.accepted
            ? 'accepted'
            : 'pending',
        allowedActions:
          doc.acceptancePending &&
          (own ||
            (!isBotActor(actor) &&
              (actor.roles.includes(Role.Admin) ||
                actor.roles.includes(Role.Editor))))
            ? ['continueAcceptance']
            : [],
        caseCode: (error.getResponse() as { code: string }).code,
      };
    }
  }

  private async linkedPsychologist(owner: string | null) {
    if (!owner) return null;
    const profile = await this.therapyRequestModel.db
      .collection('psychologists')
      .findOne({ _id: oid(owner) }, { projection: { user: 1 } });
    const userId = rawId(profile?.user);
    const user =
      userId &&
      (await this.therapyRequestModel.db
        .collection('users')
        .findOne({ _id: oid(userId) }, { projection: { name: 1 } }));
    return {
      _id: owner,
      ...(typeof user?.name === 'string' ? { user: { name: user.name } } : {}),
    };
  }

  private async botAdminLinkedDetail(
    request: mongo.WithId<mongo.Document>,
    actor: CourseActor,
  ) {
    if (!canManageLinked(request, actor)) throw new ForbiddenException();
    const row = botRequestRow(request);
    const base = {
      ...row,
      ...assignmentView(request),
      psychologist: await this.linkedPsychologist(
        row.psychologist?._id ?? null,
      ),
      updatedAt: request.updatedAt,
      descr: request.descr,
      contacts: actor.roles.includes(Role.Admin) ? request.contacts ?? [] : [],
      clientGender: request.clientGender,
      requestCategory: request.requestCategory,
    };
    const restricted = {
      ...base,
      psychologistId: row.psychologist?._id ?? null,
      caseCode: 'REQUEST_LINK_INVALID',
      allowedActions: [],
    };
    try {
      await this.handoffs.visibleLinked(request, actor);
      await this.relations.require(request);
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException
      ) {
        if (!actor.roles.includes(Role.Admin)) throw new NotFoundException();
        return restricted;
      }
      throw error;
    }
    let management: Awaited<
      ReturnType<ApplicationHandoffService['managementPermission']>
    >;
    try {
      management = await this.handoffs.managementPermission(request, actor);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      if (!actor.roles.includes(Role.Admin)) throw new NotFoundException();
      return restricted;
    }
    if (management)
      return {
        ...base,
        // A display fallback must never become an editable default.
        name: botRequestRow(request, '').name,
        ...readOnlyBotSelection(row, request.courseRevision),
        management,
        ...(request.lastTransition?.operationId &&
        request.lastTransition.action === 'restore'
          ? { restoreReceipt: this.handoffs.restoreReceipt(request) }
          : {}),
      };
    if (!actor.roles.includes(Role.Admin)) throw new NotFoundException();
    if (request.status === 'archived' && !row.accepted) {
      const permission = await this.handoffs.restorePermission(request, actor);
      if (permission)
        return {
          ...base,
          ...(await this.archive().detail({ requestId: row._id }, actor)),
          allowedActions: ['restore'],
          linkedRestore: permission,
        };
    }
    if (
      request.lastTransition?.operationId &&
      request.lastTransition.action === 'restore'
    ) {
      return {
        ...base,
        ...readOnlyBotSelection(row, request.courseRevision),
        restoreReceipt: this.handoffs.restoreReceipt(request),
      };
    }
    if (row.accepted && request.websiteHandoff?.state !== 'accepted')
      return restricted;
    if (!isLegacyCourseSchema() && row.accepted) {
      try {
        const course = await this.archive().detail(
          { requestId: row._id },
          actor,
        );
        return { ...base, ...course };
      } catch (error) {
        if (error instanceof ConflictException) return restricted;
        throw error;
      }
    }
    return { ...base, ...readOnlyBotSelection(row, request.courseRevision) };
  }

  async linkedDetail(
    id: string,
    actor: CourseActor,
    selection: LinkedRequestSelection,
  ) {
    const request = await this.handoffs.linkedRequest(id);
    if (!request) throw new NotFoundException();
    const application = await this.handoffs.visibleLinked(
      request,
      actor,
      selection,
    );
    if (!(await this.handoffs.eligiblePsychologist(selection.owner)))
      throw new ForbiddenException();
    const requestId = String(request._id);
    const accepted =
      !!request.accepted && application.handoff.state === 'accepted';
    const pending =
      !accepted &&
      (request.acceptancePending || application.reservation?.kind === 'accept');
    const mayContinue =
      !isBotActor(actor) ||
      (actor.roles.includes(Role.Psychologist) &&
        actor.owner === rawId(request.psychologist));
    const status =
      request.status === 'archived'
        ? 'archived'
        : accepted
        ? 'accepted'
        : 'pending';
    const entryId = rawId(request.clientEntryId);
    const course =
      accepted && !isLegacyCourseSchema()
        ? await this.archive().detail({ requestId }, actor)
        : pending
        ? {
            status,
            caseCode: 'ACCEPTANCE_PENDING',
            allowedActions: mayContinue ? ['continueAcceptance'] : [],
            acceptancePending: true,
          }
        : {
            status,
            allowedActions: [],
            psychologistId: selection.owner,
            therapyRequestId: requestId,
            clientEntryId: entryId,
            expectedVersion: courseVersion(
              accepted ? 'pair' : 'pending',
              selection.owner,
              requestId,
              entryId,
              request.courseRevision,
            ),
          };
    return {
      ...course,
      _id: String(request._id),
      name: request.name,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
      descr: Object.prototype.hasOwnProperty.call(request, 'descr')
        ? request.descr
        : request.handoffSnapshot.description,
      contacts: [],
      directContact: request.handoffSnapshot.contact,
      ...(request.handoffSnapshot.secondaryContact && {
        secondaryContact: request.handoffSnapshot.secondaryContact,
      }),
      specialization: request.handoffSnapshot.specialization,
      consultationFormat: request.handoffSnapshot.consultationFormat,
      accepted,
      handoffSelection: selection,
      psychologist: await this.linkedPsychologist(selection.owner),
      ...assignmentView(request),
      canMarkWaiting:
        !pending &&
        !accepted &&
        status !== 'archived' &&
        applicationAvailable(application) &&
        !request.waitingForClientAt,
      ...(pending && mayContinue
        ? {
            acceptanceContinuation: continuationFor(
              request,
              application.reservation ?? {},
            ),
          }
        : {}),
    };
  }

  async manageLinked(
    id: string,
    actor: CourseActor,
    command: LinkedManagementCommand,
  ) {
    if (!isBotActor(actor)) throw new ForbiddenException();
    const request = await this.relations.read(id);
    if (!request) throw new NotFoundException();
    if ((await this.relations.require(request)).kind !== 'linked')
      throw new ConflictException({ code: 'use_website_handoff' });
    return this.handoffs.manageLinked(request, actor, command);
  }

  async linkedMutation(
    id: string,
    actor: CourseActor,
    command: LinkedRequestSelection &
      AcceptTherapyRequestDto & {
        action: 'accept' | 'decline' | 'redirect' | 'waiting';
        target?: string;
        choice?: AcceptTherapyRequestDto;
      },
  ) {
    const request = await this.handoffs.linkedRequest(id);
    if (!request) throw new NotFoundException();
    return this.handoffs.mutateLinked(
      request,
      actor,
      command.action,
      command,
      command.target,
      command.choice,
      command,
    );
  }

  async restore(
    id: string,
    actor: RequestActor,
    command: {
      expectedVersion: string;
      operationId?: string;
      targetOwner?: string | null;
    },
  ) {
    const request = await this.relations.read(id);
    if (!request) throw new NotFoundException();
    // An interrupted restore can leave the request one write ahead of the
    // website. Only the original operation may resume that reservation.
    if (
      request.sourceApplicationId instanceof Types.ObjectId &&
      request.accepted !== true &&
      command.operationId &&
      request.lastTransition?.action === 'restore' &&
      request.lastTransition.operationId === command.operationId
    )
      return this.handoffs.restoreSystemArchive(id, actor, command);
    const relation = await this.relations.require(request);
    if (relation.kind === 'linked') {
      if (isLinkedArchivedRequest(request))
        return this.handoffs.restoreSystemArchive(id, actor, command);
      if (
        request.accepted !== true ||
        request.websiteHandoff?.state !== 'accepted'
      )
        throw new ConflictException({ code: 'use_website_handoff' });
    }
    return this.archive().transition(
      { requestId: id },
      actor,
      'restore',
      command,
    );
  }

  async assertCourseHandoffTransition(id: string) {
    const request = await this.handoffs.linkedRequest(id);
    if (
      request &&
      (!request.accepted || request.websiteHandoff?.state !== 'accepted')
    ) {
      throw new ConflictException({ code: 'use_website_handoff' });
    }
  }

  // Only an accepted website pair can receive a version. Read the minimal
  // link metadata in bulk for that decision. Never filter the queue by it:
  // visibleLinked checks the selected card again and owns the warning.
  private async currentBotPairs(
    records: CourseRecords,
    requests: mongo.WithId<mongo.Document>[],
  ) {
    const pairs = requests.filter(
      (r) =>
        r.sourceApplicationId instanceof Types.ObjectId &&
        r.accepted === true &&
        r.websiteHandoff?.state === 'accepted' &&
        !r.acceptancePending,
    );
    const current = new Set<string>();
    if (!pairs.length) return current;
    const applications = await records.db
      .collection('applications')
      .find(
        {
          _id: { $in: pairs.map((r) => r.sourceApplicationId) },
          intakePending: { $exists: false },
        },
        {
          projection: {
            'handoff.requestId': 1,
            'handoff.revision': 1,
            blocked: {
              $cond: [
                '$reservation',
                { $ne: ['$reservation.kind', 'accept'] },
                false,
              ],
            },
          },
        },
      )
      .toArray();
    const bySource = new Map(applications.map((app) => [String(app._id), app]));
    for (const pair of pairs) {
      const app = bySource.get(String(pair.sourceApplicationId));
      if (
        app?.handoff?.requestId === String(pair._id) &&
        app.handoff.revision === pair.websiteHandoff.revision &&
        !app.blocked
      ) {
        current.add(String(pair._id));
      }
    }
    return current;
  }

  // Read the forward link from the profile. A broken request.clientEntryId
  // must not change which client is checked or the diagnosis on the card.
  private async botCourseCases(
    records: CourseRecords,
    requests: mongo.WithId<mongo.Document>[],
  ) {
    const ownerIds = new Set<string>(),
      acceptedIds = new Set<string>();
    for (const request of requests) {
      if (request.accepted === true) acceptedIds.add(String(request._id));
      else if (request.sourceApplicationId instanceof Types.ObjectId) continue;
      const owner = rawId(request.psychologist);
      if (owner) ownerIds.add(owner);
    }
    const owners = new Map<string, string>();
    const entries = new Map<string, { id: string; user: string }>();
    if (ownerIds.size) {
      const profiles = await records.profiles
        .find(
          { _id: { $in: [...ownerIds].map(oid) } },
          {
            projection: {
              user: 1,
              ...(acceptedIds.size && {
                'clients.therapyRequest': 1,
                'clients.clientEntryId': 1,
                'clients.user': 1,
              }),
            },
          },
        )
        .toArray();
      for (const profile of profiles) {
        owners.set(String(profile._id), rawId(profile.user));
        if (!Array.isArray(profile.clients)) continue;
        for (const entry of profile.clients) {
          const id = rawId(entry?.therapyRequest);
          if (acceptedIds.has(id))
            entries.set(id, {
              id: rawId(entry.clientEntryId),
              user: rawId(entry.user),
            });
        }
      }
    }
    const clients = [...entries.values()];
    const users = new Set(
      [...owners.values(), ...clients.map((entry) => entry.user)].filter(
        Boolean,
      ),
    );
    const [counts, existingUsers] = await Promise.all([
      records.listLinkCounts(
        requests.map((r) => rawId(r._id)),
        clients.map((entry) => entry.id),
        requests
          .filter((r) => r.accepted !== true && !r.acceptancePending)
          .map((r) => rawId(r._id))
          .filter(Boolean),
      ),
      users.size
        ? records.users.distinct('_id', { _id: { $in: [...users].map(oid) } })
        : [],
    ]);
    const existing = new Set(existingUsers.map(String));
    return (
      request: mongo.WithId<mongo.Document>,
      row: ReturnType<typeof botRequestRow>,
    ) => {
      if (request.accepted != null && typeof request.accepted !== 'boolean')
        return 'REQUEST_STATE_INVALID';
      const owner = row.psychologist?._id ?? null;
      const link = counts.requestCase(
        row._id,
        row.clientEntryId,
        owner,
        row.accepted,
      );
      const hasOwner = existing.has(owners.get(owner));
      if (!row.accepted) {
        if (request.clientEntryId != null) return 'PENDING_HAS_LINK';
        return (
          link ??
          (request.psychologist != null && !hasOwner ? 'OWNER_MISSING' : null)
        );
      }
      // Match checkPair/checkEntry order even when multiple links are bad.
      if (link && link !== 'REVERSE_MISMATCH' && link !== 'ENTRY_ID_NOT_UNIQUE')
        return link;
      if (!hasOwner) return 'OWNER_USER_MISSING';
      const entry = entries.get(row._id);
      return (
        counts.entryCase(entry?.id, false) ??
        (existing.has(entry?.user) ? link : 'CLIENT_USER_MISSING')
      );
    };
  }

  private async botAdminList(
    archived: boolean,
    filters: TherapyRequestFilters,
    actor: RequestActor,
  ) {
    const { accepted } = safeFindParams(filters);
    // Query equality also matches arrays containing true. Expression equality
    // compares the stored value itself, including missing and non-boolean data.
    const records = new CourseRecords(this.therapyRequestModel.db.db);
    const requests = await records.requests
      .find(
        {
          status: archived ? 'archived' : { $ne: 'archived' },
          ...(typeof accepted === 'boolean' && {
            $expr: { [accepted ? '$eq' : '$ne']: ['$accepted', true] },
          }),
        },
        {
          projection: {
            name: 1,
            createdAt: 1,
            accepted: 1,
            status: 1,
            psychologist: 1,
            clientEntryId: 1,
            courseRevision: 1,
            assignmentRevision: 1,
            assignedAt: 1,
            waitingForClientAt: 1,
            acceptancePending: 1,
            acceptance: 1,
            legacyHandoffAcceptance: 1,
            createdBy: 1,
            sourceApplicationId: 1,
            history: 1,
            handoffHistory: 1,
            'websiteHandoff.state': 1,
            'websiteHandoff.revision': 1,
          },
        },
      )
      .toArray();
    if (isLegacyCourseSchema())
      return requests.map((request) => ({
        ...botRequestRow(request),
        ...assignmentView(request),
        allowedActions: [],
      }));
    const [currentPairs, courseCase, relations] = await Promise.all([
      this.currentBotPairs(records, requests),
      this.botCourseCases(records, requests),
      this.relations.classifyMany(requests),
    ]);
    return Promise.all(
      requests.map(async (request) => {
        const row = { ...botRequestRow(request), ...assignmentView(request) };
        // The list stays readable. Only the guarded detail explains a broken link.
        if (relations.get(String(request._id))?.kind === 'conflict')
          return { ...row, allowedActions: [] };
        const linked = request.sourceApplicationId instanceof Types.ObjectId;
        const owner = row.psychologist?._id ?? null;
        if (linked) {
          try {
            const management = await this.handoffs.managementPermission(
              request,
              actor,
            );
            if (management)
              return {
                ...row,
                ...readOnlyBotSelection(row, request.courseRevision),
                management,
              };
          } catch (error) {
            if (!(error instanceof ConflictException)) throw error;
            return { ...row, allowedActions: [] };
          }
        }
        if (linked && !currentPairs.has(row._id)) {
          if (archived) {
            try {
              const permission = await this.handoffs.restorePermission(
                request,
                actor,
              );
              if (permission)
                return {
                  ...row,
                  allowedActions: ['restore'],
                  expectedVersion: permission.expectedVersion,
                  linkedRestore: permission,
                };
            } catch (error) {
              if (
                !(
                  error instanceof ConflictException ||
                  error instanceof NotFoundException
                )
              )
                throw error;
            }
          }
          return { ...row, allowedActions: [] };
        }
        if (request.acceptancePending)
          return {
            ...row,
            acceptancePending: true,
            allowedActions:
              actor.roles.includes(Role.Psychologist) && actor.owner === owner
                ? ['continueAcceptance']
                : [],
          };
        const broken = courseCase(request, row);
        if (broken)
          return {
            ...row,
            ...(!linked && { caseCode: broken }),
            allowedActions: [],
          };
        return {
          ...row,
          allowedActions: [archived ? 'restore' : 'archive'],
          expectedVersion: courseVersion(
            row.accepted ? 'pair' : 'pending',
            owner,
            row._id,
            row.clientEntryId,
            request.courseRevision,
          ),
        };
      }),
    );
  }

  async list(
    actor: RequestActor,
    archived: boolean,
    filters: TherapyRequestFilters,
    owner?: string,
  ) {
    if (owner && !rawId(owner)) return [];
    const legacy = isLegacyCourseSchema();
    if (legacy && archived) return [];
    if (!owner && isBotAdmin(actor))
      return this.botAdminList(archived, filters, actor);
    const params = legacy
      ? filters
      : { ...filters, status: archived ? 'archived' : 'open' };
    const unfiltered = owner
      ? await this.getAllForPsychologist(owner, params)
      : await this.getAll(params);
    const websiteLinks = await this.handoffs.linkedRequests(
      unfiltered.map((doc) => String(doc._id)),
    );
    const rawRelations = isBotActor(actor)
      ? await this.relations.classifyMany(
          await new CourseRecords(this.therapyRequestModel.db.db).requests
            .find({
              _id: { $in: unfiltered.map((doc) => oid(String(doc._id))) },
            })
            .toArray(),
        )
      : undefined;
    const linked = new Map<string, LinkedRequestSelection>();
    const managed = new Map<string, Record<string, unknown>>();
    const docs = (
      await Promise.all(
        unfiltered.map(async (doc) => {
          const id = String(doc._id);
          if (rawRelations?.get(id)?.kind === 'conflict') return null;
          const request = websiteLinks.get(id);
          if (!request) return doc;
          const personal = !!owner && actor.owner === owner;
          const selection = personal
            ? { owner, revision: request.websiteHandoff?.revision }
            : undefined;
          if (
            actor.clientName &&
            actor.clientName === process.env.BOT_CLIENT_NAME &&
            !personal
          ) {
            if (owner) return null;
            try {
              const management = await this.handoffs.managementPermission(
                request,
                actor,
              );
              if (!management) return null;
              const row = botRequestRow(request);
              managed.set(id, {
                ...row,
                ...assignmentView(request),
                ...readOnlyBotSelection(row, request.courseRevision),
                management,
              });
              return doc;
            } catch (error) {
              if (
                error instanceof ConflictException ||
                error instanceof NotFoundException
              )
                return null;
              throw error;
            }
          }
          try {
            await this.handoffs.visibleLinked(request, actor, selection);
          } catch (error) {
            if (
              error instanceof ConflictException ||
              error instanceof NotFoundException
            )
              return null;
            throw error;
          }
          if (personal) linked.set(id, selection);
          return doc;
        }),
      )
    ).filter((doc): doc is TherapyRequestDocument => !!doc);
    const menuRow = (
      doc: TherapyRequestDocument,
      selection: LinkedRequestSelection,
    ) => ({
      _id: String(doc._id),
      name: doc.name,
      accepted: doc.accepted,
      createdAt: doc.createdAt,
      status:
        doc.status === 'archived'
          ? 'archived'
          : doc.accepted
          ? 'accepted'
          : 'pending',
      handoffSelection: selection,
      clientEntryId: doc.clientEntryId,
      ...(doc.acceptancePending ? { acceptancePending: true } : {}),
      ...(!doc.acceptancePending
        ? {
            expectedVersion: courseVersion(
              doc.accepted ? 'pair' : 'pending',
              selection.owner,
              String(doc._id),
              rawId(doc.clientEntryId),
              doc.courseRevision,
            ),
          }
        : {}),
    });
    if (legacy)
      return docs.map((doc) =>
        linked.has(String(doc._id))
          ? menuRow(doc, linked.get(String(doc._id)))
          : doc,
      );
    const counts = await new CourseRecords(
      this.therapyRequestModel.db.db,
    ).listLinkCounts(
      docs.map((d) => rawId(d._id)),
      docs.map((d) => rawId(d.clientEntryId)),
      docs
        .filter((d) => !d.accepted && !d.acceptancePending)
        .map((d) => rawId(d._id)),
    );
    const decisions = isBotActor(actor)
      ? new Map(
          await Promise.all(
            docs.map(
              async (doc) =>
                [
                  String(doc._id),
                  await this.decisionView(String(doc._id), actor),
                ] as const,
            ),
          ),
        )
      : new Map();
    return docs.map((doc) => {
      if (managed.has(String(doc._id))) return managed.get(String(doc._id));
      const selection = linked.get(String(doc._id));
      if (selection)
        return {
          ...menuRow(doc, selection),
          ...decisions.get(String(doc._id)),
        };
      const row = doc.toObject(),
        psychologist = rawId(doc.psychologist?._id);
      const broken = doc.acceptancePending
        ? null
        : doc.populated('psychologist') && !psychologist
        ? 'OWNER_MISSING'
        : counts.requestCase(
            rawId(doc._id),
            rawId(doc.clientEntryId),
            psychologist,
            doc.accepted,
          );
      const allowed =
        !broken && mayManage(actor, psychologist, doc.accepted, false);
      return {
        ...row,
        ...decisions.get(String(doc._id)),
        ...(broken ? { caseCode: broken } : {}),
        status: archived ? 'archived' : doc.accepted ? 'accepted' : 'pending',
        allowedActions: doc.acceptancePending
          ? !isBotActor(actor) ||
            (actor.roles.includes(Role.Psychologist) &&
              actor.owner === psychologist)
            ? ['continueAcceptance']
            : []
          : allowed
          ? [archived ? 'restore' : 'archive']
          : [],
        expectedVersion:
          doc.acceptancePending || broken
            ? undefined
            : courseVersion(
                doc.accepted ? 'pair' : 'pending',
                psychologist,
                rawId(doc._id),
                rawId(doc.clientEntryId),
                doc.courseRevision,
              ),
      };
    });
  }

  private classifySafely(
    input: Parameters<TherapyRequestClassifierService['classify']>[0],
    current?: TherapyRequestDocument,
  ): Partial<TherapyRequestClassification> {
    try {
      return this.classifierService.classify(input);
    } catch {
      return {
        clientGender:
          current?.clientGender || TherapyRequestClientGender.Unknown,
        requestCategory:
          current?.requestCategory || TherapyRequestCategory.Unknown,
        analyticsInference: current?.analyticsInference || {},
        analyticsReviewRequired: true,
      };
    }
  }

  private createPayloadInference(
    value: TherapyRequestCategory | TherapyRequestClientGender,
    now: Date,
  ): AnalyticsFieldInferenceValue {
    return {
      value,
      confidence: 1,
      sources: ['create_payload'],
      reasons: ['Self-reported during therapy request creation'],
      detectedAt: now,
      manual: false,
      selfReported: true,
    };
  }

  private mergeCreateAnalyticsOverrides(
    classification: Partial<TherapyRequestClassification>,
    createData: CreateTherapyRequestDto,
  ): Partial<TherapyRequestClassification> {
    if (!createData.clientGender && !createData.requestCategory) {
      return classification;
    }

    const now = new Date();
    const analyticsInference: TherapyRequestAnalyticsInference = {
      ...(classification.analyticsInference || {}),
    };
    const analyticsPatch: Partial<TherapyRequestClassification> = {
      ...classification,
      analyticsInference,
    };

    if (createData.clientGender) {
      analyticsPatch.clientGender = createData.clientGender;
      analyticsInference.clientGender = this.createPayloadInference(
        createData.clientGender,
        now,
      );
    }

    if (createData.requestCategory) {
      analyticsPatch.requestCategory = createData.requestCategory;
      analyticsInference.requestCategory = this.createPayloadInference(
        createData.requestCategory,
        now,
      );
    }

    analyticsPatch.analyticsReviewRequired =
      computeTherapyRequestAnalyticsReviewRequired(
        {
          clientGender: analyticsPatch.clientGender,
          requestCategory: analyticsPatch.requestCategory,
        },
        analyticsInference,
      );

    return analyticsPatch;
  }

  async getAll(
    params?: TherapyRequestFilters,
  ): Promise<Array<TherapyRequestDocument>> {
    const safeParams = safeFindParams(params);
    return this.therapyRequestModel
      .find({
        ...safeParams,
        ...(!isLegacyCourseSchema()
          ? {
              status:
                params?.status === 'archived'
                  ? 'archived'
                  : { $ne: 'archived' },
            }
          : {}),
      })
      .populate(submodels)
      .exec();
  }

  async getAllForPsychologist(
    psychologistId: string,
    params?: TherapyRequestFilters,
  ): Promise<Array<TherapyRequestDocument>> {
    try {
      const validId = validateObjectId(psychologistId);
      if (!validId) {
        return [];
      }
      return await this.getAll({ ...params, psychologist: validId });
    } catch {
      return [];
    }
  }

  async getAssignedPsychologistId(id: string): Promise<string | null> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }
    const therapyRequest = await this.therapyRequestModel
      .findById(validId)
      .select('psychologist')
      .lean()
      .exec();
    return therapyRequest?.psychologist
      ? therapyRequest.psychologist.toString()
      : null;
  }

  async getById(id: string): Promise<TherapyRequestDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }
    return this.therapyRequestModel
      .findById(validId)
      .populate(submodels)
      .exec();
  }

  async create(
    createData: CreateTherapyRequestDto,
    createdBy?: string,
  ): Promise<TherapyRequestDocument> {
    let psychologist: PsychologistDocument | undefined = undefined;
    if (createData.psychologist) {
      psychologist = await this.psychologistService.getById(
        createData.psychologist,
        false,
      );
    }

    let user: UserDocument | undefined = undefined;
    if (createData.user) {
      user = await this.userService.getById(createData.user);
    }

    const therapyRequest = await (
      await this.therapyRequestModel.create({
        ...createData,
        ...(createdBy ? { createdBy } : {}),
        ...(createData.psychologist
          ? beginAssignment({}, this.now()).$set
          : { assignmentRevision: 0 }),
        ...this.mergeCreateAnalyticsOverrides(
          this.classifySafely({
            ...createData,
            user,
          }),
          createData,
        ),
        psychologist: psychologist
          ? psychologist._id
          : createData.psychologist
          ? valueToObjectId(createData.psychologist)
          : undefined,
        user: user
          ? user._id
          : createData.user
          ? valueToObjectId(createData.user)
          : undefined,
      })
    ).populate(submodels);

    const hasPsychologist =
      therapyRequest.psychologist && therapyRequest.psychologist.user;

    // Not awaited on purpose: the request is already saved. Failures are
    // logged instead of becoming unhandled rejections.
    this.notificationService
      .create({
        type: NotificationTypes.NEW_THERAPY_REQUEST,
        roles: hasPsychologist ? [Role.Psychologist] : [Role.Admin],
        recipients: hasPsychologist
          ? [therapyRequest.psychologist.user._id.toString()]
          : undefined,
      })
      .catch((error) =>
        this.logger.error(
          `New therapy request notification failed: ${error?.message}`,
        ),
      );

    return therapyRequest;
  }

  // ownPsychologistId: the write only applies while the request is still
  // assigned to that psychologist (transfer by the owner).
  async update(
    id: string,
    updateData: UpdateTherapyRequestDto,
    ownPsychologistId?: string,
  ): Promise<TherapyRequestDocument | null> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }
    if (await this.handoffs.linkedRequest(validId)) {
      throw new ConflictException({ code: 'use_website_handoff' });
    }

    const raw = await this.ordinary(validId);
    if (ownPsychologistId && rawId(raw.psychologist) !== ownPsychologistId)
      conflict(TherapyReminderError.AssignmentStale, validId);
    const {
      expectedAssignmentRevision,
      expectedCourseVersion,
      expectedOwner,
      context,
      ...patch
    } = updateData;
    const selection = Object.prototype.hasOwnProperty.call(
      updateData,
      'expectedAssignmentRevision',
    )
      ? ({
          expectedAssignmentRevision,
          expectedCourseVersion,
          expectedOwner,
          context,
        } as AssignmentSelection)
      : undefined;
    if (selection) assertAssignmentSelection(raw, selection);
    updateData = patch;
    const changedOwner =
      !!updateData.psychologist &&
      updateData.psychologist !== rawId(raw.psychologist);
    const assignment = changedOwner
      ? beginAssignment(raw, this.now())
      : { $set: {}, $unset: {} };
    const existingRequest = await this.getById(validId);
    const shouldReclassify =
      !!existingRequest &&
      ['name', 'descr', 'user', 'contacts'].some((field) =>
        Object.prototype.hasOwnProperty.call(updateData, field),
      );

    const user =
      updateData.user &&
      updateData.user !== existingRequest?.user?._id?.toString()
        ? await this.userService.getById(updateData.user)
        : existingRequest?.user;

    const analyticsPatch = shouldReclassify
      ? this.classifySafely(
          {
            name: updateData.name ?? existingRequest.name,
            descr: updateData.descr ?? existingRequest.descr,
            user,
            contacts: updateData.contacts ?? existingRequest.contacts,
            current: existingRequest,
          },
          existingRequest,
        )
      : {};

    const legacy = isLegacyCourseSchema();
    if (legacy && updateData.psychologist)
      await this.checkLegacyRequestLinks(validId, ownPsychologistId);
    const updated = await this.therapyRequestModel.db.db
      .collection('therapyrequests')
      .updateOne(
        {
          _id: oid(validId),
          // Match the observed owner and completed acceptance even on ordinary
          // edits. A full form may include the previous owner after a transfer.
          ...selectedAssignmentFence(raw),
          status: { $ne: 'archived' },
          ...(raw.accepted !== true && {
            acceptance: null,
            legacyHandoffAcceptance: null,
          }),
          ...(changedOwner || ownPsychologistId
            ? { clientEntryId: null, accepted: { $ne: true } }
            : {}),
        },
        {
          $set: {
            ...updateData,
            ...analyticsPatch,
            ...assignment.$set,
            ...(updateData.user && { user: oid(updateData.user) }),
            ...(updateData.psychologist && {
              psychologist: oid(updateData.psychologist),
            }),
            updatedAt: this.now(),
          },
          $unset: {
            ...assignment.$unset,
            ...(!legacy && changedOwner ? { lastTransition: 1 } : {}),
          },
          ...(!legacy
            ? {
                $inc: { courseRevision: 1 },
              }
            : {}),
        },
      );

    if (!updated.matchedCount) {
      if (selection) conflict(TherapyReminderError.AssignmentStale, validId);
      await this.checkMutationConflict(validId, ownPsychologistId);
      conflict('VERSION_STALE', validId);
    }

    if (changedOwner) {
      const psychologist = await this.psychologistService.getById(
        updateData.psychologist,
      );

      if (psychologist) {
        await this.notificationService.create({
          type: NotificationTypes.TRANSFER_THERAPY_REQUEST,
          roles: [Role.Psychologist],
          recipients: [psychologist.user._id.toString()],
        });
      }
    }

    return this.getById(validId);
  }

  async updateAnalytics(
    id: string,
    updateData: UpdateTherapyRequestAnalyticsDto,
    reviewedBy?: string,
  ): Promise<TherapyRequestDocument> {
    const therapyRequest = await this.getById(id);
    if (!therapyRequest) {
      return null;
    }

    const now = new Date();
    const analyticsInference = {
      ...(therapyRequest.analyticsInference || {}),
    };

    for (const field of therapyRequestAnalyticsFields) {
      if (!Object.prototype.hasOwnProperty.call(updateData, field)) {
        continue;
      }

      const value = updateData[field as TherapyRequestAnalyticsField] as
        | string
        | boolean
        | undefined;

      if (typeof value !== 'string') {
        continue;
      }

      analyticsInference[field] = {
        value,
        confidence: 1,
        sources: ['admin'],
        reasons: ['Manually reviewed in admin analytics'],
        detectedAt: analyticsInference[field]?.detectedAt || now,
        reviewedAt: now,
        reviewedBy,
        manual: true,
      };
    }

    const mergedValues = {
      clientGender: updateData.clientGender ?? therapyRequest.clientGender,
      requestCategory:
        updateData.requestCategory ?? therapyRequest.requestCategory,
    };
    const analyticsReviewRequired =
      typeof updateData.analyticsReviewRequired === 'boolean'
        ? updateData.analyticsReviewRequired
        : computeTherapyRequestAnalyticsReviewRequired(
            mergedValues,
            analyticsInference,
          );

    const patch = {
      ...updateData,
      analyticsInference,
      analyticsReviewRequired,
    };

    const updated = await this.therapyRequestModel.findOneAndUpdate(
      {
        _id: id,
        acceptancePending: { $ne: true },
        status: { $ne: 'archived' },
      },
      patch,
      {
        new: true,
      },
    );

    if (!updated) {
      const current = await this.getById(id);
      if (current?.acceptancePending) conflict('ACCEPTANCE_PENDING', id);
      if (current?.status === 'archived') conflict('COURSE_ARCHIVED', id);
    }
    return this.getById(id);
  }

  async acceptRequest(
    therapyRequestId: string,
    psychologistId?: string,
    choice?: AcceptTherapyRequestDto,
  ): Promise<boolean> {
    if (await this.handoffs.linkedRequest(therapyRequestId)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'handoff_selection_required',
      });
    }
    await this.ordinary(therapyRequestId);
    if (isLegacyCourseSchema()) {
      if (choice?.mode || choice?.continuation) requirePreparedCourseSchema();
      return this.acceptLegacyRequest(
        therapyRequestId,
        psychologistId,
        choice as AssignmentSelection,
      );
    }
    return new RequestAcceptance(
      new CourseRecords(this.therapyRequestModel.db.db),
      () => this.now(),
    ).accept(therapyRequestId, psychologistId, choice);
  }

  private async acceptLegacyRequest(
    id: string,
    psychologistId?: string,
    selection?: AssignmentSelection,
  ) {
    const validId = validateObjectId(id);
    if (!validId) return false;
    const raw = await this.ordinary(validId);
    if (
      selection &&
      Object.prototype.hasOwnProperty.call(
        selection,
        'expectedAssignmentRevision',
      )
    )
      assertAssignmentSelection(raw, selection);
    const claimed = await this.therapyRequestModel
      .findOneAndUpdate(
        {
          _id: validId,
          ...selectedAssignmentFence(raw),
          sourceApplicationId: null,
          accepted: { $ne: true },
          psychologist: psychologistId
            ? valueToObjectId(psychologistId)
            : { $ne: null },
        },
        { $set: { accepted: true } },
      )
      .exec();
    if (!claimed) return false;
    let saved = false;
    try {
      const request = await this.getById(validId);
      if (!request?.psychologist) return false;
      const owner = String(request.psychologist._id);
      const telegramUsername = (contacts: typeof request.contacts = []) =>
        contacts.find((contact) => contact.network === SocialNetworks.Telegram)
          ?.username;
      if (
        request.user &&
        telegramUsername(request.user.contacts) ===
          telegramUsername(request.contacts)
      ) {
        saved = await this.psychologistService.addClientFromUser(
          owner,
          String(request.user._id),
          request,
        );
      } else {
        saved = await this.psychologistService.addNewClient(
          owner,
          {
            name: request.name,
            contacts: request.contacts,
          },
          request,
        );
      }
      if (saved)
        await this.therapyRequestModel.db
          .collection('therapyrequests')
          .updateOne(
            { _id: raw._id, ...assignmentFence(raw), accepted: true },
            endAssignment(raw),
          );
      return saved;
    } finally {
      if (!saved)
        await this.therapyRequestModel
          .updateOne({ _id: validId }, { $set: { accepted: false } })
          .exec();
    }
  }

  // ownPsychologistId: a psychologist may only reject a request that is still
  // assigned to them, so a concurrent transfer wins.
  async rejectRequest(
    therapyRequestId: string,
    actor: CourseActor,
    ownPsychologistId?: string,
    selection?: AssignmentSelection,
  ): Promise<boolean> {
    const validId = validateObjectId(therapyRequestId);
    if (!validId) {
      return false;
    }
    if (await this.handoffs.linkedRequest(validId)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'handoff_selection_required',
      });
    }

    const raw = await this.ordinary(validId);
    if (ownPsychologistId && rawId(raw.psychologist) !== ownPsychologistId)
      conflict(TherapyReminderError.AssignmentStale, validId);
    if (selection) assertAssignmentSelection(raw, selection);
    const ending = endAssignment(raw);
    // Staff can also be the assigned psychologist. ownPsychologistId is
    // only the write restriction, not the identity of the person returning.
    const returned = returnObligation(raw, this.now(), actor);
    const legacy = isLegacyCourseSchema();
    const rejected = await this.therapyRequestModel.db.db
      .collection<{
        returnNotifications?: ReturnType<typeof returnObligation>[];
      }>('therapyrequests')
      .updateOne(
        {
          _id: oid(validId),
          ...selectedAssignmentFence(raw),
          sourceApplicationId: null,
          accepted: { $ne: true },
          ...(!legacy
            ? {
                acceptancePending: { $ne: true },
                status: { $ne: 'archived' },
              }
            : {}),
          ...(ownPsychologistId ? { psychologist: raw.psychologist } : {}),
        },
        {
          $set: { ...ending.$set, updatedAt: this.now() },
          $unset: {
            psychologist: 1,
            ...(!legacy && { lastTransition: 1 as const }),
            ...ending.$unset,
          },
          ...(!legacy && { $inc: { courseRevision: 1 } }),
          ...(returned && { $push: { returnNotifications: returned } }),
        },
      );

    if (!rejected.matchedCount && selection)
      conflict(TherapyReminderError.AssignmentStale, validId);
    if (!rejected.matchedCount && !legacy)
      await this.checkMutationConflict(validId, ownPsychologistId);
    if (!rejected.matchedCount) conflict('VERSION_STALE', validId);
    return true;
  }

  private async checkMutationConflict(id: string, owner?: string) {
    const blocked = await this.therapyRequestModel.exists({
      _id: id,
      ...(owner ? { psychologist: owner } : {}),
      $or: [
        { status: 'archived' },
        { accepted: true },
        { acceptancePending: true },
        { clientEntryId: { $ne: null } },
      ],
    });
    if (blocked) conflict('COURSE_PROTECTED', id);
  }

  private async checkLegacyRequestLinks(id: string, owner?: string) {
    const records = new CourseRecords(this.therapyRequestModel.db.db);
    const request = { $in: refs(id.toLowerCase()) };
    const options = { projection: { _id: 1 }, collation: idCollation };
    const [card, session] = await Promise.all([
      records.profiles.findOne({ 'clients.therapyRequest': request }, options),
      records.sessions.findOne({ therapyRequest: request }, options),
    ]);
    if (
      (card || session) &&
      (!owner ||
        (await this.therapyRequestModel.exists({
          _id: id,
          psychologist: owner,
        })))
    )
      conflict('COURSE_PROTECTED', id);
  }

  async remove(id: string, actor?: CourseActor): Promise<boolean> {
    if (actor && isBotActor(actor) && !actor.roles.includes(Role.Admin))
      throw new ForbiddenException();
    const validId = validateObjectId(id);
    if (!validId) return false;
    const linked = await this.handoffs.linkedRequest(validId);
    if (linked) {
      if (!actor || !canManageApplication(actor.roles))
        throw new ForbiddenException();
      return this.handoffs.mutateLinked(linked, actor, 'delete');
    }
    const row = await this.ordinary(validId);
    if (isLegacyCourseSchema()) await this.checkLegacyRequestLinks(validId);
    else
      await new CourseRecords(this.therapyRequestModel.db.db).checkPending(row);
    const removed = await this.therapyRequestModel.db.db
      .collection('therapyrequests')
      .deleteOne({
        _id: oid(validId),
        ...selectedAssignmentFence(row),
        acceptance: null,
        legacyHandoffAcceptance: null,
        status: { $ne: 'archived' },
        clientEntryId: null,
        accepted: { $ne: true },
      });
    if (!removed.deletedCount) {
      await this.checkMutationConflict(validId);
      conflict('VERSION_STALE', validId);
    }
    return true;
  }
}
