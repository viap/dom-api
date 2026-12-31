import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import {
  AssignmentSelection,
  assertAssignmentSelection,
  assertContinuation,
  sameSelection,
  selectedAssignmentFence,
  endAssignment,
} from '@/therapy-requests/therapy-request-assignment';
import { createHash } from 'node:crypto';
import { DEFAULT_TIMEZONE } from '@/common/const/timezone';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { mongo } from 'mongoose';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import {
  CourseRecords,
  conflict,
  idCollation,
  newId,
  oid,
  rawId,
  refs,
} from '@/psychologists/course-records';
import { CourseOpening } from '@/psychologists/course-opening';
import { AcceptTherapyRequestDto } from './dto/accept-therapy-request.dto';

export interface Acceptance {
  id: string;
  owner: string;
  ownerUserId: string;
  userId: string;
  newUser: boolean;
  entryId: string;
  mode: 'automatic' | 'attach' | 'separate';
  version: string;
  generation: number;
  entryRevision?: number;
  selection?: AssignmentSelection;
  resultCourseRevision?: number;
}
type RequestRow = mongo.WithId<mongo.Document>;
const telegramName = (contacts: mongo.Document[] = []) =>
  contacts.find((c) => c.network === SocialNetworks.Telegram)?.username;
function clientContacts(contacts: mongo.Document[] = []) {
  return contacts.map(({ network, username, hidden }) => ({
    network,
    username,
    hidden,
  }));
}

export class RequestAcceptance {
  constructor(
    readonly records: CourseRecords,
    private readonly now = () => new Date(),
  ) {}

  private async identity(request: RequestRow) {
    if (request.user == null) return null;
    const id = rawId(request.user);
    const user =
      id &&
      (await this.records.users.findOne(
        { _id: oid(id) },
        {
          projection: request.sourceApplicationId
            ? { contacts: 1 }
            : { telegramId: 1 },
        },
      ));
    if (!user) conflict('CLIENT_USER_MISSING', rawId(request._id));
    if (request.sourceApplicationId) {
      const username = telegramName(request.contacts);
      return !username || username === telegramName(user.contacts) ? id : null;
    }

    // Older forms linked the staff member even for a manually entered login.
    const contacts: mongo.Document[] = request.contacts ?? [];
    const telegram = contacts.filter(
      (c) => c.network === SocialNetworks.Telegram,
    );
    if (!telegram.length) return id;
    const ids = new Set(telegram.map((c) => c.id).filter(Boolean));
    return ids.size === 1 && ids.has(user.telegramId) ? id : null;
  }

  private async plan(
    request: RequestRow,
    choice?: AcceptTherapyRequestDto,
  ): Promise<Acceptance> {
    const target = rawId(request._id);
    if (request.status === 'archived') conflict('COURSE_ARCHIVED', target);
    await this.records.checkPending(request);
    const owner = rawId(request.psychologist);
    if (!owner) conflict('OWNER_MISSING', target);
    const knownUser = await this.identity(request);
    const userId = knownUser ?? newId();
    const opening = new CourseOpening(this.records, owner, userId);
    const profile = await opening.profile();
    const ownerUserId = rawId(profile?.user);
    if (!(await this.records.ownerExists(profile)))
      conflict('OWNER_MISSING', target);
    await opening.assertAvailable(profile, target);
    const candidates: string[] = [];
    const revisions = new Map<string, number>();
    const states = [];
    let activeLinked = false;
    for (const entry of opening.entries(profile)) {
      const { state, archived } = await this.records.checkEntry(
        owner,
        entry,
        target,
      );
      revisions.set(rawId(entry.clientEntryId), entry.revision ?? 0);
      states.push([entry.clientEntryId, state, archived, entry.revision ?? 0]);
      if (archived) continue;
      if (state === 'manual') candidates.push(rawId(entry.clientEntryId));
      else activeLinked = true;
    }
    const generation = opening.generation(profile);
    const version = createHash('sha256')
      .update(
        JSON.stringify([
          target,
          owner,
          knownUser,
          request.courseRevision ?? 0,
          generation,
          states,
        ]),
      )
      .digest('hex');
    if (
      choice?.mode &&
      (choice.expectedVersion !== version || !candidates.length)
    )
      conflict('CHOICE_STALE', target);
    if (!candidates.length && activeLinked) conflict('ACTIVE_COURSE', target);
    if (!choice?.mode && candidates.length) {
      throw new ConflictException({
        statusCode: 409,
        code: 'CHOICE_REQUIRED',
        targetId: target,
        expectedVersion: version,
        clientEntryIds: candidates,
        modes: ['attach', 'separate'],
      });
    }
    if (choice?.mode === 'attach' && !candidates.includes(choice.clientEntryId))
      conflict('CHOICE_STALE', target);
    return {
      ...(choice &&
      Object.prototype.hasOwnProperty.call(choice, 'expectedAssignmentRevision')
        ? {
            selection: {
              expectedAssignmentRevision: choice.expectedAssignmentRevision,
              expectedCourseVersion: choice.expectedCourseVersion,
              expectedOwner: choice.expectedOwner,
              context: choice.context,
            } as AssignmentSelection,
          }
        : {}),
      id: newId(),
      owner,
      ownerUserId,
      userId,
      newUser: !knownUser,
      entryId: choice?.mode === 'attach' ? choice.clientEntryId : newId(),
      mode: choice?.mode ?? 'automatic',
      version,
      generation,
      ...(choice?.mode === 'attach'
        ? { entryRevision: revisions.get(choice.clientEntryId) }
        : {}),
    };
  }

