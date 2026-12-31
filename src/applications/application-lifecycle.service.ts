import { isLinkedArchivedRequest } from '@/therapy-requests/therapy-request-assignment';
import {
  DeletionJournal,
  retention,
  requireJournal,
} from '@/applications/application-deletion-journal';
import { EventRegistrationService } from '@/events/event-registration.service';
import { applicationRegistrationIdentity } from '@/applications/application-registration';
import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  BeforeApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, mongo, Types } from 'mongoose';
import { randomBytes, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  Application,
  ApplicationDocument,
} from '@/applications/schemas/application.schema';
import { UserContext } from '@/common/user-context/user-context.interface';
import { Role } from '@/roles/enums/roles.enum';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  applicationError,
  ApplicationCommandReceipt,
  ApplicationLifecycleOperation,
  publishedApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import {
  LifecycleCommand,
  PurgeApplicationCommand,
  RemovalAction,
  RemovalPreview,
  RestoreApplicationCommand,
} from '@/applications/dto/application-lifecycle.dto';
import {
  purgeApplicationSchema,
  restoreApplicationSchema,
  trashApplicationSchema,
} from '@/applications/schemas/joi.application-lifecycle.schema';
import { commandDigest } from '@/applications/application-editor';
import {
  LifecycleFacts,
  lifecycleActions,
  lifecycleVersion,
  orderedEffects,
  purgeBlockers,
} from '@/applications/application-lifecycle-policy';
import { inspectApplicationRegistration } from '@/applications/application-registration';
import {
  closeApplicationDeliveries,
  removeApplicationNotificationCopies,
  hasPendingApplicationReplies,
  inspectApplicationDeliveries,
} from '@/applications/application-delivery-lifecycle';

