import {
  BadRequestException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  BeforeApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { isDeepStrictEqual } from 'node:util';
import { RegistrationConnection } from '@/events/registration-connection';
import {
  activeRegistrations,
  registrationEnded,
  registrationOwner,
  registrationOwnerStopped,
  RegistrationOperation,
  newRegistrationKey,
  ownerFromRegistrationKey,
} from '@/events/registration-operation';
import {
  applicationError,
  publishedApplication,
} from '@/applications/application-inbox-policy';
import {
  applicationRegistrationIdentity,
  applicationRegistrationFacts,
  ApplicationRegistrationFacts,
  countApplicationRegistrations,
} from '@/applications/application-registration';
import { commandDigest } from '@/applications/application-editor';
import { ApplicationLifecycleOperation } from '@/applications/application-inbox-policy';
import {
  getEventNextTransitionAt,
  getRegistrationAvailability,
} from '@/events/utils/event-policy';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import {
  Application,
  ApplicationDocument,
} from '@/applications/schemas/application.schema';

const options = { timestamps: false, maxTimeMS: 4000 };
type BeforeWrite = <T>(prepare: () => Promise<T>) => Promise<T>;
export interface RegistrationLease {
  key: string;
  generation: number;
  applicationId: string;
}
@Injectable()
export class EventRegistrationService
  implements
    OnApplicationBootstrap,
    OnApplicationShutdown,
    BeforeApplicationShutdown
{
  private shutdownStarted = false;
  private readonly logger = new Logger(EventRegistrationService.name);
  private timer?: NodeJS.Timeout;
  private sweep?: Promise<void>;
  private stopping = false;
  private readonly stopped = new Map<string, number>();
  private conflicts = 0;
  private dependencyFailures = 0;
  constructor(readonly store: RegistrationConnection) {}
  async onApplicationBootstrap() {
    if (this.shutdownStarted) return;
    this.stopping = false;
    this.sweep = this.store.assertReady().then(async () => {
      if (this.stopping) return;
      try {
        await this.recover();
      } catch (error) {
        this.logger.warn(`Event recovery: ${(error as Error).name}`);
      }
    });
    try {
      await this.sweep;
    } finally {
      this.sweep = undefined;
    }
    if (this.stopping) return;
    this.timer = setInterval(() => {
      if (!this.sweep)
        this.sweep = this.recover()
          .catch((error: Error) =>
            this.logger.warn(`Event recovery: ${error.name}`),
          )
          .finally(() => {
            this.sweep = undefined;
          });
    }, 5000);
    this.timer.unref();
  }
  async beforeApplicationShutdown() {
    this.shutdownStarted = true;
    await this.onApplicationShutdown();
  }
  async onApplicationShutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.sweep;
  }
  private id(id: string) {
    const valid = validateObjectId(id);
    if (!valid) applicationError(400, 'application_command_invalid');
    return valid;
  }
  private fence(id: string, op: RegistrationOperation) {
    return {
      _id: id,
      'registrationOperation.key': op.key,
      'registrationOperation.generation': op.generation,
      'registrationOperation.phase': op.phase,
    };
  }
  async run<T>(
    ids: string[],
    applicationId: string,
    kind: RegistrationOperation['kind'],
    work: (lease: RegistrationLease, beforeWrite: BeforeWrite) => Promise<T>,
    intake = false,
    bumpRevision = true,
    applicationOperation?: RegistrationOperation['applicationOperation'],
  ): Promise<T> {
    await this.store.assertReady();
    const key = newRegistrationKey();
    const acquired: Array<{ id: string; op: RegistrationOperation }> = [];
    activeRegistrations.add(key);
    let safe = false;
    // Only wrap reads and validation before the first dependent write. A
    // timeout there cannot leave an Application write in flight. Once a claim
    // or insert starts, errors must retain the fence for recovery as usual.
    const beforeWrite: BeforeWrite = async (prepare) => {
      try {
        return await prepare();
      } catch (error) {
        safe = true;
        throw error;
      }
    };
    try {
      const until = Date.now() + (intake ? 500 : 0);
      for (const id of [...new Set(ids.map((id) => this.id(id)))].sort()) {
        for (;;) {
          const event = await beforeWrite(() =>
            this.store.events
              .findOne({ _id: id })
              .select('+registrationOperation +registrationRevision')
              .maxTimeMS(4000)
              .lean()
              .exec(),
          );
          if (!event) break; // Cancellation can finish after Event deletion.
          const op: RegistrationOperation = {
            key,
            generation: (event.registrationRevision ?? 0) + 1,
            phase: 'acquired',
            owner: registrationOwner,
            startedAt: new Date(),
            applicationId,
            kind,
            ...(applicationOperation ? { applicationOperation } : {}),
          };
          const result = await this.store.events
            .updateOne(
              {
                _id: id,
                registrationOperation: null,
                registrationRevision: event.registrationRevision ?? null,
              },
              { $set: { registrationOperation: op } },
              options,
            )
            .exec();
          if (result.matchedCount) {
            acquired.push({ id, op });
            break;
          }
          if (Date.now() >= until) {
            safe = true;
            if (intake) throw new ServiceUnavailableException();
            applicationError(409, 'application_busy');
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      for (const item of acquired) {
        const result = await this.store.events
          .updateOne(
            this.fence(item.id, item.op),
            { $set: { 'registrationOperation.phase': 'writing' } },
            options,
          )
          .exec();
        if (!result.matchedCount) applicationError(409, 'application_busy');
        item.op.phase = 'writing';
      }
      const lease = { key, generation: 1, applicationId };
      const result = await work(lease, beforeWrite);
      safe = true;
      return result;
    } catch (error) {
      if ((error as { status?: number }).status === 409) this.conflicts++;
      else if (!(error instanceof BadRequestException))
        this.dependencyFailures++;
      // Domain refusals are also definitive after a write was attempted.
      if (
        error instanceof BadRequestException ||
        (error as { status?: number }).status === 409
      )
        safe = true;
      throw error;
    } finally {
      if (safe) {
        try {
          for (const { id, op } of acquired)
            await this.store.events
              .updateOne(
                this.fence(id, op),
                {
                  $unset: { registrationOperation: 1 },
                  ...(bumpRevision
                    ? { $inc: { registrationRevision: 1 } }
                    : {}),
                },
                options,
              )
              .exec();
        } catch (error) {
          // A confirmed publication remains successful. Recovery owns uncertain release.
          this.dependencyFailures++;
          this.logger.warn(`Event release: ${(error as Error).name}`);
        }
      }
      if (!acquired.length) {
        try {
          await this.store.applications
            .updateOne(
              { _id: applicationId, 'registrationWrite.key': key },
              {
                $unset: { registrationWrite: 1 },
                $inc: { registrationGeneration: 1 },
              },
              options,
            )
            .exec();
        } catch (error) {
          this.dependencyFailures++;
          this.logger.warn(
            `Application registration release: ${(error as Error).name}`,
          );
        }
      }
      registrationEnded.set(key, Date.now());
      activeRegistrations.delete(key);
    }
  }
  async availability(eventId: string, domainId: string, restore: boolean) {
    const id = this.id(eventId);
    const event = await this.store.events
      .findOne({ _id: id })
      .maxTimeMS(4000)
      .lean()
      .exec();
    const count = await countApplicationRegistrations(
      this.store.applications,
      id,
    );
    const now = new Date();
    const availability =
      event && String(event.domainId) === String(domainId)
        ? getRegistrationAvailability({
            event: event as any,
            registeredCount: count,
            now,
          })
        : 'closed';
    if (availability === 'closed' || (restore && availability !== 'open')) {
      if (restore)
        applicationError(409, 'application_registration_unavailable');
      throw new BadRequestException('Event registration is closed');
    }
    const transition = getEventNextTransitionAt(event as any, now);
    if (restore && !transition)
      applicationError(409, 'application_registration_unavailable');
    return transition ? new Date(transition) : undefined;
  }
  async publish(
    input: Record<string, unknown>,
    eventId?: string,
  ): Promise<ApplicationDocument> {
    const id = new Types.ObjectId();
    const publish = async (
      lease: RegistrationLease,
      beforeWrite: BeforeWrite,
    ) => {
      const { value, now } = await beforeWrite(async () => {
        if (eventId)
          await this.availability(eventId, String(input.domainId), false);
        const now = new Date();
        const document = new this.store.applications({
          ...input,
          _id: id,
          __v: 0,
          createdAt: now,
          updatedAt: now,
        });
        await document.validate();
        return { value: document.toObject({ flattenMaps: true }), now };
      });
      const pending = {
        key: lease.key,
        generation: lease.generation,
        startedAt: now,
      };
      const rows = this.store.connection.db.collection('applications');
      await rows.insertOne(
        { _id: id, intakePending: pending },
        { maxTimeMS: 4000 },
      );
      const result = await rows.findOneAndReplace(
        {
          _id: id,
          'intakePending.key': lease.key,
          'intakePending.generation': lease.generation,
        },
        value,
        { returnDocument: 'after', maxTimeMS: 4000 },
      );
      if (!result) throw new ServiceUnavailableException();
      return this.store.applications.hydrate(result);
    };
    return this.run(
      eventId ? [eventId] : [],
      String(id),
      'intake',
      publish,
      true,
    );
  }
  /** Acquired after Events, immediately before the dependent Application write. */
  async claimApplication(
    id: string,
    lease: RegistrationLease,
    filter: Record<string, unknown>,
    beforeWrite: BeforeWrite,
  ) {
    const current = await beforeWrite(() =>
      this.store.applications
        .findOne({
          _id: this.id(id),
          ...publishedApplication(),
          ...filter,
          registrationWrite: null,
        })
        .select('registrationGeneration')
        .maxTimeMS(4000)
        .lean()
        .exec(),
    );
    if (!current) applicationError(409, 'application_busy');
    lease.generation = (current.registrationGeneration ?? 0) + 1;
    const row = await this.store.applications
      .findOneAndUpdate(
        {
          _id: this.id(id),
          ...publishedApplication(),
          ...filter,
          registrationWrite: null,
          registrationGeneration: current.registrationGeneration ?? null,
        },
        {
          $set: { registrationWrite: lease },
          $inc: { registrationGeneration: 1 },
        },
        { ...options, new: true },
      )
      .lean()
      .exec();
    if (!row) applicationError(409, 'application_busy');
  }
  applicationFence(lease: RegistrationLease) {
    return {
      'registrationWrite.key': lease.key,
      'registrationWrite.generation': lease.generation,
    };
  }
  async inspect(row: Application) {
    const { eventId } = applicationRegistrationIdentity(row);
    const event = eventId
      ? await this.store.events
          .findOne({ _id: eventId })
          .select('+registrationOperation +registrationRevision')
          .maxTimeMS(4000)
          .lean()
          .exec()
      : null;
    const count = eventId
      ? await countApplicationRegistrations(this.store.applications, eventId)
      : 0;
    return applicationRegistrationFacts(row, event, count);
  }
  async reserveLifecycle(
    row: Application & { _id: Types.ObjectId },
    op: ApplicationLifecycleOperation,
    filter: Record<string, unknown>,
    facts: ApplicationRegistrationFacts,
  ) {
    const identity = applicationRegistrationIdentity(row);
    const semantic = (value: ApplicationRegistrationFacts) => ({
      ...value,
      eventFacts: value.eventFacts && {
        ...value.eventFacts,
        registrationOperation: undefined,
      },
    });
    return this.run(
      identity.eventId ? [identity.eventId] : [],
      String(row._id),
      'visibility',
      async (lease, beforeWrite) => {
        if (
          commandDigest(
            semantic(await beforeWrite(() => this.inspect(row))),
          ) !== commandDigest(semantic(facts))
        )
          applicationError(409, 'application_version_conflict');
        await this.claimApplication(
          String(row._id),
          lease,
          filter,
          beforeWrite,
        );
        const reserved = await this.store.applications
          .findOneAndUpdate(
            {
              ...filter,
              _id: row._id,
              registrationWrite: lease,
              ...this.applicationFence(lease),
            },
            {
              $set: {
                lifecycleOperation: op,
                lifecycleGeneration: op.generation,
              },
              $unset: { registrationWrite: 1 },
            },
            { ...options, new: true },
          )
          .lean()
          .exec();
        if (!reserved) {
          await this.store.applications
            .updateOne(
              { _id: row._id, ...this.applicationFence(lease) },
              { $unset: { registrationWrite: 1 } },
              options,
            )
            .exec();
          applicationError(409, 'application_busy');
        }
        return reserved;
      },
      false,
      false,
      { key: op.key, generation: op.generation, phase: op.phase },
    );
  }
  async edit(
    row: Application & { _id: Types.ObjectId },
    effective: Application,
    filter: Record<string, unknown>,
    update: Record<string, any>,
    reserve = false,
  ) {
    const before = applicationRegistrationIdentity(row),
      after = applicationRegistrationIdentity(effective);
    if (before.ambiguous || after.ambiguous) {
      const context = (value: Application) => ({
        formType: value.formType,
        domainId: value.domainId,
        source: value.source,
        eventId: value.payload?.eventId,
        registrationCancelledAt: value.registrationCancelledAt,
      });
      if (
        !isDeepStrictEqual(context(row), context(effective)) ||
        update.$set?.source !== undefined ||
        update.$unset?.source !== undefined
      )
        applicationError(409, 'application_registration_unavailable');
      // Заметка и рабочий статус не меняют участие с неоднозначной связью.
      return this.store.applications
        .findOneAndUpdate({ ...filter, registrationWrite: null }, update, {
          ...options,
          timestamps: !reserve,
          new: true,
        })
        .lean()
        .exec();
    }
    const ids = [before.eventId, after.eventId].filter(Boolean);
    return this.run(
      ids,
      String(row._id),
      'edit',
      async (lease, beforeWrite) => {
        if (
          after.eventId &&
          (!before.registration ||
            before.eventId !== after.eventId ||
            (after.countedSource && !before.countedSource))
        )
          await beforeWrite(() =>
            this.availability(after.eventId, String(effective.domainId), false),
          );
        await this.claimApplication(
          String(row._id),
          lease,
          filter,
          beforeWrite,
        );
        return this.store.applications
          .findOneAndUpdate(
            { _id: row._id, ...this.applicationFence(lease) },
            { ...update, $unset: { ...update.$unset, registrationWrite: 1 } },
            { ...options, timestamps: !reserve, new: true },
          )
          .lean()
          .exec();
      },
      false,
      !reserve,
    );
  }
  async visibility(
    row: Application & { _id: Types.ObjectId },
    op: ApplicationLifecycleOperation,
    update: Record<string, any>,
  ) {
    const identity = applicationRegistrationIdentity(row);
    if (identity.ambiguous)
      applicationError(409, 'application_registration_unavailable');
    return this.run(
      identity.eventId ? [identity.eventId] : [],
      String(row._id),
      'visibility',
      async (lease, beforeWrite) => {
        const filter = {
          'lifecycleOperation.key': op.key,
          'lifecycleOperation.generation': op.generation,
          'lifecycleOperation.phase': op.phase,
        };
        await this.claimApplication(
          String(row._id),
          lease,
          filter,
          beforeWrite,
        );
        try {
          for (let retry = 0; retry < 5; retry++) {
            const restore =
              op.action === 'restore' && op.registration === 'restore';
            if (
              restore &&
              (!identity.countedSource || !row.registrationCancelledAt)
            )
              applicationError(409, 'application_registration_unavailable');
            const cutoff = restore
              ? await this.availability(
                  identity.eventId,
                  String(row.domainId),
                  true,
                )
              : undefined;
            const result = await this.store.applications
              .updateOne(
                {
                  _id: row._id,
                  ...filter,
                  ...this.applicationFence(lease),
                  ...(cutoff ? { $expr: { $lt: ['$$NOW', cutoff] } } : {}),
                },
                {
                  ...update,
                  $set: {
                    ...update.$set,
                    ...(op.action === 'trash' &&
                    identity.registration &&
                    !row.registrationCancelledAt
                      ? { registrationCancelledAt: op.startedAt }
                      : {}),
                  },
                  $unset: {
                    ...update.$unset,
                    registrationWrite: 1,
                    ...(restore ? { registrationCancelledAt: 1 } : {}),
                  },
                },
                options,
              )
              .exec();
            if (result.matchedCount) return;
            // A technical transition (e.g. startAt) requires a fresh policy boundary.
            const current = await this.store.applications
              .findOne({
                _id: row._id,
                ...filter,
                ...this.applicationFence(lease),
              })
              .maxTimeMS(4000)
              .lean()
              .exec();
            if (!current) applicationError(409, 'application_busy');
          }
          applicationError(409, 'application_busy');
        } catch (error) {
          if ((error as { status?: number }).status === 409)
            await this.store.applications
              .updateOne(
                { _id: row._id, ...this.applicationFence(lease) },
                { $unset: { registrationWrite: 1 } },
                options,
              )
              .exec();
          throw error;
        }
      },
      false,
      true,
      { key: op.key, generation: op.generation, phase: op.phase },
    );
  }
  private stoppedLongEnough(op: RegistrationOperation) {
    if (!registrationOwnerStopped(op)) {
      this.stopped.delete(op.key);
      return false;
    }
    const at =
      registrationEnded.get(op.key) ?? this.stopped.get(op.key) ?? Date.now();
    this.stopped.set(op.key, at);
    return Date.now() - at >= 5000;
  }
  async diagnostics() {
    const [events, pendingIntakes, phases] = await Promise.all([
      this.store.events
        .aggregate([
          { $match: { registrationOperation: { $exists: true, $ne: null } } },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              oldest: { $min: '$registrationOperation.startedAt' },
            },
          },
        ])
        .option({ maxTimeMS: 4000 }),
      this.store.applications
        .countDocuments({ intakePending: { $exists: true } })
        .maxTimeMS(4000),
      this.store.applications
        .aggregate([
          {
            $match: {
              ...publishedApplication(),
              formType: 'event_registration',
              lifecycleOperation: { $exists: true },
            },
          },
          { $group: { _id: '$lifecycleOperation.phase', count: { $sum: 1 } } },
        ])
        .option({ maxTimeMS: 4000 }),
    ]);
    return {
      busy: this.conflicts,
      unavailable: this.dependencyFailures,
      activeEvents: events[0]?.count ?? 0,
      pendingIntakes,
      oldestEventAgeMs: events[0]?.oldest
        ? Math.max(0, Date.now() - new Date(events[0].oldest).getTime())
        : 0,
      visibilityPhases: Object.fromEntries(
        phases.map((row) => [row._id, row.count]),
      ),
    };
  }
  async recover() {
    const events = this.store.events
      .find({ registrationOperation: { $exists: true } })
      .select('+registrationOperation +registrationRevision')
      .sort({ 'registrationOperation.startedAt': 1 })
      .maxTimeMS(4000)
      .lean()
      .cursor({ batchSize: 100 });
    try {
      for await (const event of events) {
        const op = event.registrationOperation;
        if (!op || !this.stoppedLongEnough(op)) continue;
        const key = newRegistrationKey();
        activeRegistrations.add(key);
        try {
          const next: RegistrationOperation = {
            ...op,
            key,
            generation: op.generation + 1,
            phase: 'recovering',
            owner: registrationOwner,
            targetKey: op.targetKey ?? op.key,
          };
          const claimed = await this.store.events
            .updateOne(
              this.fence(String(event._id), op),
              { $set: { registrationOperation: next } },
              options,
            )
            .exec();
          if (!claimed.matchedCount) continue;
          const applicationId = this.id(op.applicationId);
          if (op.kind === 'intake') {
            // No upsert: a late publication cannot recreate the cancelled placeholder.
            const cancelled = await this.store.connection.db
              .collection('applications')
              .deleteOne(
                {
                  _id: new Types.ObjectId(applicationId),
                  'intakePending.key': next.targetKey,
                  'intakePending.generation': 1,
                },
                { maxTimeMS: 4000 },
              );
            if (!cancelled.deletedCount) {
              const current = await this.store.applications
                .findOne({ _id: applicationId })
                .maxTimeMS(4000)
                .lean()
                .exec();
              if (current?.intakePending)
                throw new Error('Intake generation conflict');
              // The initializer resumes a published row after Event release.
            }
          } else {
            // Advance the target fence before releasing the Event; delayed writes no longer match.
            const fenced = await this.store.applications
              .updateOne(
                {
                  _id: applicationId,
                  $or: [
                    { registrationWrite: null },
                    { 'registrationWrite.key': next.targetKey },
                  ],
                },
                {
                  $unset: { registrationWrite: 1 },
                  $inc: { registrationGeneration: 1 },
                },
                options,
              )
              .exec();
            if (
              !fenced.matchedCount &&
              (await this.store.applications
                .exists({ _id: applicationId })
                .maxTimeMS(4000))
            )
              throw new Error('Application registration generation conflict');
            if (op.kind === 'visibility' && op.applicationOperation?.phase) {
              await this.store.applications
                .updateOne(
                  {
                    _id: applicationId,
                    registrationWrite: null,
                    'lifecycleOperation.uncertain': true,
                    'lifecycleOperation.phase': op.applicationOperation.phase,
                    'lifecycleOperation.key': op.applicationOperation.key,
                    'lifecycleOperation.generation':
                      op.applicationOperation.generation,
                  },
                  { $unset: { 'lifecycleOperation.uncertain': 1 } },
                  options,
                )
                .exec();
            }
          }
          await this.store.events
            .updateOne(
              this.fence(String(event._id), next),
              {
                $unset: { registrationOperation: 1 },
                $inc: { registrationRevision: 1 },
              },
              options,
            )
            .exec();
        } catch (error) {
          this.dependencyFailures++;
          this.logger.warn(`Event row recovery: ${(error as Error).name}`);
        } finally {
          registrationEnded.set(key, Date.now());
          activeRegistrations.delete(key);
        }
      }
    } finally {
      await events.close();
    }
    // A deleted/missing Event cannot carry recovery evidence. Scan the target
    // as well: a crash or a late claim acknowledgement may leave only this lease.
    const claims = this.store.connection.db
      .collection('applications')
      .find(
        { registrationWrite: { $exists: true, $ne: null } },
        { maxTimeMS: 4000 },
      )
      .batchSize(100);
    try {
      for await (const row of claims) {
        try {
          const claim = row.registrationWrite as RegistrationLease;
          const owner = ownerFromRegistrationKey(claim.key);
          if (
            !owner ||
            !this.stoppedLongEnough({
              ...claim,
              owner,
            } as RegistrationOperation)
          )
            continue;
          const markers = await this.store.events
            .exists({ 'registrationOperation.applicationId': String(row._id) })
            .maxTimeMS(4000);
          if (markers) continue;
          // Invalidate both an outstanding dependent write and a stale claim CAS.
          await this.store.applications
            .updateOne(
              {
                _id: row._id,
                ...this.applicationFence(claim),
                registrationGeneration: row.registrationGeneration ?? null,
              },
              {
                $unset: { registrationWrite: 1 },
                $inc: { registrationGeneration: 1 },
              },
              options,
            )
            .exec();
        } catch (error) {
          this.dependencyFailures++;
          this.logger.warn(
            `Application registration recovery: ${(error as Error).name}`,
          );
        }
      }
    } finally {
      await claims.close();
    }
    const orphans = this.store.connection.db
      .collection('applications')
      .find({ intakePending: { $exists: true } }, { maxTimeMS: 4000 })
      .sort({ 'intakePending.startedAt': 1 })
      .batchSize(100);
    try {
      for await (const row of orphans) {
        try {
          const pending = row.intakePending;
          if (activeRegistrations.has(pending.key)) continue;
          const markers = await this.store.events
            .exists({ 'registrationOperation.applicationId': String(row._id) })
            .maxTimeMS(4000);
          if (markers) continue;
          // A placeholder has no personal data. Its absent Event marker plus the local
          // command registry proves publication cannot still start in this process.
          const owner = ownerFromRegistrationKey(pending.key);
          if (
            !owner ||
            !this.stoppedLongEnough({
              ...pending,
              owner,
            } as RegistrationOperation)
          )
            continue;
          await this.store.connection.db.collection('applications').deleteOne(
            {
              _id: row._id,
              'intakePending.key': pending.key,
              'intakePending.generation': pending.generation,
            },
            { maxTimeMS: 4000 },
          );
        } catch (error) {
          this.dependencyFailures++;
          this.logger.warn(`Intake recovery: ${(error as Error).name}`);
        }
      }
    } finally {
      await orphans.close();
    }
    for (const [key, ended] of registrationEnded)
      if (Date.now() - ended > 60000) registrationEnded.delete(key);
    for (const [key, ended] of this.stopped)
      if (Date.now() - ended > 60000) this.stopped.delete(key);
  }
}
