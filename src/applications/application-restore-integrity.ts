import { validReminderHistory } from '@/therapy-requests/therapy-reminder-delivery';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import {
  isLinkedArchivedRequest,
  reminderStages,
} from '@/therapy-requests/therapy-request-assignment';
import { mongo } from 'mongoose';
import type { Application } from '@/applications/schemas/application.schema';
import { applicationRegistrationIdentity } from '@/applications/application-registration';
import {
  inboxApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import { applicationLinks } from '@/notifications/notifications.service';

/** Offline R28 check. The caller must keep all writers and senders stopped.
 * Counts are per offending row (or reference), not a list of personal data.
 * Database/read failures propagate: an incomplete scan is never a clean result.
 */
export async function restoreIntegrity(
  db: mongo.Db,
  removedCopies = new Set<string>(),
): Promise<Record<string, number>> {
  const issues: Record<string, number> = {};
  const flag = (code: string) => {
    issues[code] = (issues[code] ?? 0) + 1;
  };
  const same = (a: unknown, b: unknown) =>
    a != null && b != null && String(a) === String(b);
  const collection = (name: string) => db.collection<mongo.Document>(name);
  const lookup = async (name: string, value: unknown) => {
    if (typeof value !== 'string' && !(value instanceof mongo.ObjectId))
      return null;
    const refs: (string | mongo.ObjectId)[] = [value];
    if (typeof value === 'string' && mongo.ObjectId.isValid(value))
      refs.push(new mongo.ObjectId(value));
    if (value instanceof mongo.ObjectId) refs.push(value.toHexString());
    return collection(name).findOne({
      _id: { $in: refs },
    } as mongo.Filter<mongo.Document>);
  };
  const scan = async (
    name: string,
    visit: (row: mongo.Document) => Promise<void>,
  ) => {
    const cursor = collection(name).find({}).batchSize(100);
    try {
      for await (const row of cursor) await visit(row);
    } finally {
      await cursor.close();
    }
  };
  const notices = (a: mongo.Document) => [
    {
      duty: 'coordinator',
      notice: a.coordinatorNotice,
      revision: a.coordinatorRevision ?? 0,
    },
    {
      duty: 'psychologist',
      notice: a.handoff?.notice,
      revision: a.handoff?.revision,
    },
    {
      duty: 'followup',
      notice: a.handoff?.followup,
      revision: a.handoff?.revision,
    },
  ];
  const handoffMatches = (a: mongo.Document, r: mongo.Document) =>
    same(a.handoff?.requestId, r._id) &&
    same(r.sourceApplicationId, a._id) &&
    a.handoff?.revision === r.websiteHandoff?.revision &&
    a.handoff?.state === r.websiteHandoff?.state &&
    (!a.handoff?.psychologistId ||
      same(a.handoff.psychologistId, r.psychologist)) &&
    (a.handoff?.state === 'accepted') === (r.accepted === true) &&
    (r.status !== 'archived' ||
      r.accepted === true ||
      (isLinkedArchivedRequest(r) &&
        !r.psychologist &&
        !r.assignedAt &&
        ['revoked', 'needs_psychologist'].includes(a.handoff.state)));
  const notificationExists = async (
    kind: string,
    id: unknown,
    applicationId: unknown,
  ) =>
    !!(await collection('notifications').findOne(
      {
        'applicationEvent.version': 1,
        'applicationEvent.kind': kind,
        'applicationEvent.eventId': String(id),
        'applicationEvent.applicationId': {
          $in: [applicationId, String(applicationId)],
        },
      },
      { projection: { _id: 1 } },
    ));

  let visible = 0;
  await scan('applications', async (a) => {
    // Presence, including null, excludes an intake placeholder from inbox reads.
    if (Object.prototype.hasOwnProperty.call(a, 'intakePending'))
      flag('intake_pending');
    else if (a.trash == null) visible++;
    for (const marker of Object.keys(unownedApplication()))
      if (a[marker] != null) flag(`unfinished_${marker}`);
    if (
      a.trash != null &&
      (!(a.trash.at instanceof Date) ||
        !a.trash.actorId ||
        !a.trash.operationId)
    )
      flag('hidden_record');
    if (a.handoff?.requestId) {
      const request = await lookup('therapyrequests', a.handoff.requestId);
      if (
        (!request &&
          !(
            a.handoff.state === 'revoked' &&
            a.handoff.reason === 'deleted' &&
            a.handoff.deletedRequest?.requestId === a.handoff.requestId
          )) ||
        (request && !handoffMatches(a, request))
      )
        flag('handoff');
    } else if (['awaiting', 'accepted'].includes(a.handoff?.state))
      flag('handoff');
    const identity = applicationRegistrationIdentity(
      a as unknown as Application,
    );
    if (identity.registration) {
      const event = await lookup('events', identity.eventId);
      if (
        identity.ambiguous ||
        !event ||
        !same(event.domainId, a.domainId) ||
        (a.trash != null && !a.registrationCancelledAt)
      )
        flag('registration');
    }
    if (a.assignedTo != null && !(await lookup('users', a.assignedTo)))
      flag('assignment');
    for (const { duty, notice, revision } of notices(a)) {
      if (!notice) continue;
      if (
        a.trash != null &&
        ['pending', 'retryable', 'claimed', 'unknown'].includes(notice.state)
      )
        flag('hidden_assignment');
      if (!['claimed', 'unknown'].includes(notice.state)) continue;
      const delivery = await lookup(
        'applicationassignmentdeliveries',
        notice.claimId,
      );
      if (
        !delivery ||
        !same(delivery.applicationId, a._id) ||
        !delivery.grantedAt ||
        !Array.isArray(delivery.parts) ||
        !delivery.parts.some(
          (part: mongo.Document) =>
            part.duty === duty && part.revision === revision,
        )
      )
        flag('assignment');
    }
    // Pending notification creation on a fresh visible intake is valid queue work.
    if (a.trash != null && a.initialNotification?.state === 'pending')
      flag('hidden_queue');
    if (
      a.initialNotification?.state === 'created' &&
      !removedCopies.has(String(a._id)) &&
      !(await notificationExists('creation', a._id, a._id))
    )
      flag('queue');
  });
  if (
    visible !==
    (await collection('applications').countDocuments(inboxApplication()))
  )
    flag('visibility');

  await scan('applicationeditoroperations', async (r) => {
    // Legacy receipts stored identity only in their result; a new application
    // need not have any receipt until its first editor command.
    const id = r.applicationId ?? r.result?._id;
    if (
      !id ||
      !(await lookup('applications', id)) ||
      (r.result?._id != null && !same(r.result._id, id))
    )
      flag('receipt');
    if (!r.result && !r.errorCode) flag('receipt_pending');
  });
  await scan('application_messages', async (m) => {
    const parent = await lookup('applications', m.applicationId);
    if (!parent) flag('message');
    if (m.replySourceId != null) {
      const source = await lookup('application_messages', m.replySourceId);
      if (
        !source ||
        source.direction !== 'outbound' ||
        !same(source.applicationId, m.applicationId) ||
        !same(source.telegramIdentityId, m.telegramIdentityId)
      )
        flag('message_reply');
    }
    if (m.replyEffect === 'pending') flag('reply_pending');
    if (m.status === 'sending' || (m.status === 'unknown' && !m.reconciliation))
      flag('message_unresolved');
    if (
      parent?.trash != null &&
      (m.status === 'pending' || m.notification?.state === 'pending')
    )
      flag('hidden_message');
    if (
      m.notification?.state === 'created' &&
      !(await notificationExists('reply', m._id, m.applicationId))
    )
      flag('queue');
  });
  await scan('applicationassignmentdeliveries', async (d) => {
    const parent = await lookup('applications', d.applicationId);
    if (!parent || !Array.isArray(d.parts) || !d.parts.length)
      flag('assignment');
    else if (d.channel === reminderCapability) {
      if (
        (d.grantedAt || d.result?.outcome !== 'not_called') &&
        !(await validReminderHistory(db, d, parent))
      )
        flag('assignment_revision');
    } else
      for (const part of d.parts) {
        const current = notices(parent).find(
          (entry) => entry.duty === part?.duty,
        );
        // Old grants remain history after reassignment; only future revisions are broken.
        if (
          !current ||
          !Number.isInteger(part.revision) ||
          part.revision < 0 ||
          part.revision > (current.revision ?? 0)
        )
          flag('assignment_revision');
      }
    if (
      d.grantedAt &&
      !d.reconciliation &&
      (!d.result || d.result.outcome === 'unknown')
    )
      flag('assignment_unresolved');
    if (d.result && !d.reportAppliedAt) flag('assignment_report_pending');
  });
  await scan('therapyrequests', async (r) => {
    if (r.sourceApplicationId == null) return;
    const parent = await lookup('applications', r.sourceApplicationId);
    if (!parent || !handoffMatches(parent, r)) flag('reverse_handoff');
    if (r.acceptancePending) flag('handoff_pending');
    for (const stage of reminderStages) {
      const notice = r.reminders?.[stage];
      if (!['claimed', 'unknown'].includes(notice?.state)) continue;
      const attempt = await lookup(
        'applicationassignmentdeliveries',
        notice.claimId,
      );
      if (
        !attempt ||
        !attempt.grantedAt ||
        !(await validReminderHistory(db, attempt, parent))
      )
        flag('reminder_attempt');
    }
  });
  await scan('events', async (e) => {
    if (e.registrationOperation != null) flag('registration_pending');
  });
  await scan('notifications', async (n) => {
    const refs = new Map<string, unknown>();
    for (const ref of applicationLinks(n)) refs.set(String(ref), ref);
    if (
      n.applicationReferences != null &&
      !Array.isArray(n.applicationReferences)
    )
      flag('queue');
    for (const ref of Array.isArray(n.applicationReferences)
      ? n.applicationReferences
      : [])
      refs.set(String(ref), ref);
    const event = n.applicationEvent;
    if (event) refs.set(String(event.applicationId), event.applicationId);
    for (const ref of refs.values()) {
      const parent = await lookup('applications', ref);
      if (!parent) flag('queue');
      // Closed IDs remain closed even when all parents have since been restored.
      if (parent?.trash != null && !n.dispatchClosed) flag('hidden_queue');
    }
    if (event) {
      if (event.version !== 1 || !['creation', 'reply'].includes(event.kind))
        flag('queue_event');
      else if (event.kind === 'creation') {
        if (!same(event.eventId, event.applicationId)) flag('queue_event');
      } else {
        const reply = await lookup('application_messages', event.eventId);
        if (
          !reply ||
          reply.direction !== 'inbound' ||
          !same(reply.applicationId, event.applicationId)
        )
          flag('queue_event');
      }
    }
    // Stored active status on a closed historical ID is masked by the public
    // dispatch policy, so it alone is not a broken link or permission to reopen.
  });
  return issues;
}