type Row = Application & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};
const processVersionKey = randomBytes(32).toString('hex');
const owner = {
  host: hostname(),
  pid: process.pid,
  instance: randomUUID(),
  startedAt: new Date(Date.now() - process.uptime() * 1000),
};
const active = new Set<string>();
function ownerStopped(op: ApplicationLifecycleOperation) {
  // A new coverage interval cannot authorize replay of a dropped intention.
  if (
    op.action === 'purge' &&
    !(new Date(op.startedAt).getTime() + retention > Date.now())
  )
    return false;
  if (op.uncertain || !op.owner || op.owner.host !== owner.host) return false;
  if (active.has(op.key)) return false;
  if (op.owner.instance === owner.instance) return true;
  if (op.owner.pid === owner.pid) {
    // У старых записей время команды также доказывает прежний процесс.
    // Возраст без совпадения host/PID такого доказательства не даёт.
    const previousStart = op.owner.startedAt ?? op.startedAt;
    return previousStart != null && new Date(previousStart) < owner.startedAt;
  }
  try {
    process.kill(op.owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
const snapshot = (row: Row) => ({
  $expr: {
    $and: [
      'status',
      'editRevision',
      'visibilityRevision',
      'replyRevision',
      'coordinatorRevision',
      'handoff',
      'source',
      'formType',
      'domainId',
      'payload',
      'trash',
      'registrationCancelledAt',
      'initialNotification',
      'purgePristine',
      'lifecycleGeneration',
      'lifecycleReceipts',
    ].map((key) => ({
      $eq: [{ $ifNull: [`$${key}`, null] }, { $literal: row[key] ?? null }],
    })),
  },
});

// Keep equality branches separate so MongoDB can merge the per-key index
// scans in _id order even for a mix of historical strings and ObjectIds.
export function receiptReverseLookupCursor(db: mongo.Db, id: Types.ObjectId) {
  return db
    .collection('applicationeditoroperations')
    .find(
      {
        $or: [id, String(id)].flatMap((value) => [
          { applicationId: value },
          { 'result._id': { $exists: true, $eq: value } },
        ]),
      },
      { projection: { _id: 1, errorCode: 1, action: 1 } },
    )
    .sort({ _id: 1 });
}

export function therapyReverseLookupCursor(
  db: mongo.Db,
  applicationId: Types.ObjectId,
  requestId?: string,
) {
  return db
    .collection('therapyrequests')
    .find(
      {
        $or: [
          { sourceApplicationId: { $exists: true, $eq: applicationId } },
          {
            sourceApplicationId: { $exists: true, $eq: String(applicationId) },
          },
          ...(validateObjectId(requestId)
            ? [{ _id: new Types.ObjectId(requestId) }]
            : []),
        ],
      },
      {
        projection: {
          sourceApplicationId: 1,
          websiteHandoff: 1,
          psychologist: 1,
          accepted: 1,
          acceptancePending: 1,
          clientEntryId: 1,
          status: 1,
          history: 1,
          handoffHistory: 1,
          acceptance: 1,
          legacyHandoffAcceptance: 1,
          assignedAt: 1,
          assignmentRevision: 1,
        },
      },
    )
    .sort({ _id: 1 });
}

export function lifecycleRecoveryCursor(db: mongo.Db) {
  return db
    .collection<Row>('applications')
    .find({
      'lifecycleOperation.key': { $exists: true },
      ...publishedApplication(),
    })
    .sort({ 'lifecycleOperation.startedAt': 1, _id: 1 });
}

@Injectable()
export class ApplicationLifecycleService
  implements
    OnApplicationBootstrap,
    BeforeApplicationShutdown,
    OnApplicationShutdown
{
  private journalInstance?: DeletionJournal;
  private journalSweep?: Promise<void>;
  private readonly recoveries = new Set<Promise<unknown>>();
  private nextSweepAt = 0;
  private get journal() {
    return (this.journalInstance ??= new DeletionJournal(this.db));
  }
  private shutdownStarted = false;
  private readonly logger = new Logger(ApplicationLifecycleService.name);
  private timer?: NodeJS.Timeout;
  private sweep?: Promise<void>;
  private stopping = false;
  private readonly running = new Map<
    string,
    Promise<ApplicationCommandReceipt>
  >();
  constructor(
    @InjectModel(Application.name)
    private readonly applications: Model<ApplicationDocument>,
    private readonly handoffs: ApplicationHandoffService,
    private readonly config: ConfigService,
    private readonly registrations: EventRegistrationService = undefined,
  ) {}
  private get db() {
    return this.applications.db.db;
  }
  private get rows() {
    return this.db.collection<Row>('applications');
  }
  private get secret() {
    return this.config.get<string>('JWT_SECRET') || processVersionKey;
  }
  private async recoverSafely() {
    try {
      await this.recover(false, Date.now() >= this.nextSweepAt);
      if (!this.journalSweep && Date.now() >= this.nextSweepAt) {
        this.nextSweepAt = Date.now() + 30000;
        this.journalSweep = this.resumeDeletions()
          .catch(() => {
            this.logger.warn('Deletion journal requires reconciliation');
          })
          .finally(() => {
            this.journalSweep = undefined;
          });
      }
    } catch (error) {
      this.logger.warn(
        `Lifecycle recovery: ${
          error instanceof Error ? error.name : 'UnknownError'
        }`,
      );
    }
  }
  async onApplicationBootstrap() {
    if (this.shutdownStarted) return;
    this.stopping = false;
    this.sweep = this.recoverSafely();
    await this.sweep;
    this.sweep = undefined;
    if (this.stopping) return;
    this.timer = setInterval(() => {
      if (this.sweep) return;
      this.sweep = this.recoverSafely().finally(() => {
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
    this.stopping = true;
    clearInterval(this.timer);
    await this.sweep;
    await this.journalSweep;
    await Promise.allSettled(this.recoveries);
    await Promise.allSettled(this.running.values());
  }
  assertAdmin(actor: UserContext) {
    if (!actor?.roles?.includes(Role.Admin)) throw new ForbiddenException();
    if (!validateObjectId(actor.userId)) throw new ForbiddenException();
  }
  private id(id: string) {
    const valid = validateObjectId(id);
    if (!valid) applicationError(404, 'application_not_found');
    return new Types.ObjectId(valid);
  }
  private read(id: Types.ObjectId) {
    return this.rows.findOne(
      { _id: id, ...publishedApplication() },
      { readPreference: 'primary' },
    );
  }
  private async facts(row: Row): Promise<LifecycleFacts> {
    try {
      const [registration, deliveries, therapy, operations] = await Promise.all(
        [
          inspectApplicationRegistration(this.db, row),
          inspectApplicationDeliveries(this.db, row._id),
          therapyReverseLookupCursor(
            this.db,
            row._id,
            row.handoff?.requestId,
          ).toArray(),
          receiptReverseLookupCursor(this.db, row._id).toArray(),
        ],
      );
      const linked = therapy.find(
        (r) => String(r._id) === row.handoff?.requestId,
      );
      const inconsistentHandoff = !!(row.handoff?.requestId
        ? !linked ||
          String(linked.sourceApplicationId) !== String(row._id) ||
          linked.websiteHandoff?.revision !== row.handoff.revision ||
          linked.websiteHandoff?.state !== row.handoff.state ||
          (row.handoff.psychologistId &&
            String(linked.psychologist) !== row.handoff.psychologistId) ||
          (linked.accepted === true) !== (row.handoff.state === 'accepted') ||
          (row.handoff.state !== 'accepted' &&
            (linked.clientEntryId ||
              (linked.status === 'archived' &&
                !(
                  isLinkedArchivedRequest(linked) &&
                  !linked.psychologist &&
                  !linked.assignedAt &&
                  ['revoked', 'needs_psychologist'].includes(row.handoff.state)
                )))) ||
          linked.acceptancePending ||
          therapy.some((r) => String(r._id) !== row.handoff.requestId)
        : therapy.length);
      return {
        registration,
        deliveries,
        inconsistentHandoff,
        dependencies: therapy.length > 0,
        history: operations.length > 0,
        reverseVersion: commandDigest({
          therapy,
          operations,
        }),
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      applicationError(503, 'application_dependency_unavailable');
    }
  }
  private async inspect(row: Row, ownKey?: string) {
    const facts = await this.facts(row);
    return {
      facts,
      version: lifecycleVersion(row, facts, this.secret),
      actions: lifecycleActions(row, facts, ownKey),
    };
  }
  async preview(id: string, actor: UserContext): Promise<RemovalPreview> {
    this.assertAdmin(actor);
    const row = await this.read(this.id(id));
    if (!row) {
      if (
        await this.rows.findOne(
          { _id: this.id(id) },
          { projection: { _id: 1 } },
        )
      )
        applicationError(409, 'application_busy');
      return { applicationId: id, state: 'absent', actions: [] };
    }
    const preview = await this.inspect(row);
    const purge = preview.actions.find((a) => a.action === 'purge');
    if (purge?.allowed && !(await this.journal.available())) {
      purge.allowed = false;
      purge.reasons.push('journal_unavailable');
    }
    return {
      applicationId: String(row._id),
      state: row.trash ? 'trash' : 'inbox',
      version: preview.version,
      actions: preview.actions,
      reconciliations: preview.facts.deliveries.reconciliations,
    };
  }
  private selectAction(
    actions: RemovalAction[],
    action: string,
    registration?: string,
  ) {
    const selected = actions.find(
      (a) =>
        a.action === action &&
        (a.action !== 'restore' || a.registration === registration),
    );
    if (!selected) applicationError(409, 'application_version_conflict');
    return selected;
  }
  private assertAllowed(action: RemovalAction) {
    if (action.allowed) return;
    const reasons = action.reasons;
    if (reasons.includes('reply_pending'))
      applicationError(409, 'application_reply_pending');
    if (reasons.includes('delivery_unresolved'))
      applicationError(409, 'application_delivery_unresolved');
    if (
      reasons.includes('operation_pending') ||
      reasons.includes('write_attempt_present')
    )
      applicationError(409, 'application_busy');
    if (reasons.includes('dependency_present') || action.action === 'purge')
      applicationError(409, 'application_removal_forbidden');
    if (reasons.includes('registration_unavailable'))
      applicationError(409, 'application_registration_unavailable');
    applicationError(409, 'application_version_conflict');
  }
  private receipt(
    row: Row,
    operation: ApplicationLifecycleOperation,
    state: 'pending' | 'completed',
  ): ApplicationCommandReceipt {
    return {
      applicationId: String(row._id),
      operationId: operation.operationId,
      action: operation.action,
      state,
    };
  }
  async command(
    id: string,
    action: 'trash' | 'restore' | 'purge',
    command:
      | LifecycleCommand
      | RestoreApplicationCommand
      | PurgeApplicationCommand,
    actor: UserContext,
  ): Promise<ApplicationCommandReceipt> {
    this.assertAdmin(actor);
    const objectId = this.id(id);
    const schema =
      action === 'trash'
        ? trashApplicationSchema
        : action === 'restore'
        ? restoreApplicationSchema
        : purgeApplicationSchema;
    if (schema.validate(command).error)
      applicationError(400, 'application_command_invalid');
    const key = commandDigest([
      actor.userId,
      String(objectId),
      command.operationId,
    ]);
    const fingerprint = commandDigest({
      id: String(objectId),
      actor: actor.userId,
      action,
      command,
    });
    const row = await this.read(objectId);
    if (!row) applicationError(404, 'application_not_found');
    const previous = row.lifecycleReceipts?.find((r) => r.key === key);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        applicationError(409, 'application_operation_conflict');
      if (previous.state === 'rejected')
        applicationError(409, String(previous.code));
      return {
        applicationId: String(objectId),
        operationId: command.operationId,
        action,
        state: 'completed',
      };
    }
    if (row.lifecycleOperation?.key === key) {
      if (row.lifecycleOperation.fingerprint !== fingerprint)
        applicationError(409, 'application_operation_conflict');
      return this.httpResult(row);
    }
    if (action === 'purge' && purgeBlockers(row).length)
      applicationError(409, 'application_removal_forbidden');
    const checked = await this.inspect(row);
    const selected = this.selectAction(
      checked.actions,
      action,
      (command as RestoreApplicationCommand).registration,
    );
    this.assertAllowed(selected);
    if (checked.version !== command.expectedVersion)
      applicationError(409, 'application_version_conflict');
    if (
      commandDigest(orderedEffects(selected.effects)) !==
      commandDigest(orderedEffects(command.confirmedEffects))
    )
      applicationError(409, 'application_effects_changed');
    if (action === 'purge' && !(await this.journal.available()))
      applicationError(503, 'application_journal_unavailable', false);
    const user = await this.db
      .collection('users')
      .findOne(
        { _id: new Types.ObjectId(actor.userId) },
        { projection: { name: 1 } },
      );
    const operation: ApplicationLifecycleOperation = {
      key,
      fingerprint,
      actorId: actor.userId,
      actorName:
        typeof user?.name === 'string' && user.name.trim()
          ? user.name
          : 'Администратор',
      operationId: command.operationId,
      generation: (row.lifecycleGeneration ?? 0) + 1,
      action,
      phase: 'reserved',
      startedAt: new Date(),
      expectedVersion: command.expectedVersion,
      owner,
      effects: selected.effects,
      handoff: row.handoff,
      ...(action === 'purge'
        ? { reason: (command as PurgeApplicationCommand).reason }
        : {}),
      ...(action === 'restore'
        ? { registration: (command as RestoreApplicationCommand).registration }
        : {}),
    };
    const registration = applicationRegistrationIdentity(row);
    // Guard the reservation until its Event marker has been released. Only
    // the caller that acquired this guard may remove it.
    if (active.has(key)) applicationError(409, 'application_busy');
    active.add(key);
    let reserved: Row;
    try {
      reserved = registration.registration
        ? ((await this.registrations.reserveLifecycle(
            row,
            operation,
            { ...unownedApplication(), ...snapshot(row) },
            checked.facts.registration,
          )) as Row)
        : await this.rows.findOneAndUpdate(
            {
              _id: objectId,
              ...publishedApplication(),
              ...unownedApplication(),
              ...snapshot(row),
            },
            {
              $set: {
                lifecycleOperation: operation,
                lifecycleGeneration: operation.generation,
              },
            },
            { returnDocument: 'after' },
          );
    } finally {
      active.delete(key);
    }
    if (!reserved) applicationError(409, 'application_busy');
    // finish() takes ownership synchronously, before the next await.
    return this.httpResult(reserved);
  }
  private async httpResult(row: Row) {
    const work = this.finish(row);
    const operation = row.lifecycleOperation;
    if (operation.action !== 'purge') return work;
    // The reservation is durable. Never cancel or retry an accepted deletion
    // just because the encrypted archive takes longer than the HTTP budget.
    let timer: NodeJS.Timeout;
    try {
      return await Promise.race([
        work,
        new Promise<ApplicationCommandReceipt>((resolve) => {
          timer = setTimeout(
            () => resolve(this.receipt(row, operation, 'pending')),
            4000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private fence(row: Row, operation: ApplicationLifecycleOperation) {
    return {
      _id: row._id,
      'lifecycleOperation.key': operation.key,
      'lifecycleOperation.generation': operation.generation,
      'lifecycleOperation.phase': operation.phase,
      'lifecycleOperation.owner.instance': operation.owner.instance,
      'lifecycleOperation.fingerprint': operation.fingerprint,
    };
  }
  private async phase(
    row: Row,
    operation: ApplicationLifecycleOperation,
    phase: ApplicationLifecycleOperation['phase'],
  ) {
    await this.rows.updateOne(this.fence(row, operation), {
      $set: { 'lifecycleOperation.phase': phase },
    });
  }
  private async reject(
    row: Row,
    op: ApplicationLifecycleOperation,
    code: string,
  ) {
    await this.rows.updateOne(this.fence(row, op), {
      $push: {
        lifecycleReceipts: {
          key: op.key,
          fingerprint: op.fingerprint,
          action: op.action,
          operationId: op.operationId,
          actorId: op.actorId,
          state: 'rejected',
          code,
        },
      },
      $unset: { lifecycleOperation: '' },
    });
  }
  private async finish(row: Row): Promise<ApplicationCommandReceipt> {
    let operation = row.lifecycleOperation;
    const running = this.running.get(operation.key);
    if (running) return running;
    if (!ownerStopped(operation))
      return this.receipt(row, operation, 'pending');
    active.add(operation.key);
    if (operation.owner.instance !== owner.instance) {
      const next = {
        ...operation,
        owner,
        generation: operation.generation + 1,
      };
      try {
        const claimed = await this.rows.updateOne(this.fence(row, operation), {
          $set: {
            lifecycleOperation: next,
            lifecycleGeneration: next.generation,
          },
        });
        if (!claimed.matchedCount) {
          active.delete(operation.key);
          return this.receipt(row, operation, 'pending');
        }
        operation = next;
      } catch (error) {
        active.delete(operation.key);
        throw error;
      }
    }
    const promise = this.advance(row._id, operation).finally(() => {
      this.running.delete(operation.key);
      active.delete(operation.key);
    });
    this.running.set(operation.key, promise);
    return promise;
  }
  private async advance(
    id: Types.ObjectId,
    original: ApplicationLifecycleOperation,
  ): Promise<ApplicationCommandReceipt> {
    for (let step = 0; step < 8; step++) {
      const row = await this.read(id);
      if (!row) applicationError(404, 'application_not_found');
      const receipt = row.lifecycleReceipts?.find(
        (r) => r.key === original.key,
      );
      if (receipt?.state === 'rejected')
        applicationError(409, String(receipt.code));
      if (receipt?.state === 'completed')
        return this.receipt(row, original, 'completed');
      const op = row.lifecycleOperation;
      if (op?.key !== original.key || op.generation !== original.generation)
        applicationError(409, 'application_busy');
      try {
        if (op.phase === 'reserved') {
          const check = await this.inspect(row, op.key);
          const selected = this.selectAction(
            check.actions,
            op.action,
            op.registration,
          );
          this.assertAllowed(selected);
          if (check.version !== op.expectedVersion)
            applicationError(409, 'application_version_conflict');
          if (commandDigest(selected.effects) !== commandDigest(op.effects))
            applicationError(409, 'application_effects_changed');
          // Last primary read before admission. Later replies wait for this admitted command.
          if (await hasPendingApplicationReplies(this.db, id))
            applicationError(409, 'application_reply_pending');
          await this.phase(row, op, 'admitted');
        } else if (op.action === 'purge') {
          if (await this.advancePurge(row, op))
            return this.receipt(row, op, 'completed');
        } else if (op.phase === 'admitted' && op.action === 'trash') {
          await closeApplicationDeliveries(this.db, id, op.key, op.generation);
          await this.phase(row, op, 'issues_closed');
        } else if (op.phase === 'issues_closed') {
          await this.handoffs.applyLifecycleTrash(String(id), op);
          await this.phase(row, op, 'dependencies_applied');
        } else if (
          op.phase === 'dependencies_applied' ||
          (op.phase === 'admitted' && op.action === 'restore')
        ) {
          await this.applyVisibility(row, op);
        } else if (op.phase === 'visibility_applied') {
          await this.rows.updateOne(this.fence(row, op), {
            $push: {
              lifecycleReceipts: {
                key: op.key,
                fingerprint: op.fingerprint,
                operationId: op.operationId,
                actorId: op.actorId,
                action: op.action,
                state: 'completed',
                effects: op.effects,
              },
            },
            $unset: { lifecycleOperation: '' },
          });
        }
      } catch (error) {
        const code =
          error instanceof HttpException
            ? (error.getResponse() as { code?: string })?.code
            : undefined;
        // Before admission there are no business effects to reconcile. A
        // retryable collision must not create permanent history or reuse the
        // generation of this attempt. Never release another owner's fence.
        if (op.phase === 'reserved' && code === 'application_busy') {
          await this.rows.updateOne(
            {
              ...this.fence(row, op),
              'lifecycleOperation.uncertain': { $ne: true },
            },
            { $unset: { lifecycleOperation: '' } },
          );
          throw error;
        }
        if (
          (op.phase === 'reserved' && code && error.getStatus() < 500) ||
          (op.action === 'restore' &&
            op.phase === 'admitted' &&
            code === 'application_registration_unavailable')
        ) {
          await this.reject(row, op, code);
          throw error;
        }
        if (
          error instanceof mongo.MongoNetworkError ||
          error instanceof mongo.MongoOperationTimeoutError
        ) {
          await this.rows.updateOne(
            {
              _id: row._id,
              'lifecycleOperation.key': op.key,
              'lifecycleOperation.generation': op.generation,
            },
            { $set: { 'lifecycleOperation.uncertain': true } },
          );
        }
        this.logger.warn(
          `Lifecycle ${op.phase}: ${
            error instanceof Error ? error.name : 'UnknownError'
          }`,
        );
        return this.receipt(row, op, 'pending');
      }
    }
    return {
      operationId: original.operationId,
      applicationId: String(id),
      action: original.action,
      state: 'pending',
    };
  }
  private async advancePurge(row: Row, op: ApplicationLifecycleOperation) {
    // Old operations without a recorded reason require operator investigation.
    requireJournal(
      op.reason &&
        op.key === commandDigest([op.actorId, String(row._id), op.operationId]),
    );
    const intent = {
      applicationId: String(row._id),
      actorId: op.actorId,
      key: op.key,
      reason: op.reason,
    };
    const check = await this.inspect(row, op.key);
    const action = this.selectAction(check.actions, 'purge');
    // Admitted can also mean we crashed just after writing pending.
    // Only release an untouched reservation after checking both copies.
    if (
      !action.allowed &&
      op.phase === 'admitted' &&
      !op.uncertain &&
      !(await this.journal.read()).entries.some(
        (e) => e.applicationId === intent.applicationId || e.key === intent.key,
      )
    ) {
      await this.reject(row, op, 'application_removal_forbidden');
      return false;
    }
    this.assertAllowed(action);
    if (op.phase === 'admitted') {
      await this.journal.transition(intent, 'pending');
      await closeApplicationDeliveries(this.db, row._id, op.key, op.generation);
      await this.phase(row, op, 'issues_closed');
      return false;
    }
    if (op.phase === 'issues_closed') {
      await this.journal.ensure(intent, 'pending');
      await removeApplicationNotificationCopies(
        this.db,
        row._id,
        op.key,
        op.generation,
      );
      await this.phase(row, op, 'copies_removed');
      return false;
    }
    if (
      check.facts.deliveries.creationCopies ||
      check.facts.deliveries.serviceIssues
    )
      applicationError(409, 'application_removal_forbidden');
    if (op.phase === 'copies_removed') {
      await this.phase(row, op, 'absence_verified');
      return false;
    }
    if (op.phase !== 'absence_verified')
      applicationError(409, 'application_busy');
    await this.journal.transition(intent, 'ready');
    // The off-host acknowledgement may have taken time. Re-read under the
    // same owner and reject a new dependency or a changed generation.
    const current = await this.rows.findOne({
      ...this.fence(row, op),
      ...snapshot(row),
      lifecycleGeneration: op.generation,
    });
    requireJournal(current);
    const fresh = await this.inspect(current, op.key);
    this.assertAllowed(this.selectAction(fresh.actions, 'purge'));
    requireJournal(
      !fresh.facts.deliveries.creationCopies &&
        !fresh.facts.deliveries.serviceIssues,
    );
    const free = unownedApplication();
    delete free.lifecycleOperation;
    const result = await this.rows.deleteOne({
      ...this.fence(row, op),
      ...publishedApplication(),
      ...free,
      ...snapshot(row),
      'lifecycleOperation.action': 'purge',
      'lifecycleOperation.actorId': op.actorId,
      'lifecycleOperation.reason': op.reason,
      purgePristine: true,
      'lifecycleOperation.uncertain': { $ne: true },
      lifecycleGeneration: op.generation,
      creationProtocolVersion: 1,
      trash: null,
      assignedTo: null,
      notes: row.notes,
      visibilityHistory: row.visibilityHistory ?? null,
      clarifiedContact: null,
      clarifiedTelegramUsername: null,
      telegramUsernameOverride: null,
      coordinatorNotice: null,
      registrationCancelledAt: null,
      formType: row.formType,
      payload: row.payload,
    });
    if (result.deletedCount !== 1) return false;
    await this.journal.transition(intent, 'confirmed');
    return true;
  }
  private async applyVisibility(row: Row, op: ApplicationLifecycleOperation) {
    const update: mongo.UpdateFilter<Application> = {
      $set: {
        'lifecycleOperation.phase': 'visibility_applied',
        updatedAt: op.startedAt,
        ...(op.action === 'trash'
          ? {
              trash: {
                at: op.startedAt,
                actorId: op.actorId,
                operationId: op.operationId,
              },
            }
          : {}),
      },
      $inc: { visibilityRevision: 1 },
      $push: {
        visibilityHistory: {
          action: op.action,
          at: op.startedAt,
          by: op.actorName,
          operationId: op.operationId,
        },
      },
      ...(op.action === 'restore' ? { $unset: { trash: '' } } : {}),
    };
    if (applicationRegistrationIdentity(row).registration)
      await this.registrations.visibility(row, op, update);
    else await this.rows.updateOne(this.fence(row, op), update);
  }
  private async resumeDeletions() {
    const pending = await this.journal.maintenance();
    for (const entry of pending) {
      if (active.has(entry.key)) continue;
      if (Date.now() - entry.startedAt > 300000)
        this.logger.warn('Delayed deletion requires reconciliation');
      const id = this.id(entry.applicationId);
      const parent = await this.rows.findOne({ _id: id });
      if (parent) {
        const op = parent.lifecycleOperation;
        if (
          op?.action !== 'purge' ||
          op.key !== entry.key ||
          op.actorId !== entry.actorId ||
          op.reason !== entry.reason
        )
          this.logger.warn('Journal reservation mismatch');
        continue;
      }
      if (entry.phase !== 'ready') {
        this.logger.warn('Missing parent before deletion readiness');
        continue;
      }
      const [deliveries, therapy, receipt] = await Promise.all([
        inspectApplicationDeliveries(this.db, id),
        therapyReverseLookupCursor(this.db, id).hasNext(),
        receiptReverseLookupCursor(this.db, id).hasNext(),
      ]);
      if (
        therapy ||
        receipt ||
        deliveries.history ||
        deliveries.ambiguous ||
        deliveries.creationCopies ||
        deliveries.serviceIssues ||
        deliveries.unresolvedNotices ||
        deliveries.reconciliations.length ||
        (await this.rows.findOne({ _id: id }))
      ) {
        this.logger.warn('Unresolved deletion dependencies');
        continue;
      }
      await this.journal.transition(entry, 'confirmed', true);
    }
  }
  async recover(waitForJournal = true, retryPurge = true) {
    const cursor = lifecycleRecoveryCursor(this.db);
    try {
      for await (const row of cursor) {
        try {
          if (!waitForJournal && row.lifecycleOperation.action === 'purge') {
            if (retryPurge && !active.has(row.lifecycleOperation.key)) {
              const task = this.finish(row)
                .catch(() => this.logger.warn('Deletion recovery deferred'))
                .finally(() => this.recoveries.delete(task));
              this.recoveries.add(task);
            }
          } else await this.finish(row);
        } catch (error) {
          this.logger.warn(
            `Lifecycle recovery item: ${
              error instanceof Error ? error.name : 'UnknownError'
            }`,
          );
        }
      }
    } finally {
      await cursor.close();
    }
    if (waitForJournal) await this.resumeDeletions();
  }
}
