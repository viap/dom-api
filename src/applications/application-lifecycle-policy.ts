import { createHmac } from 'node:crypto';
import { Application } from '@/applications/schemas/application.schema';
import {
  ApplicationEffect,
  statusEffects,
  statusVersion,
} from '@/applications/application-inbox-policy';
import { ApplicationStatus } from '@/applications/enums/application-status.enum';
import { ApplicationRegistrationFacts } from '@/applications/application-registration';
import { RemovalAction } from '@/applications/dto/application-lifecycle.dto';
import { inspectApplicationDeliveries } from '@/applications/application-delivery-lifecycle';

export interface LifecycleFacts {
  registration: ApplicationRegistrationFacts;
  deliveries: Awaited<ReturnType<typeof inspectApplicationDeliveries>>;
  dependencies: boolean;
  inconsistentHandoff: boolean;
  history: boolean;
  reverseVersion: string;
}
export function orderedEffects(effects: ApplicationEffect[]) {
  return [...effects].sort((a, b) => a.code.localeCompare(b.code));
}
export function lifecycleVersion(
  row: Application & { _id: unknown },
  facts: LifecycleFacts,
  secret: string,
) {
  // Event ownership is execution state. Acquiring our own fence must not
  // invalidate the semantic preview; registrationRevision still participates.
  const eventFacts = facts.registration.eventFacts && {
    ...facts.registration.eventFacts,
  };
  if (eventFacts) delete eventFacts.registrationOperation;
  return createHmac('sha256', secret)
    .update('application:lifecycle:1:')
    .update(
      JSON.stringify({
        status: statusVersion(row, secret),
        creation: row.creationProtocolVersion,
        notification: row.initialNotification,
        history: row.visibilityHistory,
        receipts: row.lifecycleReceipts,
        facts: {
          ...facts,
          registration: { ...facts.registration, eventFacts },
        },
      }),
    )
    .digest('base64url');
}
export function lifecycleRetained(
  row: Application,
  registration: 'keep_cancelled' | 'restore',
) {
  const retained = new Set<string>();
  if (registration === 'keep_cancelled' && row.registrationCancelledAt)
    retained.add('registration_cancelled');
  if (row.handoff?.state === 'revoked') retained.add('handoff_revoked');
  const completed = (row.lifecycleReceipts ?? []).filter(
    (r) => r.state === 'completed' && r.action === 'trash',
  );
  const effects = completed.flatMap(
    (r) => (r.effects ?? []) as ApplicationEffect[],
  );
  if (
    row.handoff?.state === 'not_transferred' &&
    effects.some((e) => e.code === 'cancel_handoff')
  )
    retained.add('handoff_cancelled');
  if (
    row.handoff?.state === 'not_transferred' &&
    effects.some((e) => e.code === 'clear_psychologist_followup')
  )
    retained.add('psychologist_followup_cleared');
  if (
    effects.some((e) =>
      ['stop_pending_deliveries', 'stop_service_issues'].includes(e.code),
    )
  )
    retained.add('deliveries_stopped');
  return [...retained].sort();
}
export function lifecycleActions(
  row: Application,
  facts: LifecycleFacts,
  flags: { trashWrite: boolean; restoreRegistration: boolean; purge?: boolean },
  ownKey?: string,
): RemovalAction[] {
  const common: string[] = [];
  if (!flags.trashWrite) common.push('feature_disabled');
  if (row.writeAttempt) common.push('write_attempt_present');
  const eventOwner = facts.registration.eventFacts?.registrationOperation;
  if (eventOwner && eventOwner.key !== ownKey) common.push('operation_pending');
  if (
    row.activeSave ||
    (row.registrationWrite && row.registrationWrite.key !== ownKey) ||
    row.reservation ||
    row.replyOperation ||
    row.deliveryOperation ||
    (row.lifecycleOperation && row.lifecycleOperation.key !== ownKey)
  )
    common.push('operation_pending');
  if (facts.deliveries.pendingReplies) common.push('reply_pending');
  if (
    facts.deliveries.reconciliations.length ||
    facts.deliveries.unresolvedNotices
  )
    common.push('delivery_unresolved');
  if (facts.inconsistentHandoff || facts.registration.ambiguous)
    common.push('dependency_present');
  const action = (
    value: Omit<RemovalAction, 'allowed' | 'reasons'>,
    reasons: string[],
  ): RemovalAction =>
    ({
      ...value,
      allowed: reasons.length === 0,
      reasons: [...new Set(reasons)].sort(),
    } as RemovalAction);
  if (row.trash) {
    const keep: RemovalAction = {
      action: 'restore',
      registration: 'keep_cancelled',
      retained: lifecycleRetained(row, 'keep_cancelled'),
      effects: [],
      reasons: [...common],
      allowed: common.length === 0,
    };
    if (!facts.registration.registration || !facts.registration.cancelled)
      return [keep];
    const reasons = [
      ...common,
      ...(!flags.restoreRegistration ? ['feature_disabled'] : []),
      ...(!facts.registration.canRestore ? ['registration_unavailable'] : []),
    ];
    return [
      keep,
      {
        action: 'restore',
        registration: 'restore',
        retained: lifecycleRetained(row, 'restore'),
        effects: [{ code: 'restore_registration' }],
        reasons: [...new Set(reasons)].sort(),
        allowed: reasons.length === 0,
      },
    ];
  }
  const effects = statusEffects(row, ApplicationStatus.Archived).filter((e) =>
    [
      'cancel_handoff',
      'revoke_handoff',
      'clear_psychologist_followup',
    ].includes(e.code),
  );
  if (facts.registration.registration && !facts.registration.cancelled)
    effects.push({ code: 'cancel_registration' });
  if (facts.deliveries.pendingDeliveries)
    effects.push({
      code: 'stop_pending_deliveries',
      count: facts.deliveries.pendingDeliveries,
    });
  if (facts.deliveries.serviceIssues)
    effects.push({
      code: 'stop_service_issues',
      count: facts.deliveries.serviceIssues,
    });
  const purge = [...common, ...purgeBlockers(row)];
  if (!flags.purge) purge.push('feature_disabled');
  if (facts.registration.registration) purge.push('event_registration');
  if (facts.dependencies) purge.push('dependency_present');
  const copies = facts.deliveries.creationCopies;
  if (
    facts.deliveries.ambiguous ||
    (copies > 0 && row.initialNotification?.state !== 'created') ||
    (copies === 0 &&
      row.initialNotification?.state === 'created' &&
      !(
        row.lifecycleOperation?.action === 'purge' &&
        row.lifecycleOperation.key === ownKey &&
        ['issues_closed', 'copies_removed', 'absence_verified'].includes(
          row.lifecycleOperation.phase,
        )
      ))
  )
    purge.push('notification_ambiguous');
  if (facts.history || facts.deliveries.history) purge.push('history_present');
  return [
    action({ action: 'trash', effects: orderedEffects(effects) }, common),
    action(
      {
        action: 'purge',
        effects: orderedEffects(
          effects.filter((effect) => effect.code === 'stop_service_issues'),
        ),
      },
      purge,
    ),
  ];
}

