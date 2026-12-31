import {
  BeforeApplicationShutdown,
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, mongo } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { CourseRecords, oid, rawId } from '@/psychologists/course-records';
import { CourseArchive } from '@/psychologists/course-archive';
import { isLegacyCourseSchema } from '@/psychologists/course-runtime';
import { Role } from '@/roles/enums/roles.enum';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  recoverDeliveryOperations,
  runDeliveryOperation,
  isolateDeliveryRecovery,
} from '@/applications/application-delivery-operation';
import {
  TherapyRequest,
  TherapyRequestDocument,
} from '@/therapy-requests/schemas/therapy-request.schema';
import {
  TherapyRequestClock,
  assignedThrough,
} from '@/therapy-requests/therapy-request-clock';
import {
  assignmentRevision,
  ReminderStage,
  reminderStages,
  selectedAssignmentFence,
} from '@/therapy-requests/therapy-request-assignment';
import {
  applicationAvailable,
  TherapyRequestRelations,
} from '@/therapy-requests/therapy-request-relations';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import {
  reminderAttemptMatches,
  validReminderHistory,
} from '@/therapy-requests/therapy-reminder-delivery';

export interface ReminderKey {
  requestId: string;
  assignmentRevision: number;
  stage: ReminderStage;
}
export interface ReminderSession {
  userId: string;
  telegramId: string;
}
export type ReminderResult =
  | { outcome: 'sent'; messageId: number }
  | { outcome: 'retryable' | 'not_called'; retryAfter?: number }
  | { outcome: 'failed' | 'unknown' };
type Attempt = mongo.Document & { _id: string };
const leaseMs = 60_000;

