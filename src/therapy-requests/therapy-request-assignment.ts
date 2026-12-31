import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import { ForbiddenException } from '@nestjs/common';
import { mongo, Types } from 'mongoose';
import { conflict, rawId } from '@/psychologists/course-records';
import { courseVersion, CourseActor } from '@/psychologists/course-archive';
import { Role } from '@/roles/enums/roles.enum';

export const reminderStages = [
  'psychologist3',
  'psychologist7',
  'creator7',
] as const;
export type ReminderStage = (typeof reminderStages)[number];
export interface AssignmentSelection {
  expectedAssignmentRevision: number | null;
  expectedCourseVersion: string;
  expectedOwner: string | null;
  context: 'personal' | 'general';
}
export type ManagementAction = 'transfer' | 'edit' | 'close' | 'delete';
export interface LinkedManagementCommand extends AssignmentSelection {
  context: 'general';
  handoffRevision: number;
  action: ManagementAction;
  psychologist?: string;
  name?: string;
  descr?: string;
  comment?: string;
}
export function canManageLinked(row: mongo.Document, actor: CourseActor) {
  return (
    actor.roles.includes(Role.Admin) ||
    (actor.roles.includes(Role.Editor) && originalCreator(row) === actor.userId)
  );
}
export interface AcceptanceContinuation {
  operationId: string;
  assignmentRevision: number | null;
  owner: string;
  inputVersion: string;
}
export const assignmentFields = [
  'createdBy',
  'assignmentRevision',
  'assignedAt',
  'waitingForClientAt',
  'reminders',
];
export const systemArchiveActor = 'system:therapy-request-archive';
export type SystemArchiveReason = 'assignment_timeout' | 'initial_cleanup';
export const systemArchiveReasons: Record<SystemArchiveReason, string> = {
  assignment_timeout: 'Автоматически архивирована через 30 дней без решения',
  initial_cleanup: 'Автоматически архивирована при разборе старых заявок',
};
export function assignmentRevision(row: mongo.Document): number | null {
  if (!Object.prototype.hasOwnProperty.call(row, 'assignmentRevision'))
    return null;
  if (
    !Number.isSafeInteger(row.assignmentRevision) ||
    row.assignmentRevision < 0
  )
    conflict(TherapyReminderError.AssignmentInvalid, String(row._id));
  return row.assignmentRevision;
}
export function assignmentFence(row: mongo.Document) {
  const revision = assignmentRevision(row);
  return {
    assignmentRevision: revision === null ? { $exists: false } : revision,
  };
}
export function requestVersion(row: mongo.Document) {
  return courseVersion(
    row.accepted === true ? 'pair' : 'pending',
    rawId(row.psychologist),
    rawId(row._id),
    rawId(row.clientEntryId),
    row.courseRevision,
  );
}
export function originalCreator(row: mongo.Document): string | null {
  const known = rawId(row.createdBy);
  if (known) return known;
  if (!row.sourceApplicationId || !Array.isArray(row.handoffHistory))
    return null;
  const first = row.handoffHistory[0];
  return first?.state === 'awaiting' &&
    Number.isSafeInteger(first.revision) &&
    first.revision > 0 &&
    rawId(first.owner) &&
    first.at instanceof Date
    ? rawId(first.actorId)
    : null;
}
export function beginAssignment(row: mongo.Document, at: Date) {
  const revision = (assignmentRevision(row) ?? 0) + 1;
  if (!Number.isSafeInteger(revision))
    conflict(TherapyReminderError.AssignmentInvalid, String(row._id));
  const creator = originalCreator(row);
  return {
    $set: {
      assignmentRevision: revision,
      assignedAt: at,
      reminders: Object.fromEntries(
        reminderStages.map((stage) => [stage, { state: 'pending' }]),
      ),
      ...(!row.createdBy && creator ? { createdBy: creator } : {}),
    },
    $unset: { waitingForClientAt: '' as const },
  };
}
export function endAssignment(row: mongo.Document) {
  return {
    $set: { assignmentRevision: assignmentRevision(row) ?? 0 },
    $unset: {
      assignedAt: '' as const,
      waitingForClientAt: '' as const,
      reminders: '' as const,
    },
  };
}
export function assignmentView(row: mongo.Document) {
  return {
    assignmentRevision: assignmentRevision(row),
    assignedAt: row.assignedAt ?? null,
    waitingForClientAt: row.waitingForClientAt ?? null,
  };
}
export function isBotActor(actor: CourseActor & { clientName?: string }) {
  return !!actor.clientName && actor.clientName === process.env.BOT_CLIENT_NAME;
}
export function assertAssignmentAuthority(
  actor: CourseActor,
  selection: AssignmentSelection,
  action: string,
) {
  if (!selection || !['personal', 'general'].includes(selection.context))
    conflict(TherapyReminderError.SelectionRequired, '');
  if (selection.context === 'personal') {
    if (
      !actor.roles.includes(Role.Psychologist) ||
      !actor.owner ||
      actor.owner !== selection.expectedOwner
    )
      throw new ForbiddenException();
  } else if (
    action !== 'transfer' ||
    !actor.roles.some((role) => role === Role.Admin || role === Role.Editor)
  )
    throw new ForbiddenException();
}
export function assertAssignmentSelection(
  row: mongo.Document,
  selection: AssignmentSelection,
) {
  if (
    !selection ||
    !Object.prototype.hasOwnProperty.call(
      selection,
      'expectedAssignmentRevision',
    )
  )
    conflict(TherapyReminderError.SelectionRequired, String(row._id));
  if (
    assignmentRevision(row) !== selection.expectedAssignmentRevision ||
    rawId(row.psychologist) !== selection.expectedOwner ||
    requestVersion(row) !== selection.expectedCourseVersion ||
    row.accepted === true ||
    row.status === 'archived' ||
    row.acceptancePending ||
    row.acceptance ||
    row.legacyHandoffAcceptance
  )
    conflict(TherapyReminderError.AssignmentStale, String(row._id));
}
export function selectedAssignmentFence(row: mongo.Document) {
  return {
    ...assignmentFence(row),
    psychologist: row.psychologist ?? null,
    courseRevision: row.courseRevision ?? null,
    sourceApplicationId: row.sourceApplicationId ?? null,
    websiteHandoff: row.websiteHandoff ?? null,
    accepted: row.accepted ?? null,
    acceptancePending: { $ne: true },
    acceptance: row.acceptance ?? null,
    legacyHandoffAcceptance: row.legacyHandoffAcceptance ?? null,
    status: row.status ?? null,
  };
}
export function continuationFor(
  row: mongo.Document,
  operation?: mongo.Document,
): AcceptanceContinuation | undefined {
  const op = operation ?? row.acceptance;
  if (!op || !op.id) return undefined;
  return {
    operationId: op.id,
    // Completing a pre-import assignment normalizes its missing revision to 0.
    // Keep the confirmed input (including explicit null) across that write.
    assignmentRevision:
      row.accepted === true &&
      assignmentRevision(row) === 0 &&
      op.selection?.expectedAssignmentRevision === null
        ? null
        : assignmentRevision(row),
    owner: rawId(row.psychologist),
    inputVersion: op.selection?.expectedCourseVersion ?? requestVersion(row),
  };
}
export function assertContinuation(
  row: mongo.Document,
  continuation: AcceptanceContinuation,
  operation?: mongo.Document,
) {
  const expected = continuationFor(row, operation);
  if (
    !expected ||
    !continuation ||
    Object.keys(expected).some((key) => expected[key] !== continuation[key])
  )
    conflict(TherapyReminderError.ContinuationStale, String(row._id));
}
export function sameSelection(a: AssignmentSelection, b: AssignmentSelection) {
  return (
    !!a &&
    !!b &&
    [
      'expectedAssignmentRevision',
      'expectedCourseVersion',
      'expectedOwner',
      'context',
    ].every((key) => a[key] === b[key])
  );
}