// Only a refusal can be inferred from the parent alone. Even a pristine
// document still needs the full, fenced check of every reverse link.
export function purgeBlockers(row: Application) {
  const reasons: string[] = [];
  const init = row.initialNotification;
  const recipients = (init?.audience as { recipients?: unknown } | null)
    ?.recipients;
  if (row.creationProtocolVersion !== 1) reasons.push('history_unverifiable');
  if (
    !['created', 'failed', 'unavailable'].includes(String(init?.state)) ||
    (init?.state === 'created' &&
      (!Array.isArray(recipients) || !recipients.length))
  )
    reasons.push('creation_pending');
  if (
    row.formType === 'event_registration' ||
    row.registrationCancelledAt ||
    row.source?.entityType === 'event' ||
    row.payload?.eventId != null
  )
    reasons.push('event_registration');
  if (
    row.status !== ApplicationStatus.New ||
    row.trash ||
    row.assignedTo ||
    row.notes?.length ||
    row.editRevision ||
    row.coordinatorRevision ||
    row.coordinatorNotice ||
    row.replyRevision ||
    row.visibilityRevision ||
    row.handoff ||
    row.clarifiedContact ||
    row.clarifiedTelegramUsername ||
    row.telegramUsernameOverride ||
    row.visibilityHistory?.length ||
    row.lifecycleReceipts?.some((receipt) => receipt.state === 'completed')
  )
    reasons.push('history_present');
  return reasons;
}