@Injectable()
export class TherapyRequestRemindersService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(TherapyRequestRemindersService.name);
  private timer?: NodeJS.Timeout;
  private sweep?: Promise<void>;
  private stopping = false;
  // A poll can end with every candidate rejected by the bot's final session check.
  // Use the first session to distinguish chunks of a large roster. This bounded
  // cache only affects scan order. A restart or eviction restarts from the oldest.
  private readonly duePositions = new Map<
    string,
    { assignedAt: Date; id: mongo.ObjectId }
  >();
  constructor(
    @InjectModel(TherapyRequest.name)
    private readonly therapy: Model<TherapyRequestDocument>,
    private readonly handoffs: ApplicationHandoffService,
    readonly clock: TherapyRequestClock,
  ) {}
  private get db() {
    return this.therapy.db.db;
  }
  private get requests() {
    return this.db.collection('therapyrequests') as mongo.Collection &
      Pick<
        mongo.Collection<{ reminderHistory?: mongo.Document[] }>,
        'updateOne'
      >;
  }
  private get attempts() {
    return this.db.collection<Attempt>('applicationassignmentdeliveries');
  }
  private get relations() {
    return new TherapyRequestRelations(this.db);
  }
  private get records() {
    return new CourseRecords(this.db);
  }

  async onApplicationBootstrap() {
    if (this.stopping) return;
    await this.startSweep();
    if (this.stopping) return;
    this.timer = setInterval(() => {
      void this.startSweep();
    }, 60_000);
    this.timer.unref();
  }
  private startSweep() {
    if (this.sweep || this.stopping) return this.sweep;
    this.sweep = this.processDue()
      .catch(() => this.logger.error('reminder_sweep_failed'))
      .finally(() => {
        this.sweep = undefined;
      });
    return this.sweep;
  }
  async beforeApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.sweep;
  }

  async processDue() {
    await this.expire();
    if (isLegacyCourseSchema()) return;
    const now = this.clock.now();
    const counts = { archived: 0, deferred: 0, conflict: 0 };
    const cursor = this.requests
      .find({
        assignedAt: {
          $type: 'date',
          $lte: assignedThrough(now, 'archive'),
        },
        accepted: { $ne: true },
        acceptancePending: { $ne: true },
        status: { $ne: 'archived' },
      })
      .sort({ assignedAt: 1, _id: 1 })
      .batchSize(100);
    try {
      for await (const row of cursor) {
        if (this.stopping) break;
        try {
          const relation = await this.relations.require(row);
          const changed =
            relation.kind === 'linked'
              ? await this.handoffs.systemArchive(
                  row,
                  'assignment_timeout',
                  now,
                )
              : await new CourseArchive(this.records, () =>
                  this.clock.now(),
                ).archivePending(row, 'assignment_timeout', now);
          counts[changed ? 'archived' : 'deferred']++;
        } catch {
          counts.conflict++;
        }
      }
    } finally {
      await cursor.close();
    }
    if (Object.values(counts).some(Boolean))
      this.logger.log(JSON.stringify(counts));
  }

  private active(row: mongo.Document) {
    return (
      row.accepted !== true &&
      !row.acceptancePending &&
      !row.acceptance &&
      !row.legacyHandoffAcceptance &&
      row.status !== 'archived' &&
      !!rawId(row.psychologist) &&
      assignmentRevision(row) > 0 &&
      row.assignedAt instanceof Date
    );
  }
  private async recipient(
    row: mongo.Document,
    stage: ReminderStage,
    linked: boolean,
  ) {
    const owner = rawId(row.psychologist);
    const profile =
      owner &&
      (await this.db
        .collection('psychologists')
        .findOne({ _id: oid(owner) }, { projection: { user: 1 } }));
    const id =
      stage === 'creator7' ? rawId(row.createdBy) : rawId(profile?.user);
    if (!id) return null;
    const user = await this.db
      .collection('users')
      .findOne({ _id: oid(id) }, { projection: { roles: 1, telegramId: 1 } });
    // A known creator may be temporarily unreadable. Keep the stage pending
    // just as for a missing session, without granting a delivery attempt.
    if (!user && stage === 'creator7') return { userId: id, telegramId: null };
    const permitted =
      stage === 'creator7'
        ? user?.roles?.includes(Role.Admin) ||
          (!linked && user?.roles?.includes(Role.Editor))
        : user?.roles?.includes(Role.Psychologist) &&
          rawId(profile?.user) === id;
    return permitted
      ? {
          userId: id,
          telegramId:
            typeof user.telegramId === 'string' ? user.telegramId : null,
        }
      : null;
  }
  private async eligible(
    row: mongo.WithId<mongo.Document>,
    stage: ReminderStage,
    now: Date,
  ) {
    if (!this.active(row) || !this.clock.window(row, stage, now)) return null;
    const relation = await this.relations.require(row);
    if (
      relation.kind === 'linked' &&
      (!applicationAvailable(relation.application) ||
        relation.application.handoff.state !== 'awaiting')
    )
      return null;
    await this.records.checkPending(row);
    return {
      relation,
      recipient: await this.recipient(row, stage, relation.kind === 'linked'),
    };
  }
  private ready(notice: mongo.Document, now: Date) {
    return (
      notice &&
      ['pending', 'retryable'].includes(notice.state) &&
      !(notice.retryAt instanceof Date && notice.retryAt > now)
    );
  }

  async due(sessions: ReminderSession[]) {
    const now = this.clock.now();
    const available = new Set(
      sessions.map((session) => `${session.userId}:${session.telegramId}`),
    );
    const candidates: Array<ReminderKey & ReminderSession> = [];
    const chunk = sessions[0]?.userId ?? '';
    const after = this.duePositions.get(chunk);
    let visited = 0;
    let next: { assignedAt: Date; id: mongo.ObjectId } | undefined;
    const cursor = this.requests
      .find({
        assignedAt: {
          $type: 'date',
          $lte: assignedThrough(now, 'first'),
          $gt: assignedThrough(now, 'archive'),
        },
        ...(after && {
          $or: [
            { assignedAt: { $gt: after.assignedAt } },
            { assignedAt: after.assignedAt, _id: { $gt: after.id } },
          ],
        }),
        assignmentRevision: { $gte: 1 },
        accepted: { $ne: true },
        acceptancePending: { $ne: true },
        status: { $ne: 'archived' },
      })
      .sort({ assignedAt: 1, _id: 1 })
      .batchSize(100);
    try {
      for await (const row of cursor) {
        let classification: ReturnType<TherapyRequestRelations['require']>;
        let pendingChecked = false;
        for (const stage of reminderStages) {
          if (!this.ready(row.reminders?.[stage], now)) continue;
          try {
            if (!this.active(row) || !this.clock.window(row, stage, now))
              continue;
            classification ??= this.relations.require(row);
            const relation = await classification;
            const recipient = await this.recipient(
              row,
              stage,
              relation.kind === 'linked',
            );
            if (!recipient && stage !== 'creator7') continue;
            if (
              recipient &&
              (!recipient.telegramId ||
                !available.has(`${recipient.userId}:${recipient.telegramId}`))
            )
              continue;
            if (
              relation.kind === 'linked' &&
              (!applicationAvailable(relation.application) ||
                relation.application.handoff.state !== 'awaiting')
            )
              continue;
            if (!pendingChecked) {
              await this.records.checkPending(row);
              pendingChecked = true;
            }
            if (!recipient && stage === 'creator7') {
              await this.requests.updateOne(
                {
                  _id: row._id,
                  ...selectedAssignmentFence(row),
                  [`reminders.${stage}`]: row.reminders[stage],
                },
                {
                  $set: {
                    [`reminders.${stage}`]: {
                      state: 'skipped',
                      reason: 'creator_unavailable',
                    },
                  },
                },
              );
              continue;
            }
            if (
              recipient?.telegramId &&
              available.has(`${recipient.userId}:${recipient.telegramId}`)
            )
              candidates.push({
                requestId: String(row._id),
                assignmentRevision: row.assignmentRevision,
                stage,
                userId: recipient.userId,
                telegramId: recipient.telegramId,
              });
          } catch {
            this.logger.warn('reminder_candidate_conflict');
          }
        }
        if (++visited >= 100 || candidates.length >= 100) {
          next = { assignedAt: row.assignedAt, id: row._id };
          break;
        }
      }
    } finally {
      await cursor.close();
    }
    this.duePositions.delete(chunk);
    if (next) {
      if (this.duePositions.size >= 256)
        this.duePositions.delete(this.duePositions.keys().next().value);
      this.duePositions.set(chunk, next);
    }
    return candidates;
  }

  async claim(
    key: ReminderKey,
    session: ReminderSession,
    connectionId: string,
    claimId?: string,
    connectionActive = () => true,
  ) {
    try {
      return await this.claimCurrent(
        key,
        session,
        connectionId,
        claimId,
        connectionActive,
      );
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      this.logger.warn('reminder_candidate_conflict');
      return null;
    }
  }

  private async claimCurrent(
    key: ReminderKey,
    session: ReminderSession,
    connectionId: string,
    claimId: string | undefined,
    connectionActive: () => boolean,
  ) {
    const row = await this.relations.read(key.requestId);
    const now = this.clock.now();
    if (
      !row ||
      row.assignmentRevision !== key.assignmentRevision ||
      !connectionActive()
    )
      return null;
    const eligible = await this.eligible(row, key.stage, now);
    if (
      !eligible ||
      eligible.recipient?.userId !== session.userId ||
      eligible.recipient?.telegramId !== session.telegramId
    )
      return null;
    const path = `reminders.${key.stage}`;
    const notice = row.reminders?.[key.stage];
    if (claimId) {
      if (
        notice?.state !== 'claimed' ||
        notice.claimId !== claimId ||
        notice.connectionId !== connectionId ||
        notice.userId !== session.userId ||
        notice.telegramId !== session.telegramId ||
        !(notice.expiresAt > now) ||
        !notice.grantedAt
      )
        return null;
      if (eligible.relation.kind === 'linked') {
        const attempt = await this.attempts.findOne({
          _id: claimId,
          channel: reminderCapability,
          result: null,
          reconciliation: null,
        });
        if (
          !attempt?.grantedAt ||
          !reminderAttemptMatches(attempt, { ...key, claimId }) ||
          !(await validReminderHistory(this.db, attempt))
        )
          return null;
      }
      return connectionActive()
        ? {
            ...key,
            ...session,
            claimId,
            expiresAt: notice.expiresAt,
            capability: reminderCapability,
          }
        : null;
    }
    if (!this.ready(notice, now)) return null;
    const id = randomUUID();
    const expiresAt = new Date(
      Math.min(
        now.getTime() + leaseMs,
        this.clock.window(row, key.stage, now).getTime(),
      ),
    );
    const granted = {
      state: 'claimed',
      claimId: id,
      expiresAt,
      connectionId,
      ...session,
      grantedAt: now,
    };
    const proof = {
      claimId: id,
      ...key,
      ...session,
      connectionId,
      expiresAt,
      grantedAt: now,
      ...(eligible.relation.kind === 'linked'
        ? { handoffRevision: row.websiteHandoff.revision }
        : {}),
    };
    const fence = {
      _id: row._id,
      ...selectedAssignmentFence(row),
      assignedAt: row.assignedAt,
      [path]: notice,
    };
    let admitted: boolean;
    if (eligible.relation.kind === 'linked') {
      const app = eligible.relation.application;
      const result = await runDeliveryOperation(
        this.db,
        app._id,
        'therapy_reminder_claim',
        { claimId: id, ...key },
        async (operation) => {
          const current = await this.relations.read(key.requestId);
          const relation = current && (await this.relations.require(current));
          if (
            !current ||
            relation?.kind !== 'linked' ||
            relation.application.deliveryOperation?.key !== operation.key ||
            current.assignmentRevision !== key.assignmentRevision ||
            !this.clock.window(current, key.stage) ||
            !connectionActive()
          )
            return false;
          const recipient = await this.recipient(current, key.stage, true);
          if (
            recipient?.userId !== session.userId ||
            recipient?.telegramId !== session.telegramId
          )
            return false;
          const unresolved = await this.attempts.findOne({
            applicationId: String(app._id),
            channel: reminderCapability,
            requestId: key.requestId,
            assignmentRevision: key.assignmentRevision,
            stage: key.stage,
            reconciliation: null,
            $or: [{ result: null }, { 'result.outcome': 'unknown' }],
          });
          if (unresolved) return false;
          await this.attempts.insertOne({
            _id: id,
            channel: reminderCapability,
            applicationId: String(app._id),
            ...key,
            ...session,
            connectionId,
            parts: [{ duty: key.stage, revision: row.websiteHandoff.revision }],
            expiresAt,
            createdAt: now,
            updatedAt: now,
          });
          const changed = await this.requests.updateOne(fence, {
            $set: { [path]: granted },
            $push: { reminderHistory: proof },
          });
          if (!changed.matchedCount) {
            await this.attempts.updateOne(
              { _id: id, grantedAt: null },
              {
                $set: {
                  result: { outcome: 'not_called' },
                  reportAppliedAt: now,
                },
              },
            );
            return false;
          }
          await this.attempts.updateOne(
            { _id: id },
            { $set: { grantedAt: now } },
          );
          return true;
        },
        {
          expected: {
            editRevision: app.editRevision ?? null,
            visibilityRevision: app.visibilityRevision ?? null,
            'handoff.revision': app.handoff.revision,
            'handoff.requestId': key.requestId,
          },
        },
      );
      admitted = result?.value === true;
    } else {
      const changed = await this.requests.updateOne(fence, {
        $set: { [path]: granted },
        $push: { reminderHistory: proof },
      });
      admitted = changed.matchedCount === 1;
    }
    // Losing the socket after durable admission is an unknown grant, never reissued.
    if (!admitted || !connectionActive()) return null;
    return {
      ...key,
      ...session,
      claimId: id,
      expiresAt,
      capability: reminderCapability,
    };
  }

  private reportState(result: ReminderResult, now: Date) {
    if (result.outcome === 'not_called' || result.outcome === 'retryable')
      return {
        state: 'retryable',
        retryAt: new Date(
          now.getTime() + Math.max(1, result.retryAfter ?? 60) * 1000,
        ),
        result,
      };
    return { state: result.outcome, result };
  }
  async report(key: ReminderKey, claimId: string, result: ReminderResult) {
    const now = this.clock.now();
    const attempt = await this.attempts.findOne({
      _id: claimId,
      channel: reminderCapability,
    });
    if (attempt) {
      if (
        !reminderAttemptMatches(attempt, { ...key, claimId }) ||
        !attempt.grantedAt ||
        !(await validReminderHistory(this.db, attempt))
      )
        return false;
      await this.attempts.updateOne(
        {
          _id: claimId,
          $or: [
            { result: null },
            ...(result.outcome !== 'unknown'
              ? [{ 'result.outcome': 'unknown' }]
              : []),
          ],
        },
        { $set: { result, updatedAt: now }, $unset: { reportAppliedAt: '' } },
      );
      return this.finishReport(
        await this.attempts.findOne({ _id: claimId }),
        now,
      );
    }
    const row = await this.relations.read(key.requestId);
    if (!row) return true;
    const proof = row.reminderHistory?.find(
      (item: mongo.Document) =>
        item.claimId === claimId &&
        item.requestId === key.requestId &&
        item.assignmentRevision === key.assignmentRevision &&
        item.stage === key.stage,
    );
    if (!proof || proof.handoffRevision) return false;
    if (proof.result && proof.result.outcome !== 'unknown') {
      await this.finishOrdinaryReport(row, proof, now);
      return true;
    }
    const changed = await this.requests.updateOne(
      {
        _id: row._id,
        reminderHistory: {
          $elemMatch: {
            claimId,
            assignmentRevision: key.assignmentRevision,
            stage: key.stage,
            result: proof.result ?? null,
          },
        },
      },
      {
        $set: { 'reminderHistory.$.result': result },
        $unset: { 'reminderHistory.$.reportAppliedAt': '' },
      },
    );
    if (!changed.matchedCount) return this.report(key, claimId, result);
    await this.finishOrdinaryReport(row, { ...proof, result }, now);
    return true;
  }
  private async finishOrdinaryReport(
    row: mongo.Document,
    proof: mongo.Document,
    now: Date,
  ) {
    if (proof.reportAppliedAt || !proof.result || proof.handoffRevision) return;
    await this.applyCurrent(
      proof as ReminderKey,
      proof.claimId,
      proof.result,
      now,
    );
    await this.requests.updateOne(
      {
        _id: row._id,
        reminderHistory: {
          $elemMatch: { claimId: proof.claimId, result: proof.result },
        },
      },
      { $set: { 'reminderHistory.$.reportAppliedAt': now } },
    );
  }
  private async applyCurrent(
    key: ReminderKey,
    claimId: string,
    result: ReminderResult,
    now: Date,
  ) {
    await this.requests.updateOne(
      {
        _id: oid(key.requestId),
        assignmentRevision: key.assignmentRevision,
        [`reminders.${key.stage}.claimId`]: claimId,
        [`reminders.${key.stage}.state`]: { $in: ['claimed', 'unknown'] },
      },
      {
        $set: Object.fromEntries(
          Object.entries(this.reportState(result, now)).map(
            ([field, value]) => [`reminders.${key.stage}.${field}`, value],
          ),
        ),
      },
    );
  }
  private async finishReport(attempt: Attempt, now: Date) {
    if (!attempt) return false;
    if (!(await validReminderHistory(this.db, attempt))) {
      const terminal = await this.attempts.updateOne(
        { _id: attempt._id, result: attempt.result, reportAppliedAt: null },
        { $set: { reportAppliedAt: now, historyInvalid: true } },
      );
      if (terminal.modifiedCount) this.logger.warn('reminder_history_invalid');
      return false;
    }
    if (!attempt.reconciliation)
      await this.applyCurrent(
        attempt as unknown as ReminderKey,
        attempt._id,
        attempt.result,
        now,
      );
    await this.attempts.updateOne(
      { _id: attempt._id, result: attempt.result },
      { $set: { reportAppliedAt: now } },
    );
    return true;
  }

  async expire() {
    const now = this.clock.now();
    await recoverDeliveryOperations(
      this.db,
      ['therapy_reminder_claim'],
      async (_app, operation) => {
        const attempt = await this.attempts.findOne({
          _id: operation.command.claimId,
          channel: reminderCapability,
        });
        if (!attempt) return;
        const row = await this.relations.read(attempt.requestId);
        const linked = row?.reminderHistory?.some(
          (proof: mongo.Document) => proof.claimId === attempt._id,
        );
        if (attempt.grantedAt) {
          await this.attempts.updateOne(
            { _id: attempt._id, result: null },
            { $set: { result: { outcome: 'unknown' } } },
          );
          await this.finishReport(
            await this.attempts.findOne({ _id: attempt._id }),
            now,
          );
        } else {
          // Owner has stopped and its writes have drained. No response could be
          // returned before grantedAt. A missing stage link is also unissued.
          await this.attempts.updateOne(
            { _id: attempt._id, grantedAt: null },
            {
              $set: { result: { outcome: 'not_called' }, reportAppliedAt: now },
            },
          );
          if (linked)
            await this.applyCurrent(
              attempt as unknown as ReminderKey,
              attempt._id,
              { outcome: 'not_called' },
              now,
            );
        }
      },
    );
    const expired = this.attempts
      .find({
        channel: reminderCapability,
        grantedAt: { $exists: true },
        expiresAt: { $lte: now },
        result: null,
      })
      .sort({ _id: 1 })
      .batchSize(100);
    try {
      for await (const attempt of expired)
        await isolateDeliveryRecovery('reminder_expiry', () =>
          this.attempts.updateOne(
            { _id: attempt._id, result: null },
            { $set: { result: { outcome: 'unknown' } } },
          ),
        );
    } finally {
      await expired.close();
    }
    const results = this.attempts
      .find({
        channel: reminderCapability,
        result: { $ne: null },
        reportAppliedAt: null,
        grantedAt: { $exists: true },
      })
      .sort({ _id: 1 })
      .batchSize(100);
    try {
      for await (const attempt of results)
        await isolateDeliveryRecovery('reminder_result', () =>
          this.finishReport(attempt, now),
        );
    } finally {
      await results.close();
    }
    const ordinaryResults = this.requests
      .find({
        sourceApplicationId: null,
        reminderHistory: {
          $elemMatch: {
            handoffRevision: null,
            result: { $ne: null },
            reportAppliedAt: null,
          },
        },
      })
      .sort({ _id: 1 })
      .batchSize(100);
    try {
      for await (const row of ordinaryResults)
        for (const proof of row.reminderHistory ?? [])
          await isolateDeliveryRecovery('ordinary_reminder_result', () =>
            this.finishOrdinaryReport(row, proof, now),
          );
    } finally {
      await ordinaryResults.close();
    }
    for (const stage of reminderStages) {
      await this.requests.updateMany(
        {
          sourceApplicationId: null,
          [`reminders.${stage}.state`]: 'claimed',
          [`reminders.${stage}.expiresAt`]: { $lte: now },
        },
        { $set: { [`reminders.${stage}.state`]: 'unknown' } },
      );
    }
  }
}