  async accept(
    id: string,
    actorOwner?: string,
    choice?: AcceptTherapyRequestDto,
    handoffRevision?: number,
  ): Promise<boolean> {
    if (!rawId(id)) throw new NotFoundException();
    for (;;) {
      const request = await this.records.requests.findOne({ _id: oid(id) });
      if (!request) throw new NotFoundException();
      if (
        request.sourceApplicationId &&
        (handoffRevision === undefined ||
          request.websiteHandoff?.revision !== handoffRevision)
      )
        conflict('handoff_changed', id);
      if (actorOwner && rawId(request.psychologist) !== actorOwner)
        throw new ForbiddenException();
      if (request.accepted != null && typeof request.accepted !== 'boolean')
        conflict('REQUEST_STATE_INVALID', id);
      if (request.acceptance != null && typeof request.acceptance !== 'object')
        conflict('ACCEPTANCE_INVALID', id);
      const op = request.acceptance as Acceptance | undefined;
      const selection =
        choice &&
        Object.prototype.hasOwnProperty.call(
          choice,
          'expectedAssignmentRevision',
        )
          ? (choice as AssignmentSelection)
          : undefined;
      if (op && (selection || choice?.continuation)) {
        if (choice?.continuation)
          assertContinuation(request, choice.continuation);
        else if (!sameSelection(op.selection, selection))
          conflict(TherapyReminderError.AssignmentStale, id);
        if (
          request.accepted &&
          request.courseRevision !== op.resultCourseRevision
        )
          conflict(TherapyReminderError.AssignmentStale, id);
      } else if (!op) {
        if (choice?.continuation)
          conflict(TherapyReminderError.ContinuationStale, id);
        if (selection) assertAssignmentSelection(request, selection);
      }

      if (
        op &&
        (!rawId(op.id) ||
          !rawId(op.userId) ||
          !rawId(op.ownerUserId) ||
          !rawId(op.entryId) ||
          op.owner !== rawId(request.psychologist) ||
          !['automatic', 'attach', 'separate'].includes(op.mode) ||
          typeof op.newUser !== 'boolean' ||
          !Number.isSafeInteger(op.generation) ||
          op.generation < 0 ||
          (request.accepted && request.acceptancePending) ||
          (!request.accepted && !request.acceptancePending) ||
          (request.clientEntryId != null &&
            rawId(request.clientEntryId) !== op.entryId))
      )
        conflict('ACCEPTANCE_INVALID', id);
      if (!op && request.acceptancePending) conflict('ACCEPTANCE_INVALID', id);
      if (
        op &&
        choice?.mode &&
        (choice.mode !== op.mode ||
          choice.expectedVersion !== op.version ||
          (choice.mode === 'attach' && choice.clientEntryId !== op.entryId))
      )
        conflict('CHOICE_CONFLICT', id);
      if (request.status === 'archived') conflict('COURSE_ARCHIVED', id);
      if (request.accepted) {
        const entry = await this.records.checkPair(request);
        if (
          op &&
          (op.userId !== rawId(entry.user) ||
            op.entryId !== rawId(entry.clientEntryId))
        )
          conflict('ACCEPTANCE_INVALID', id);
        if (choice?.mode && !op) conflict('CHOICE_CONFLICT', id);
        if (op)
          await new CourseOpening(this.records, op.owner, op.userId).release(
            op.id,
          );
        return true;
      }
      if (op) return this.resume(request, op);
      let planned: Acceptance;
      try {
        planned = await this.plan(request, choice);
      } catch (error) {
        // A concurrent winner can become visible between these raw reads.
        const current = await this.records.requests.findOne(
          { _id: request._id },
          { projection: { acceptance: 1 } },
        );
        if (current?.acceptance) continue;
        throw error;
      }
      const claimed = await this.records.requests.updateOne(
        {
          _id: request._id,
          ...selectedAssignmentFence(request),
          psychologist: request.psychologist,
          accepted: { $ne: true },
          acceptance: null,
          clientEntryId: null,
          status: { $ne: 'archived' },
          courseRevision: request.courseRevision ?? null,
          ...(handoffRevision !== undefined
            ? { 'websiteHandoff.revision': handoffRevision }
            : {}),
        },
        {
          $set: {
            accepted: false,
            acceptance: planned,
            acceptancePending: true,
          },
          $inc: { courseRevision: 1 },
        },
      );
      if (claimed.matchedCount) return this.resume(request, planned);
    }
  }

