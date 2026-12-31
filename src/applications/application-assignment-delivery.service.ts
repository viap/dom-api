import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import {
  Injectable,
  Logger,
  BeforeApplicationShutdown,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model, Types } from 'mongoose';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import {
  inboxApplication,
  unownedApplication,
  publishedApplication,
} from '@/applications/application-inbox-policy';
import {
  runDeliveryOperation,
  recoverDeliveryOperations,
  isolateDeliveryRecovery,
} from '@/applications/application-delivery-operation';
import { Role } from '@/roles/enums/roles.enum';
import {
  UsersService,
  UserRoleIdentityProjection,
} from '@/users/users.service';
import { parsePublicWebUrl } from '@/common/utils/web-origin';
import { Application, ApplicationDocument } from './schemas/application.schema';
import {
  ApplicationAssignmentDelivery,
  ApplicationAssignmentDeliveryDocument,
  DeliveryResult,
  NoticePart,
} from './schemas/application-assignment-delivery.schema';
import { ApplicationHandoffService } from './application-handoff.service';
import {
  canCoordinate,
  canManageApplication,
  commandDigest,
  isClosedApplication,
} from './application-editor';
import { buildApplicationAdminUrl } from './application-notification';
import { AssignmentNotice } from './types/application-handoff';

type Parts = Array<{
  duty: NoticePart;
  revision: number;
  notice: AssignmentNotice;
}>;
type Candidate = {
  applicationId: string;
  userId: string;
  telegramId: string;
  key: string;
};
type Session = { userId: string; telegramId: string };

const leaseMs = 60_000;
const paths: Record<NoticePart, string> = {
  coordinator: 'coordinatorNotice',
  psychologist: 'handoff.notice',
  followup: 'handoff.followup',
};
const duties = Object.keys(paths) as NoticePart[];

function currentNotice(
  application: Application,
  duty: ApplicationAssignmentDelivery['parts'][number]['duty'],
) {
  if (duty === 'coordinator') return application.coordinatorNotice;
  return duty === 'psychologist'
    ? application.handoff?.notice
    : application.handoff?.followup;
}

