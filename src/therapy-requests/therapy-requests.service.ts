import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  CourseRecords,
  conflict,
  idCollation,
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
  ) {}

  archive() {
    requirePreparedCourseSchema();
    return new CourseArchive(new CourseRecords(this.therapyRequestModel.db.db));
  }

  async detail(id: string, actor: CourseActor & { clientName?: string }) {
    const linked = await this.handoffs.linkedRequest(id);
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
    if (isLegacyCourseSchema()) return doc;
    if (!doc) throw new NotFoundException();
    const base = doc.toObject();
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
            : doc.accepted
            ? 'accepted'
            : 'pending',
        allowedActions:
          doc.acceptancePending &&
          (own ||
            actor.roles.includes(Role.Admin) ||
            actor.roles.includes(Role.Editor))
            ? ['continueAcceptance']
            : [],
        caseCode: (error.getResponse() as { code: string }).code,
      };
    }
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
            allowedActions: ['continueAcceptance'],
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
      descr: request.handoffSnapshot.description,
      contacts: [],
      directContact: request.handoffSnapshot.contact,
      ...(request.handoffSnapshot.secondaryContact && {
        secondaryContact: request.handoffSnapshot.secondaryContact,
      }),
      specialization: request.handoffSnapshot.specialization,
      consultationFormat: request.handoffSnapshot.consultationFormat,
      accepted,
      handoffSelection: selection,
    };
  }

  async linkedMutation(
    id: string,
    actor: CourseActor,
    command: LinkedRequestSelection & {
      action: 'accept' | 'decline' | 'redirect';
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

  async list(
    actor: CourseActor & { clientName?: string },
    archived: boolean,
    filters: TherapyRequestFilters,
    owner?: string,
  ) {
    if (owner && !rawId(owner)) return [];
    const legacy = isLegacyCourseSchema();
    if (legacy && archived) return [];
    const params = legacy
      ? filters
      : { ...filters, status: archived ? 'archived' : 'open' };
    const unfiltered = owner
      ? await this.getAllForPsychologist(owner, params)
      : await this.getAll(params);
    const websiteLinks = await this.handoffs.linkedRequests(
      unfiltered.map((doc) => String(doc._id)),
    );
    const linked = new Map<string, LinkedRequestSelection>();
    const docs = (
      await Promise.all(
        unfiltered.map(async (doc) => {
          const id = String(doc._id);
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
          )
            return null;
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
    return docs.map((doc) => {
      const selection = linked.get(String(doc._id));
      if (selection) return menuRow(doc, selection);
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
        ...(broken ? { caseCode: broken } : {}),
        status: archived ? 'archived' : doc.accepted ? 'accepted' : 'pending',
        allowedActions: doc.acceptancePending
          ? ['continueAcceptance']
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
    const updated = await this.therapyRequestModel
      .findOneAndUpdate(
        {
          _id: validId,
          acceptancePending: { $ne: true },
          status: { $ne: 'archived' },
          ...(updateData.psychologist
            ? { clientEntryId: null, accepted: { $ne: true } }
            : {}),
          ...(ownPsychologistId
            ? { psychologist: valueToObjectId(ownPsychologistId) }
            : {}),
        },
        {
          $set: { ...updateData, ...analyticsPatch },
          ...(!legacy
            ? {
                ...(updateData.psychologist
                  ? { $unset: { lastTransition: 1 } }
                  : {}),
                $inc: { courseRevision: 1 },
              }
            : {}),
        },
        { new: true },
      )
      .exec();

    if (!updated) {
      await this.checkMutationConflict(validId, ownPsychologistId);
      return null;
    }

    if (updateData.psychologist) {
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
    if (isLegacyCourseSchema()) {
      if (choice) requirePreparedCourseSchema();
      return this.acceptLegacyRequest(therapyRequestId, psychologistId);
    }
    return new RequestAcceptance(
      new CourseRecords(this.therapyRequestModel.db.db),
    ).accept(therapyRequestId, psychologistId, choice);
  }

  private async acceptLegacyRequest(id: string, psychologistId?: string) {
    const validId = validateObjectId(id);
    if (!validId) return false;
    const claimed = await this.therapyRequestModel
      .findOneAndUpdate(
        {
          _id: validId,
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
    ownPsychologistId?: string,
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

    const legacy = isLegacyCourseSchema();
    const rejected = await this.therapyRequestModel
      .findOneAndUpdate(
        {
          _id: validId,
          sourceApplicationId: null,
          accepted: { $ne: true },
          ...(!legacy
            ? {
                acceptancePending: { $ne: true },
                status: { $ne: 'archived' },
              }
            : {}),
          ...(ownPsychologistId
            ? { psychologist: valueToObjectId(ownPsychologistId) }
            : {}),
        },
        legacy
          ? { $unset: { psychologist: 1 } }
          : {
              $unset: { psychologist: 1, lastTransition: 1 },
              $inc: { courseRevision: 1 },
            },
      )
      .exec();

    if (!rejected && !legacy)
      await this.checkMutationConflict(validId, ownPsychologistId);
    return !!rejected;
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
    const validId = validateObjectId(id);
    if (!validId) return false;
    const linked = await this.handoffs.linkedRequest(validId);
    if (linked) {
      if (!actor || !canManageApplication(actor.roles))
        throw new ForbiddenException();
      return this.handoffs.mutateLinked(linked, actor, 'delete');
    }
    if (isLegacyCourseSchema()) await this.checkLegacyRequestLinks(validId);
    const removed = await this.therapyRequestModel.findOneAndDelete({
      _id: validId,
      acceptancePending: { $ne: true },
      status: { $ne: 'archived' },
      clientEntryId: null,
      accepted: { $ne: true },
    });
    if (!removed) await this.checkMutationConflict(validId);
    return !!removed;
  }
}