  private async abandon(
    request: RequestRow,
    op: Acceptance,
    code: string,
  ): Promise<never> {
    await this.records.requests.updateOne(
      { _id: request._id, 'acceptance.id': op.id, acceptancePending: true },
      {
        $unset: { acceptance: '', clientEntryId: '', acceptancePending: '' },
        $inc: { courseRevision: 1 },
      },
    );
    conflict(code, rawId(request._id));
  }

  private async recheckRoster(
    request: RequestRow,
    op: Acceptance,
    opening: CourseOpening,
  ) {
    const target = rawId(request._id);
    const lockedProfile = await opening.profile();
    const roster = lockedProfile ? opening.entries(lockedProfile) : [];
    const materialized = roster.some(
      (e) =>
        rawId(e.clientEntryId) === op.entryId &&
        rawId(e.therapyRequest) === target,
    );
    if (!materialized) {
      const activeManual: string[] = [];
      let activeLinked = false;
      for (const entry of roster) {
        if (!entry.therapyRequest && entry.status !== 'archived')
          activeManual.push(rawId(entry.clientEntryId));
        if (entry.therapyRequest) {
          const checked = await this.records.checkEntry(
            op.owner,
            entry,
            target,
          );
          if (!checked.archived) activeLinked = true;
        }
      }
      const selected = roster.find(
        (e) => rawId(e.clientEntryId) === op.entryId,
      );
      const valid =
        op.mode === 'attach'
          ? activeManual.includes(op.entryId) &&
            (selected.revision ?? 0) === op.entryRevision
          : op.mode === 'separate'
          ? activeManual.length > 0
          : !activeLinked && !activeManual.length;
      if (!valid) {
        await opening.release(op.id);
        return this.abandon(request, op, 'CHOICE_STALE');
      }
    }
  }

  private async ensureUsers(
    request: RequestRow,
    op: Acceptance,
    opening: CourseOpening,
  ) {
    const userFilter = { _id: oid(op.userId) };
    // Fence account deletion: the deleting writer reads the account revision, checks for
    // unfinished requests, then deletes only the same observed generation.
    for (const id of new Set([
      op.ownerUserId,
      ...(!op.newUser ? [op.userId] : []),
    ])) {
      if (
        !(
          await this.records.users.updateOne(
            { _id: oid(id) },
            { $inc: { courseUseVersion: 1 } },
          )
        ).matchedCount
      ) {
        await opening.release(op.id);
        return this.abandon(request, op, 'USER_MISSING');
      }
    }
    if (op.newUser) {
      await this.records.users.updateOne(
        userFilter,
        {
          $setOnInsert: {
            name: request.name,
            contacts: clientContacts(request.contacts),
            roles: ['user'],
            timeZone: DEFAULT_TIMEZONE,
            courseUseVersion: 1,
          },
        },
        { upsert: true },
      );
    }
  }