@Injectable()
export class ApplicationAssignmentDeliveryService
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private shutdownStarted = false;
  private readonly publicWebOrigin: string;
  private readonly logger = new Logger(
    ApplicationAssignmentDeliveryService.name,
  );
  private expiryTimer?: NodeJS.Timeout;
  private expirySweep?: Promise<void>;
  private stopping = false;
  private clock = () => new Date();

  setClock(clock: () => Date) {
    this.clock = clock;
  }

  constructor(
    @InjectModel(Application.name)
    private readonly applications: Model<ApplicationDocument>,
    @InjectModel(ApplicationAssignmentDelivery.name)
    private readonly deliveries: Model<ApplicationAssignmentDeliveryDocument>,
    private readonly handoffs: ApplicationHandoffService,
    private readonly users: UsersService,
    config: ConfigService,
  ) {
    this.publicWebOrigin = config.get<string>('PUBLIC_WEB_URL');
  }

  async onApplicationBootstrap() {
    if (this.shutdownStarted) return;
    this.stopping = false;
    this.expirySweep = isolateDeliveryRecovery(
      'assignment_expiry_startup',
      () => this.expire(this.clock()),
    );
    await this.expirySweep;
    this.expirySweep = undefined;
    if (this.stopping) return;
    this.expiryTimer = setInterval(() => {
      if (this.expirySweep) return;
      this.expirySweep = this.expire(this.clock())
        .catch((error: Error) =>
          this.logger.warn(`Application assignment expiry: ${error.name}`),
        )
        .finally(() => {
          this.expirySweep = undefined;
        });
    }, leaseMs / 2);
    this.expiryTimer.unref();
  }

  beforeApplicationShutdown() {
    this.shutdownStarted = true;
    return this.onApplicationShutdown();
  }

  async onApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.expiryTimer);
    await this.expirySweep;
  }

  private groups(
    application: Application,
    user: UserRoleIdentityProjection,
    now: Date,
  ) {
    const handoff = application.handoff;
    const coordinator = String(application.assignedTo ?? '');
    const userId = String(user._id);
    const sameCoordinator = userId === coordinator && canCoordinate(user.roles);
    const samePsychologist =
      !isClosedApplication(application.status) &&
      userId === handoff?.recipientId &&
      user.roles.includes(Role.Psychologist);
    const coordinatorNotice = application.coordinatorNotice;
    const groups = new Map<string, Parts>();
    const add = (
      duty: NoticePart,
      revision: number,
      notice?: AssignmentNotice,
    ) => {
      if (
        !notice ||
        !['pending', 'retryable'].includes(notice.state) ||
        notice.dueAt > now ||
        notice.retryAt > now
      )
        return;
      const group = groups.get(notice.operation) ?? [];
      group.push({ duty, revision, notice });
      groups.set(notice.operation, group);
    };
    if (
      sameCoordinator &&
      !(
        samePsychologist &&
        handoff.state === 'planned' &&
        handoff.notice?.operation === coordinatorNotice?.operation
      )
    ) {
      add(
        'coordinator',
        application.coordinatorRevision ?? 0,
        coordinatorNotice,
      );
    }
    if (samePsychologist && handoff.state === 'awaiting') {
      add('psychologist', handoff.revision, handoff.notice);
    }
    if (
      sameCoordinator &&
      !isClosedApplication(application.status) &&
      handoff?.state === 'needs_psychologist' &&
      handoff.followup?.returnAuthorId !== userId
    ) {
      add('followup', handoff.revision, handoff.followup);
    }
    return [...groups].map(([operation, parts]) => ({
      parts,
      key: commandDigest([
        operation,
        userId,
        parts.map(({ duty, revision, notice }) => [
          duty,
          revision,
          notice.claimId ?? null,
          duty === 'followup' ? application.coordinatorRevision ?? 0 : null,
        ]),
      ]),
    }));
  }

  async due(sessions: Session[], now = this.clock()): Promise<Candidate[]> {
    await this.expire(now);
    if (!this.handoffs.enabled) return [];
    if (!sessions.length) return [];
    const directory = await this.users.getByRolesOrIds(
      [],
      sessions.map(({ userId }) => userId),
    );
    const sessionKeys = new Set(
      sessions.map(({ userId, telegramId }) => `${userId}:${telegramId}`),
    );
    const users = new Map(
      directory
        .filter(
          (user) =>
            user.telegramId &&
            sessionKeys.has(`${user._id}:${user.telegramId}`),
        )
        .map((user) => [String(user._id), user]),
    );
    if (!users.size) return [];
    const coordinatorIds = [...users]
      .filter(([, user]) => canCoordinate(user.roles))
      .map(([id]) => id);
    const psychologistIds = [...users]
      .filter(([, user]) => user.roles.includes(Role.Psychologist))
      .map(([id]) => id);
    const query = (duty: NoticePart) => ({
      [`${paths[duty]}.state`]: { $in: ['pending', 'retryable'] },
      [`${paths[duty]}.dueAt`]: { $lte: now },
      [`${paths[duty]}.retryAt`]: { $not: { $gt: now } },
      ...(duty === 'psychologist'
        ? {
            'handoff.state': 'awaiting' as const,
            'handoff.recipientId': { $in: psychologistIds },
          }
        : { assignedTo: { $in: coordinatorIds } }),
    });
    // Заблокированные поколения не занимают место в выдаче и не оставляют
    // последующие заявки за пределами первой сотни.
    let after: Types.ObjectId | undefined;
    for (;;) {
      const applications = await this.applications
        .find({
          ...(after ? { _id: { $gt: after } } : {}),
          ...inboxApplication(),
          ...unownedApplication(),
          replyOperation: null,
          deliveryOperation: null,
          $or: duties.map(query),
        })
        .sort({ _id: 1 })
        .limit(100)
        .lean()
        .exec();
      const candidates = applications.flatMap((application) => {
        const recipients = new Set([
          String(application.assignedTo ?? ''),
          application.handoff?.recipientId,
        ]);
        return [...recipients].flatMap((userId) => {
          const user = users.get(userId);
          return user
            ? this.groups(application, user, now).map(({ key, parts }) => ({
                parts,
                applicationId: String(application._id),
                userId,
                telegramId: user.telegramId,
                key,
              }))
            : [];
        });
      });
      const pending = candidates.length
        ? await this.deliveries
            .find({
              applicationId: {
                $in: [...new Set(candidates.map((item) => item.applicationId))],
              },
              reconciliation: null,
              $or: [{ result: null }, { 'result.outcome': 'unknown' }],
            })
            .select('applicationId parts')
            .lean()
            .exec()
        : [];
      const unresolved = new Set(
        pending.flatMap((row) =>
          row.parts.map((part) => this.partKey(row.applicationId, part)),
        ),
      );
      const available: Candidate[] = [];
      for (const { parts, ...candidate } of candidates) {
        if (
          !parts.some((part) =>
            unresolved.has(this.partKey(candidate.applicationId, part)),
          )
        )
          available.push(candidate);
      }
      if (available.length || applications.length < 100) return available;
      after = applications[applications.length - 1]._id;
    }
  }

  private partKey(
    applicationId: string,
    part: ApplicationAssignmentDelivery['parts'][number],
  ) {
    return [applicationId, part.duty, part.revision].join(':');
  }

  private async hasUnresolvedParts(applicationId: string, parts: Parts) {
    return !!(await this.deliveries
      .findOne({
        applicationId,
        reconciliation: null,
        $or: [{ result: null }, { 'result.outcome': 'unknown' }],
        $and: [
          {
            $or: parts.map(({ duty, revision }) => ({
              parts: { $elemMatch: { duty, revision } },
            })),
          },
        ],
      })
      .select('_id')
      .lean()
      .exec());
  }

  async claim(
    applicationId: string,
    key: string,
    session: Session,
    now = this.clock(),
  ) {
    if (!this.handoffs.enabled) return null;
    const validId = validateObjectId(applicationId);
    if (!validId) return null;
    const application = await this.applications
      .findOne({
        _id: validId,
        ...inboxApplication(),
        ...unownedApplication(),
        replyOperation: null,
        deliveryOperation: null,
      })
      .lean()
      .exec();
    if (!application) return null;
    const [user] = await this.users.getByRolesOrIds([], [session.userId]);
    if (!user?.telegramId || user.telegramId !== session.telegramId)
      return null;
    const group = this.groups(application, user, now).find(
      (entry) => entry.key === key,
    );
    if (!group || (await this.hasUnresolvedParts(validId, group.parts)))
      return null;
    const psychologist = group.parts.find(
      ({ duty }) => duty === 'psychologist',
    );
    if (psychologist) {
      const current = await this.handoffs.eligiblePsychologist(
        application.handoff.psychologistId,
      );
      if (current?.recipientId !== session.userId) {
        await this.applications
          .updateOne(
            {
              _id: application._id,
              ...inboxApplication(),
              ...unownedApplication(),
              replyOperation: null,
              deliveryOperation: null,
              'handoff.revision': application.handoff.revision,
              'handoff.notice': application.handoff.notice,
            },
            {
              $set: {
                'handoff.notice.state': 'failed',
              },
            },
          )
          .exec();
        return null;
      }
    }
    const { parts } = group;
    const render = parts.map(({ duty }) => duty);
    const adminUrl =
      canManageApplication(user.roles) &&
      render.some((duty) => duty !== 'psychologist')
        ? buildApplicationAdminUrl(
            parsePublicWebUrl(this.publicWebOrigin),
            applicationId,
          )
        : undefined;
    const claimId = randomUUID();
    const expiresAt = new Date(now.getTime() + leaseMs);
    const expected: Record<string, unknown> = {
      coordinatorRevision: application.coordinatorRevision ?? {
        $in: [null, 0],
      },
      'handoff.revision': application.handoff?.revision ?? null,
      visibilityRevision: application.visibilityRevision ?? { $in: [null, 0] },
    };
    for (const { duty, notice } of parts) expected[paths[duty]] = notice;
    const admitted = await runDeliveryOperation(
      this.applications.db.db,
      new Types.ObjectId(validId),
      'assignment_claim',
      { claimId },
      async (operation) => {
        // Повторная проверка под защитой закрывает гонку двух выдач.
        // Неизвестный исход блокирует только ту же обязанность и поколение.
        if (await this.hasUnresolvedParts(validId, parts)) return false;
        const currentApplication = await this.applications
          .findOne({
            _id: application._id,
            'deliveryOperation.key': operation.key,
          })
          .lean()
          .exec();
        const [currentUser] = await this.users.getByRolesOrIds(
          [],
          [session.userId],
        );
        if (
          !currentApplication ||
          !currentUser ||
          currentUser.telegramId !== session.telegramId ||
          !this.groups(currentApplication, currentUser, now).some(
            (entry) => entry.key === key,
          )
        )
          return false;
        await this.deliveries.create({
          _id: claimId,
          applicationId: validId,
          userId: session.userId,
          telegramId: session.telegramId,
          parts: parts.map(({ duty, revision }) => ({ duty, revision })),
          expiresAt,
        });
        const patch = Object.fromEntries(
          parts.map(({ duty, notice }) => [
            paths[duty],
            {
              ...notice,
              state: 'claimed',
              claimId,
              expiresAt,
            },
          ]),
        );
        const changed = await this.applications.db
          .collection('applications')
          .updateOne(
            {
              _id: application._id,
              'deliveryOperation.key': operation.key,
            },
            { $set: patch },
          );
        if (!changed.matchedCount)
          throw new Error('assignment_claim_owner_lost');
        await this.deliveries
          .updateOne({ _id: claimId }, { $set: { grantedAt: now } })
          .exec();
        return true;
      },
      { expected },
    );
    if (!admitted?.value) return null;
    return {
      claimId,
      telegramId: session.telegramId,
      applicationId,
      formType: application.formType,
      duties: render,
      plain: parts.some(({ notice }) => notice.plain),
      ...(adminUrl ? { adminUrl } : {}),
      ...(psychologist && application.handoff.requestId
        ? {
            requestCard: {
              requestId: application.handoff.requestId,
              revision: psychologist.revision,
            },
          }
        : {}),
    };
  }

  async report(claimId: string, result: DeliveryResult, now = this.clock()) {
    const delivery =
      (await this.deliveries
        .findOneAndUpdate(
          {
            _id: claimId,
            channel: { $ne: reminderCapability },
            grantedAt: { $exists: true },
            $or: [
              { result: null },
              ...(result.outcome !== 'unknown'
                ? [{ 'result.outcome': 'unknown' as const }]
                : []),
            ],
          },
          { $set: { result }, $unset: { reportAppliedAt: '' } },
          { new: true },
        )
        .lean()
        .exec()) ??
      (await this.deliveries
        .findOne({
          _id: claimId,
          channel: { $ne: reminderCapability },
          grantedAt: { $exists: true },
        })
        .lean()
        .exec());
    if (!delivery) return false;
    return this.finishReport(delivery, now);
  }

  private async finishReport(
    delivery: ApplicationAssignmentDelivery,
    now: Date,
  ) {
    const applied = await this.applyReport(delivery, now);
    if (applied)
      await this.deliveries
        .updateOne(
          { _id: delivery._id, result: delivery.result },
          {
            $set: { reportAppliedAt: now },
          },
        )
        .exec();
    return applied;
  }

  private async applyReport(
    delivery: ApplicationAssignmentDelivery,
    now: Date,
  ) {
    if (delivery.channel === reminderCapability) return false;
    const validId = validateObjectId(delivery.applicationId);
    if (!validId) return false;
    const application = await this.applications
      .findOne({ _id: validId, ...publishedApplication() })
      .lean()
      .exec();
    if (!application) return true;
    const original = await this.deliveries
      .findOne({ _id: delivery._id })
      .select('+reconciliation')
      .lean()
      .exec();
    if (application.trash || original?.reconciliation) return true;
    const patch = Object.fromEntries(
      delivery.parts.flatMap(({ duty }) => {
        const notice = currentNotice(application, duty);
        if (
          notice?.claimId !== delivery._id ||
          !['claimed', 'unknown'].includes(notice.state)
        )
          return [];
        const outcome = delivery.result.outcome;
        const state =
          outcome === 'markup'
            ? notice.plain
              ? 'failed'
              : 'retryable'
            : outcome;
        const retryAt =
          outcome === 'retryable' && delivery.result.retryAfter
            ? new Date(now.getTime() + delivery.result.retryAfter * 1000)
            : null;
        return [
          [
            paths[duty],
            {
              ...notice,
              state,
              retryAt,
              ...(outcome === 'markup' ? { plain: true } : {}),
            },
          ],
        ];
      }),
    );
    if (!Object.keys(patch).length) return true;
    const expected: Record<string, unknown> = {};
    for (const { duty } of delivery.parts) {
      if (Object.prototype.hasOwnProperty.call(patch, paths[duty]))
        expected[paths[duty]] = currentNotice(application, duty);
    }
    const changed = await this.applications
      .updateOne(
        {
          _id: application._id,
          ...inboxApplication(),
          ...unownedApplication(),
          replyOperation: null,
          deliveryOperation: null,
          ...expected,
        },
        { $set: patch },
      )
      .exec();
    return changed.matchedCount > 0;
  }

  async expire(now: Date) {
    const db = this.applications.db.db;
    await recoverDeliveryOperations(
      db,
      ['assignment_claim'],
      async (row, operation) => {
        const claimId = operation.command.claimId;
        const delivery = await this.deliveries
          .findOne({ _id: claimId })
          .lean()
          .exec();
        if (operation.uncertain && !delivery) return false;
        if (!delivery) return;
        // A lost claim response never permits automatic reissue. Preserve the
        // original claim and resolve its history as unknown.
        await this.deliveries
          .updateOne(
            { _id: claimId, result: null },
            {
              $set: {
                grantedAt: delivery.grantedAt ?? now,
                result: { outcome: 'unknown' },
              },
            },
          )
          .exec();
        for (const { duty } of delivery.parts)
          await db.collection('applications').updateOne(
            {
              _id: row._id,
              'deliveryOperation.key': operation.key,
              [`${paths[duty]}.claimId`]: claimId,
            },
            { $set: { [`${paths[duty]}.state`]: 'unknown' } },
          );
      },
    );
    const expired = this.deliveries
      .find({
        channel: { $ne: reminderCapability },
        grantedAt: { $exists: true },
        result: null,
        $or: [{ expiresAt: { $lte: now } }, { expiresAt: null }],
      })
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const row of expired)
        await isolateDeliveryRecovery('assignment_expiry_row', () =>
          this.deliveries
            .updateOne(
              { _id: row._id, result: null, expiresAt: row.expiresAt ?? null },
              { $set: { result: { outcome: 'unknown' } } },
            )
            .exec(),
        );
    } finally {
      await expired.close();
    }
    const results = this.deliveries
      .find({
        channel: { $ne: reminderCapability },
        result: { $ne: null },
        reportAppliedAt: null,
      })
      .sort({ updatedAt: 1 })
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const row of results)
        await isolateDeliveryRecovery('assignment_report_row', () =>
          this.finishReport(row, now),
        );
    } finally {
      await results.close();
    }
  }
}