export function isSystemArchivedRequest(row: mongo.Document) {
  const last = Array.isArray(row.history)
    ? row.history[row.history.length - 1]
    : null;
  return (
    row.status === 'archived' &&
    row.accepted !== true &&
    !row.acceptancePending &&
    row.clientEntryId == null &&
    last?.action === 'archive' &&
    last.by === systemArchiveActor &&
    Object.prototype.hasOwnProperty.call(systemArchiveReasons, last.reason) &&
    last.at instanceof Date &&
    typeof last.inputVersion === 'string' &&
    /^[a-f0-9]{64}$/.test(last.inputVersion)
  );
}

// Manual archives use real staff identities; never relax the system marker.
export function isLinkedArchivedRequest(row: mongo.Document) {
  if (isSystemArchivedRequest(row)) return true;
  const event = Array.isArray(row.history) ? row.history.at(-1) : null;
  const handoffs = Array.isArray(row.handoffHistory) ? row.handoffHistory : [];
  const marker = handoffs.find((h) => h.operationId === event?.operationId);
  const current = handoffs.at(-1);
  return (
    row.sourceApplicationId instanceof Types.ObjectId &&
    row.status === 'archived' &&
    (row.accepted == null || row.accepted === false) &&
    !row.acceptancePending &&
    !row.acceptance &&
    !row.legacyHandoffAcceptance &&
    row.clientEntryId == null &&
    row.psychologist == null &&
    !row.assignedAt &&
    event?.action === 'archive' &&
    event.reason === 'manual' &&
    !!rawId(event.by) &&
    typeof event.operationId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      event.operationId,
    ) &&
    event.at instanceof Date &&
    typeof event.inputVersion === 'string' &&
    /^[a-f0-9]{64}$/.test(event.inputVersion) &&
    Number.isSafeInteger(event.handoffRevision) &&
    event.handoffRevision > 0 &&
    (event.previousOwner === null ||
      (typeof event.previousOwner === 'string' &&
        rawId(event.previousOwner) === event.previousOwner)) &&
    (event.assignmentRevision === null ||
      (Number.isSafeInteger(event.assignmentRevision) &&
        event.assignmentRevision >= 0)) &&
    marker?.revision === event.handoffRevision + 1 &&
    marker.state === 'revoked' &&
    marker.owner == null &&
    marker.reason === 'closed' &&
    marker.actorId === event.by &&
    marker.at instanceof Date &&
    marker.at.getTime() === event.at.getTime() &&
    current?.revision === row.websiteHandoff?.revision &&
    current.state === row.websiteHandoff?.state &&
    current.owner == null &&
    current === marker &&
    current.state === 'revoked'
  );
}

export function returnObligation(
  row: mongo.Document,
  at: Date,
  actor: CourseActor,
) {
  const authorId = originalCreator(row);
  const actorUserId = rawId(actor.userId);
  const assigned = rawId(row.psychologist);
  if (
    !assigned ||
    !actor.roles.includes(Role.Psychologist) ||
    rawId(actor.owner) !== assigned ||
    !authorId ||
    !actorUserId ||
    authorId === actorUserId
  )
    return undefined;
  return {
    notificationId: new Types.ObjectId(),
    assignmentRevision: assignmentRevision(row),
    authorId,
    at,
    state: 'pending',
  };
}
