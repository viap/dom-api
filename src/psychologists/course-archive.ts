import { assignedThrough } from '@/therapy-requests/therapy-request-clock';
import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import {
  assignmentFence,
  beginAssignment,
  endAssignment,
  requestVersion,
  SystemArchiveReason,
  systemArchiveActor,
  systemArchiveReasons,
} from '@/therapy-requests/therapy-request-assignment';
import { TherapyRequestRelations } from '@/therapy-requests/therapy-request-relations';
import { requirePreparedCourseSchema } from '@/psychologists/course-runtime';
import { createHash } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { mongo } from 'mongoose';
import { Role } from '@/roles/enums/roles.enum';
import {
  CourseRecords,
  Entry,
  idCollation,
  conflict,
  oid,
  rawId,
  refs,
} from './course-records';
import { CourseOpening } from './course-opening';

export type CourseAction = 'archive' | 'restore';
export interface ArchiveCommand {
  expectedVersion: string;
  comment?: string;
}
export interface CourseActor {
  userId: string;
  roles: Role[];
  owner?: string;
}
export type CourseAddress =
  | { requestId: string }
  | { owner: string; entryId: string };
interface Transition {
  action: CourseAction;
  at: Date;
  by: string;
  comment?: string;
  inputVersion: string;
  reason?: SystemArchiveReason;
}
interface CourseTarget {
  kind: 'manual' | 'pending' | 'pair';
  owner: string | null;
  requestId: string | null;
  entryId: string | null;
  user: string | null;
  row: mongo.Document;
  entry?: Entry;
}
function hash(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
export function courseVersion(
  kind: CourseTarget['kind'],
  owner: string,
  request: string,
  entry: string,
  revision: number,
) {
  return hash([kind, owner, request, entry, revision ?? 0]);
}
export function mayManage(
  actor: CourseActor,
  owner: string,
  accepted: boolean,
  personal: boolean,
) {
  const own =
    !!owner && actor.roles.includes(Role.Psychologist) && owner === actor.owner;
  return (
    own ||
    (!personal &&
      (actor.roles.includes(Role.Admin) ||
        (!accepted && actor.roles.includes(Role.Editor))))
  );
}
function version(t: CourseTarget) {
  return courseVersion(
    t.kind,
    t.owner,
    t.requestId,
    t.entryId,
    t.kind === 'manual' ? t.row.revision : t.row.courseRevision,
  );
}
function result(t: CourseTarget, event: Transition) {
  return {
    psychologistId: t.owner,
    clientEntryId: t.entryId,
    therapyRequestId: t.requestId,
    status:
      event.action === 'archive'
        ? 'archived'
        : t.kind === 'pair'
        ? 'accepted'
        : t.kind === 'pending'
        ? 'pending'
        : 'active',
    transitionedAt: event.at,
  };
}
export class CourseArchive {
  constructor(
    readonly records: CourseRecords,
    private readonly now = () => new Date(),
  ) {}
  private async target(
    address: CourseAddress,
    actor: CourseActor,
    writing: boolean,
  ): Promise<CourseTarget> {
    let entry: Entry, owner: string, requestId: string;
    const personal = 'entryId' in address;
    const targetId = rawId(personal ? address.entryId : address.requestId);
    if (!rawId(targetId)) throw new NotFoundException();
    if (personal) {
      owner = address.owner;
      if (!mayManage(actor, owner, false, true)) throw new ForbiddenException();
      const profile = await this.records.profiles.findOne(
        { _id: oid(owner), 'clients.clientEntryId': { $in: refs(targetId) } },
        { projection: { 'clients.history': 0 }, collation: idCollation },
      );
      entry = profile?.clients?.find(
        (v: Entry) => rawId(v.clientEntryId) === rawId(targetId),
      );
      if (!entry) throw new NotFoundException();
      if (!(await this.records.ownerExists(profile)))
        conflict('OWNER_USER_MISSING', targetId);
      const unfinished = await this.records.requests.findOne(
        {
          'acceptance.owner': owner,
          'acceptance.entryId': rawId(targetId),
          acceptancePending: true,
        },
        { projection: { _id: 1 } },
      );
      if (unfinished) conflict('ACCEPTANCE_PENDING', targetId);
      await this.records.checkEntry(owner, entry, targetId);
      requestId = rawId(entry.therapyRequest);
      if (!requestId)
        return {
          kind: 'manual',
          owner,
          requestId: null,
          entryId: rawId(targetId),
          user: rawId(entry.user),
          entry,
          row: entry,
        };
    } else {
      requestId = rawId(address.requestId);
    }
    const row = await this.records.requests.findOne(
      { _id: oid(requestId) },
      { projection: { history: 0 } },
    );
    if (!row) throw new NotFoundException();
    owner = rawId(row.psychologist);
    const canManage = mayManage(actor, owner, row.accepted === true, personal);
    if (!canManage && (writing || !actor.roles.includes(Role.Editor)))
      throw new ForbiddenException();
    if (row.acceptancePending) conflict('ACCEPTANCE_PENDING', targetId);
    if (row.accepted != null && typeof row.accepted !== 'boolean')
      conflict('REQUEST_STATE_INVALID', targetId);
    if (row.accepted) {
      entry = await this.records.checkPair(row);
      if (
        personal &&
        (owner !== address.owner ||
          rawId(entry.clientEntryId) !== rawId(address.entryId))
      )
        conflict('REVERSE_MISMATCH', targetId);
      return {
        kind: 'pair',
        owner,
        requestId,
        entryId: rawId(entry.clientEntryId),
        user: rawId(entry.user),
        row,
        entry,
      };
    }
    await this.records.checkPending(row);
    if (
      row.psychologist != null &&
      (!owner ||
        !(await this.records.ownerExists(
          await this.records.profiles.findOne(
            { _id: oid(owner) },
            { projection: { user: 1 } },
          ),
        )))
    )
      conflict('OWNER_MISSING', targetId);
    return {
      kind: 'pending',
      owner,
      requestId,
      entryId: null,
      user: null,
      row,
    };
  }
  async detail(address: CourseAddress, actor: CourseActor) {
    const t = await this.target(address, actor, false);
    const personal = 'entryId' in address;
    const authorized = mayManage(actor, t.owner, t.kind === 'pair', personal);
    const archived = t.row.status === 'archived';
    let interrupted: { action: string; expectedVersion: string };
    if (authorized && t.kind === 'pair') {
      const opening = new CourseOpening(this.records, t.owner, t.user);
      const profile = await this.records.profiles.findOne(
        { _id: oid(t.owner) },
        { projection: { [opening.lockPath]: 1 } },
      );
      const lock = profile && opening.lock(profile);
      if (
        typeof lock === 'string' &&
        lock.startsWith('transition:' + t.requestId + ':')
      ) {
        const [, , action, expectedVersion] = lock.split(':');
        interrupted = { action, expectedVersion };
      }
    }
    let history: Transition[] = [];
    if (authorized) {
      if (t.entryId) {
        const profile = await this.records.profiles.findOne(
          {
            _id: oid(t.owner),
            clients: {
              $elemMatch: {
                clientEntryId: t.entry.clientEntryId,
                therapyRequest: t.entry.therapyRequest ?? null,
                revision: t.entry.revision ?? null,
              },
            },
          },
          { projection: { 'clients.$': 1 } },
        );
        if (!profile) conflict('VERSION_STALE', t.entryId);
        history = profile.clients[0].history ?? [];
      }
      if (t.requestId) {
        const request = await this.records.requests.findOne(
          {
            _id: oid(t.requestId),
            psychologist: t.row.psychologist ?? null,
            accepted: t.row.accepted ?? null,
            courseRevision: t.row.courseRevision ?? null,
          },
          { projection: { history: 1 } },
        );
        if (!request) conflict('VERSION_STALE', t.requestId);
        history = [...history, ...(request.history ?? [])];
      }
    }
    const lastArchive =
      archived && authorized ? history[history.length - 1] : null;
    return {
      ...(lastArchive?.action === 'archive'
        ? {
            archive: {
              archivedAt: lastArchive.at,
              archivedBy: lastArchive.by,
              ...(Object.prototype.hasOwnProperty.call(
                systemArchiveReasons,
                lastArchive.reason,
              )
                ? {
                    reason: lastArchive.reason,
                    reasonText: systemArchiveReasons[lastArchive.reason],
                  }
                : {}),
              ...(lastArchive.comment ? { comment: lastArchive.comment } : {}),
            },
          }
        : {}),
      clientEntryId: t.entryId,
      therapyRequestId: t.requestId,
      psychologistId: t.owner,
      status: archived
        ? 'archived'
        : personal
        ? 'active'
        : t.kind === 'pending'
        ? 'pending'
        : 'accepted',
      expectedVersion: version(t),
      allowedActions: interrupted
        ? [interrupted.action]
        : authorized
        ? [archived ? 'restore' : 'archive']
        : [],
      ...(interrupted ? { resumeTransition: interrupted } : {}),
      transitionedAt: t.row.transitionedAt ?? null,
      ...(authorized
        ? {
            history: history.map(({ action, at, by, comment, reason }) => ({
              action,
              at,
              by,
              ...(Object.prototype.hasOwnProperty.call(
                systemArchiveReasons,
                reason,
              )
                ? { reason, reasonText: systemArchiveReasons[reason] }
                : {}),
              ...(comment ? { comment } : {}),
            })),
          }
        : {}),
    };
  }
  /** Internal only: caller supplies a persisted snapshot, never HTTP authority. */
  async archivePending(
    row: mongo.WithId<mongo.Document>,
    reason: SystemArchiveReason | null,
    at: Date,
    options: {
      monthStart?: Date;
      cutoverAt?: Date;
      operationId?: string;
      set?: mongo.Document;
      unset?: mongo.Document;
      expected?: mongo.Document;
      handoffHistory?: mongo.Document;
      manual?: { by: string; comment?: string };
    } = {},
  ) {
    requirePreparedCourseSchema();
    if (
      reason === null
        ? !rawId(options.manual?.by) || !options.operationId
        : !!options.manual ||
          !Object.prototype.hasOwnProperty.call(systemArchiveReasons, reason)
    )
      conflict(TherapyReminderError.ArchiveReasonInvalid, String(row._id));
    if (
      row.accepted === true ||
      row.acceptancePending ||
      row.acceptance ||
      row.legacyHandoffAcceptance ||
      row.status === 'archived'
    )
      return false;
    await this.records.checkPending(row);
    const relation = await new TherapyRequestRelations(this.records.db).require(
      row,
    );
    if (
      relation.kind === 'linked' &&
      relation.application.reservation?.id !== options.operationId
    )
      conflict('handoff_busy', String(row._id));
    if (
      reason === null &&
      (relation.kind !== 'linked' ||
        relation.application.reservation?.kind !== 'manual_archive' ||
        relation.application.reservation.actorId !== options.manual.by)
    )
      conflict('handoff_busy', String(row._id));
    if (
      reason === 'assignment_timeout' &&
      (!(row.assignedAt instanceof Date) ||
        !(row.assignedAt <= assignedThrough(at, 'archive')) ||
        !rawId(row.psychologist))
    )
      return false;
    if (
      reason === 'initial_cleanup' &&
      (!(row.createdAt instanceof Date) ||
        !(options.monthStart instanceof Date) ||
        !(options.cutoverAt instanceof Date) ||
        row.createdAt >= options.monthStart ||
        row.createdAt >= options.cutoverAt ||
        Object.prototype.hasOwnProperty.call(row, 'assignmentRevision'))
    )
      return false;
    const inputVersion = requestVersion(row);
    const event = {
      action: 'archive',
      at,
      by: options.manual?.by ?? systemArchiveActor,
      reason: reason ?? 'manual',
      ...(options.manual?.comment ? { comment: options.manual.comment } : {}),
      inputVersion,
      ...(options.operationId
        ? {
            operationId: options.operationId,
            previousOwner: rawId(row.psychologist),
            assignmentRevision: row.assignmentRevision ?? null,
            handoffRevision: row.websiteHandoff?.revision,
          }
        : {}),
    };
    const ending = endAssignment(row);
    const result = await this.records.requests.updateOne(
      {
        _id: row._id,
        ...assignmentFence(row),
        courseRevision: row.courseRevision ?? null,
        psychologist: row.psychologist ?? null,
        clientEntryId: null,
        accepted: row.accepted ?? null,
        acceptancePending: { $ne: true },
        acceptance: null,
        legacyHandoffAcceptance: null,
        status: row.status ?? null,
        sourceApplicationId: row.sourceApplicationId ?? null,
        websiteHandoff: row.websiteHandoff ?? null,
        assignedAt: row.assignedAt ?? null,
        createdAt: row.createdAt,
        ...options.expected,
      },
      {
        $set: {
          ...ending.$set,
          status: 'archived',
          transitionedAt: at,
          lastTransition: {
            ...event,
            target: [
              'pending',
              rawId(row.psychologist),
              String(row._id),
              null,
            ].join('/'),
          },
          ...options.set,
        },
        $unset: { ...ending.$unset, ...options.unset },
        $inc: { courseRevision: 1 },
        $push: {
          history: event,
          ...(options.handoffHistory
            ? { handoffHistory: options.handoffHistory }
            : {}),
        } as mongo.Document,
      },
    );
    return result.matchedCount === 1;
  }

  async transition(
    address: CourseAddress,
    actor: CourseActor,
    action: CourseAction,
    command: ArchiveCommand,
  ) {
    const t = await this.target(address, actor, true);
    const revision =
      t.kind === 'manual' ? t.row.revision : t.row.courseRevision;
    if (revision != null && (!Number.isSafeInteger(revision) || revision < 0))
      conflict('COURSE_REVISION_INVALID', t.requestId ?? t.entryId);
    const id = t.requestId ?? t.entryId;
    const op = ['transition', id, action, command.expectedVersion].join(':');
    const opening = t.user
      ? new CourseOpening(this.records, t.owner, t.user)
      : null;
    const last: Transition = t.row.lastTransition;
    if (
      last?.action === action &&
      last.inputVersion === command.expectedVersion &&
      t.row.lastTransition.target ===
        [t.kind, t.owner, t.requestId, t.entryId].join('/') &&
      (t.row.status === 'archived') === (action === 'archive')
    ) {
      if (opening && t.kind === 'pair') await opening.release(op);
      return result(t, last);
    }
    if (
      version(t) !== command.expectedVersion ||
      (t.row.status === 'archived') !== (action === 'restore')
    ) {
      if (opening && t.kind === 'pair') await opening.release(op);
      conflict('VERSION_STALE', id);
    }
    const profile = opening && (await opening.profile());
    if (opening && !profile) conflict('OWNER_MISSING', id);
    if (opening && opening.lock(profile) !== op) {
      await opening.assertAvailable(profile, id);
      if (
        t.kind === 'pair' &&
        !(await opening.reserve(opening.generation(profile), op))
      ) {
        const now = await opening.profile();
        if (opening.lock(now) !== op) {
          const current = await this.target(address, actor, true);
          if (version(current) !== command.expectedVersion)
            return this.transition(address, actor, action, command);
          conflict('OPENING_BUSY', id);
        }
      }
    }
    try {
      if (opening && action === 'restore') {
        const roster = await opening.profile();
        for (const other of opening.entries(roster)) {
          if (rawId(other.clientEntryId) === t.entryId) continue;
          if (!(await this.records.checkEntry(t.owner, other, id)).archived)
            throw new ConflictException({
              statusCode: 409,
              code: 'ACTIVE_COURSE',
              targetId: id,
              ...(actor.roles.includes(Role.Psychologist) &&
              actor.owner === t.owner
                ? { activeClientEntryId: rawId(other.clientEntryId) }
                : rawId(other.therapyRequest) &&
                  actor.roles.includes(Role.Admin)
                ? { activeRequestId: rawId(other.therapyRequest) }
                : {}),
            });
        }
      }
    } catch (error) {
      if (opening && t.kind === 'pair' && error instanceof ConflictException)
        await opening.release(op);
      throw error;
    }
    const event: Transition = {
      action,
      at: this.now(),
      by: actor.userId,
      inputVersion: command.expectedVersion,
      ...(action === 'archive' && command.comment
        ? { comment: command.comment }
        : {}),
    };
    const status =
      action === 'archive'
        ? 'archived'
        : t.kind === 'manual'
        ? 'active'
        : t.kind === 'pair'
        ? 'accepted'
        : 'pending';
    const receipt = {
      target: [t.kind, t.owner, t.requestId, t.entryId].join('/'),
      action,
      at: event.at,
      inputVersion: command.expectedVersion,
    };
    const oldStatus = action === 'archive' ? { $ne: 'archived' } : 'archived';
    const rev =
      (t.kind === 'manual' ? t.row.revision : t.row.courseRevision) ?? 0;
    const oldRev = rev === 0 ? { $in: [0, null] } : rev;
    const assignment =
      t.kind === 'pending' && action === 'restore' && t.owner
        ? beginAssignment(t.row, event.at)
        : t.kind !== 'manual'
        ? endAssignment(t.row)
        : { $set: {}, $unset: {} };
    const changed =
      t.kind === 'manual'
        ? await this.records.profiles.updateOne(
            {
              ...opening.guard(opening.generation(profile)),
              clients: {
                $elemMatch: {
                  clientEntryId: t.entry.clientEntryId,
                  user: t.entry.user,
                  therapyRequest: null,
                  status: oldStatus,
                  revision: oldRev,
                },
              },
            },
            {
              $set: {
                'clients.$.status': status,
                'clients.$.transitionedAt': event.at,
                'clients.$.lastTransition': receipt,
              },
              $inc: { 'clients.$.revision': 1, [opening.versionPath]: 1 },
              $push: { 'clients.$.history': event },
            },
          )
        : await this.records.requests.updateOne(
            {
              _id: oid(t.requestId),
              ...assignmentFence(t.row),
              sourceApplicationId: t.row.sourceApplicationId ?? null,
              websiteHandoff: t.row.websiteHandoff ?? null,
              psychologist: t.row.psychologist ?? null,
              clientEntryId: t.row.clientEntryId ?? null,
              accepted: t.row.accepted ?? null,
              acceptancePending: { $ne: true },
              courseRevision: oldRev,
              status: oldStatus,
            },
            {
              $set: {
                ...assignment.$set,
                status,
                transitionedAt: event.at,
                lastTransition: receipt,
              },
              $unset: assignment.$unset,
              $inc: { courseRevision: 1 },
              $push: { history: event },
            },
          );
    if (opening && t.kind === 'pair') await opening.release(op);
    if (!changed.matchedCount) {
      const now = await this.target(address, actor, true);
      if (version(now) !== command.expectedVersion)
        return this.transition(address, actor, action, command);
      conflict('OPENING_BUSY', id);
    }
    return result(t, event);
  }
}