  private async writeEntry(
    request: RequestRow,
    op: Acceptance,
    opening: CourseOpening,
  ) {
    const filter = { _id: oid(op.owner), [opening.lockPath]: op.id };
    if (op.mode === 'attach') {
      await this.records.profiles.updateOne(
        {
          ...filter,
          clients: {
            $elemMatch: {
              clientEntryId: { $in: refs(op.entryId) },
              user: { $in: refs(op.userId) },
              therapyRequest: null,
              status: { $ne: 'archived' },
              revision:
                op.entryRevision === 0 ? { $in: [null, 0] } : op.entryRevision,
            },
          },
        },
        {
          $set: { 'clients.$.therapyRequest': request._id },
          $inc: { 'clients.$.revision': 1 },
        },
        { collation: idCollation },
      );
    } else {
      await this.records.profiles.updateOne(
        {
          ...filter,
          'clients.clientEntryId': { $ne: op.entryId },
          'clients.therapyRequest': { $nin: refs(rawId(request._id)) },
        },
        {
          $push: {
            clients: {
              clientEntryId: op.entryId,
              user: oid(op.userId),
              therapyRequest: request._id,
              descr: '',
            },
          },
        },
      );
    }
  }

  private async resume(request: RequestRow, op: Acceptance): Promise<boolean> {
    const opening = new CourseOpening(this.records, op.owner, op.userId);
    const target = rawId(request._id);
    if (!(await opening.reserve(op.generation, op.id))) {
      const profile = await opening.profile();
      if (!profile || opening.lock(profile) !== op.id) {
        const current = await this.records.requests.findOne({
          _id: request._id,
        });
        if (current?.accepted && current.acceptance?.id === op.id) {
          await this.records.checkPair(current);
          return true;
        }
        // A different writer advanced the generation (or deleted the profile).
        // The old admission predicate can never match again.
        return this.abandon(request, op, 'CHOICE_STALE');
      }
    }
    await this.recheckRoster(request, op, opening);
    // Publish the reverse ID only after winning the profile fence. Two intents
    // for the same manual card must never both become reverse links.
    const linked = await this.records.requests.updateOne(
      {
        _id: request._id,
        psychologist: request.psychologist,
        'acceptance.id': op.id,
        acceptancePending: true,
        clientEntryId: { $in: [null, op.entryId] },
      },
      { $set: { clientEntryId: op.entryId } },
    );
    if (!linked.matchedCount) {
      const completed = await this.records.requests.findOne({
        _id: request._id,
        accepted: true,
        'acceptance.id': op.id,
      });
      if (!completed) conflict('CHOICE_CONFLICT', target);
      await this.records.checkPair(completed);
      await opening.release(op.id);
      return true;
    }
    await this.ensureUsers(request, op, opening);
    await this.writeEntry(request, op, opening);
    const entry = await this.records.checkPair(request, op.id);
    if (rawId(entry.user) !== op.userId) conflict('CLIENT_MISMATCH', target);
    const finalized = await this.records.requests.updateOne(
      {
        _id: request._id,
        psychologist: request.psychologist,
        'acceptance.id': op.id,
        clientEntryId: op.entryId,
        acceptancePending: true,
      },
      {
        $set: {
          accepted: true,
          status: 'accepted',
          acceptancePending: false,
          updatedAt: this.now(),
          ...endAssignment(request).$set,
          'acceptance.resultCourseRevision':
            (request.courseRevision ?? 0) + (request.acceptancePending ? 1 : 2),
        },
        $unset: endAssignment(request).$unset,
        $inc: { courseRevision: 1 },
      },
    );
    if (
      !finalized.matchedCount &&
      !(await this.records.requests.findOne({
        _id: request._id,
        accepted: true,
        'acceptance.id': op.id,
      }))
    )
      conflict('CHOICE_CONFLICT', target);
    await opening.release(op.id);
    return true;
  }
}
