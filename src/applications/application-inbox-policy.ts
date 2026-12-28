import { HttpException } from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';
import { Application } from '@/applications/schemas/application.schema';
import { ApplicationStatus } from '@/applications/enums/application-status.enum';
import { isClosedApplication } from '@/applications/application-editor';
import { Role } from '@/roles/enums/roles.enum';

export type ApplicationEffectCode =
  | 'cancel_handoff'
  | 'revoke_handoff'
  | 'clear_psychologist_followup'
  | 'cancel_registration'
  | 'restore_registration'
  | 'stop_pending_deliveries'
  | 'stop_service_issues';
export interface ApplicationEffect {
  code: ApplicationEffectCode;
  count?: number;
}
export interface ApplicationCommandReceipt {
  operationId: string;
  applicationId: string;
  action: 'quick_status' | 'trash' | 'restore' | 'purge';
  state: 'pending' | 'completed';
}
export interface ApplicationStatusControl {
  version: string;
  options: Array<{
    status: ApplicationStatus;
    allowed: boolean;
    effects: ApplicationEffect[];
    reasons: string[];
  }>;
}
export interface ApplicationWriteAttempt {
  key: string;
  actorId?: string;
  action: 'editor' | 'quick_status';
  fingerprint?: string;
  generation: number;
  phase: 'reserved';
  startedAt: Date;
  command: Record<string, unknown>;
}
export interface ApplicationTrash {
  at: Date;
  actorId: string;
  operationId: string;
}
export interface ApplicationLifecycleOperation {
  key: string;
  actorId: string;
  fingerprint: string;
  generation: number;
  action: 'trash' | 'restore' | 'purge';
  phase:
    | 'reserved'
    | 'admitted'
    | 'issues_closed'
    | 'copies_removed'
    | 'absence_verified'
    | 'dependencies_applied'
    | 'visibility_applied';
  startedAt: Date;
  expectedVersion: string;
  effects: ApplicationEffect[];
  operationId: string;
  registration?: 'keep_cancelled' | 'restore';
  actorName: string;
  handoff?: import('@/applications/types/application-handoff').ApplicationHandoff;
  owner: { host: string; pid: number; instance: string; startedAt?: Date };
  uncertain?: boolean;
}
// Explicit opt-in at each read boundary; recovery deliberately uses its own query.
export const publishedApplication = () => ({
  intakePending: { $exists: false },
});
export const inboxApplication = () => ({
  ...publishedApplication(),
  trash: null,
});
export const unownedApplication = (): Record<string, unknown> => ({
  registrationWrite: null,
  writeAttempt: null,
  lifecycleOperation: null,
  activeSave: null,
  reservation: null,
  replyOperation: null,
  deliveryOperation: null,
});
export const inboxVisible = (row: Application) =>
  !row.trash && row.intakePending === undefined;
export function applicationError(
  status: number,
  code: string,
  retryable = code === 'application_busy' ||
    (status === 503 && code !== 'application_assignments_disabled'),
): never {
  throw new HttpException(
    {
      statusCode: status,
      code,
      message: code,
      retryable,
    },
    status,
  );
}
export function applicationCapabilities(
  roles: Role[],
  get: (name: string) => unknown,
) {
  const staff = roles.includes(Role.Admin) || roles.includes(Role.Editor);
  const admin = roles.includes(Role.Admin);
  const enabled = (name: string) => get(name) === 'true';
  const trash = admin && enabled('APPLICATION_TRASH_ENABLED');
  return {
    quickStatus: staff && enabled('APPLICATION_QUICK_STATUS_ENABLED'),
    trashRead: admin,
    trashWrite: trash,
    purge: trash && enabled('APPLICATION_PURGE_ENABLED'),
    restoreRegistration:
      trash && enabled('APPLICATION_REGISTRATION_RESTORE_ENABLED'),
  };
}
export function statusEffects(
  row: Application,
  target: ApplicationStatus,
): ApplicationEffect[] {
  const effects: ApplicationEffect[] = [];
  const add = (code: ApplicationEffectCode) => effects.push({ code });
  if (isClosedApplication(target)) {
    const handoff = row.handoff;
    if (handoff?.state === 'planned') add('cancel_handoff');
    if (
      handoff?.state === 'awaiting' ||
      (handoff?.state === 'needs_psychologist' && handoff.requestId)
    )
      add('revoke_handoff');
    if (handoff?.state === 'needs_psychologist' && !handoff.requestId)
      add('clear_psychologist_followup');
  }
  return effects.sort((a, b) => a.code.localeCompare(b.code));
}
const localVersionKey = randomBytes(32);
// Date/ObjectId values must be serialized before canonicalization.
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}
export function statusVersion(
  row: Application & { _id?: unknown },
  secret?: string,
) {
  const facts = Object.fromEntries(
    [
      '_id',
      'status',
      'domainId',
      'formType',
      'source',
      'applicant',
      'payload',
      'notes',
      'schemaVersion',
      'assignedTo',
      'clarifiedContact',
      'clarifiedTelegramUsername',
      'telegramUsernameOverride',
      'handoff',
      'coordinatorNotice',
      'trash',
      'registrationCancelledAt',
    ].map((key) => [key, row[key]]),
  );
  for (const key of [
    'editRevision',
    'visibilityRevision',
    'replyRevision',
    'coordinatorRevision',
  ])
    facts[key] = row[key] ?? 0;
  return createHmac('sha256', secret || localVersionKey)
    .update('application:quick_status:1:')
    .update(JSON.stringify(canonical(JSON.parse(JSON.stringify(facts)))))
    .digest('base64url');
}
export function statusControl(
  row: Application & { _id?: unknown },
  enabled: boolean,
  secret?: string,
): ApplicationStatusControl {
  const reasons = [
    ...(!enabled ? ['feature_disabled'] : []),
    ...(row.trash ? ['application_trashed'] : []),
    ...(row.registrationWrite ||
    row.writeAttempt ||
    row.activeSave ||
    row.reservation ||
    row.lifecycleOperation ||
    row.replyOperation ||
    row.deliveryOperation
      ? ['operation_pending']
      : []),
  ];
  return {
    version: statusVersion(row, secret),
    options: Object.values(ApplicationStatus).map((status) => ({
      status,
      allowed: reasons.length === 0,
      effects: statusEffects(row, status),
      reasons,
    })),
  };
}
