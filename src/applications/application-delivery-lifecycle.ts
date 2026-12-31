import { validReminderHistory } from '@/therapy-requests/therapy-reminder-delivery';
import { reminderStages } from '@/therapy-requests/therapy-request-assignment';
import { mongo, Types } from 'mongoose';
import { commandDigest } from '@/applications/application-editor';
import { applicationError } from '@/applications/application-inbox-policy';
import { runDeliveryOperation } from '@/applications/application-delivery-operation';
import {
  buildApplicationAdminUrl,
  formatApplicationNotification,
  formatApplicationReplyNotification,
} from '@/applications/application-notification';
import {
  applicationLinks,
  NotificationsService,
} from '@/notifications/notifications.service';
import { NotificationStatuses } from '@/notifications/enums/notification-statuses.enum';
import type { ApplicationNotificationRoutesService } from '@/applications/notification-routing/application-notification-routes.service';
import { NotificationTypes } from '@/notifications/enums/notification-types.enum';

export const assignmentCollection = 'applicationassignmentdeliveries';
export const messageCollection = 'application_messages';
export const deliveryVersion = (kind: string, row: mongo.Document) =>
  commandDigest([
    kind,
    String(row._id),
    row.status,
    row.claimedAt,
    row.grantedAt,
    row.expiresAt,
    row.result,
    row.reconciliation,
    row.telegramMessageId,
    row.deliveryErrorCode,
  ]);

export async function hasPendingApplicationReplies(
  db: mongo.Db,
  id: Types.ObjectId,
) {
  return !!(await db.collection(messageCollection).findOne(
    {
      applicationId: id,
      direction: 'inbound',
      replyEffect: 'pending',
    },
    { projection: { _id: 1 } },
  ));
}

function referencesApplication(row: mongo.Document, id: Types.ObjectId) {
  return (
    row.applicationReferences?.some(
      (value: unknown) => String(value) === String(id),
    ) ||
    String(row.applicationEvent?.applicationId) === String(id) ||
    applicationLinks(row).some((value) => value.equals(id))
  );
}

async function notificationCopies(db: mongo.Db, id: Types.ObjectId) {
  // Legacy links cannot prove trusted provenance. They are blockers, never
  // silently adopted or removed as a technical copy.
  // Предварительный поиск учитывает URL-кодирование ID; точную связь
  // ниже подтверждает общий парсер, а не совпадение текста.
  const encodedId = [...String(id)]
    .map((character) => {
      const byte = character.charCodeAt(0).toString(16);
      // Для цифр регистр не имеет значения. Не дублируем ветку регулярного выражения.
      const escaped = character >= 'a' ? `[46]${byte[1]}` : byte;
      return `(?:${character}|%${escaped})`;
    })
    .join('');
  const linked = await db
    .collection('notifications')
    .find({
      $or: [
        { 'applicationEvent.applicationId': { $in: [id, String(id)] } },
        {
          'applicationEvent.kind': 'creation',
          'applicationEvent.eventId': String(id),
        },
        { applicationReferences: { $in: [id, String(id)] } },
        { 'messageEntities.url': { $regex: encodedId, $options: 'i' } },
        { message: { $regex: encodedId, $options: 'i' } },
        { title: { $regex: encodedId, $options: 'i' } },
      ],
    })
    .toArray();
  const exact = linked.filter(
    (row) =>
      row.applicationEvent?.version === 1 &&
      row.applicationEvent.applicationId instanceof Types.ObjectId &&
      row.applicationEvent.applicationId.equals(id) &&
      (row.applicationEvent.kind === 'reply' ||
        (row.applicationEvent.kind === 'creation' &&
          row.applicationEvent.eventId === String(id))),
  );
  const ambiguous =
    linked.some(
      (row) =>
        !exact.includes(row) &&
        (referencesApplication(row, id) ||
          (row.applicationEvent?.kind === 'creation' &&
            row.applicationEvent.eventId === String(id))),
    ) ||
    exact.some(
      (row: mongo.Document) =>
        row.applicationReferences?.some(
          (ref: unknown) => String(ref) !== String(id),
        ) || applicationLinks(row).some((ref) => !ref.equals(id)),
    );
  return {
    exact,
    ambiguous,
    // Одна выдача разрешает весь текст по notificationId, включая все ссылки.
    // Показываем в preview тот же набор, который фактически остановит trash.
    // Доверенная ссылка для остановки не даёт права на удаление копии.
    closable: linked
      .filter(
        (row) =>
          exact.includes(row) ||
          row.applicationReferences?.some(
            (ref: unknown) => String(ref) === String(id),
          ),
      )
      .sort((left, right) => String(left._id).localeCompare(String(right._id))),
  };
}

function sameAudience(a: unknown[] = [], b: unknown[] = []) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    JSON.stringify(a.map(String).sort()) ===
      JSON.stringify(b.map(String).sort())
  );
}
function assignmentNotices(parent: mongo.Document | null) {
  return [
    [
      'coordinatorNotice',
      'coordinator',
      parent?.coordinatorNotice,
      parent?.coordinatorRevision ?? 0,
    ],
    [
      'handoff.notice',
      'psychologist',
      parent?.handoff?.notice,
      parent?.handoff?.revision,
    ],
    [
      'handoff.followup',
      'followup',
      parent?.handoff?.followup,
      parent?.handoff?.revision,
    ],
  ] as const;
}

export function deliveryHistoryCursor(
  db: mongo.Db,
  collection: typeof messageCollection | typeof assignmentCollection,
  id: Types.ObjectId,
) {
  return db
    .collection(collection)
    .find({ applicationId: { $in: [id, String(id)] } })
    .sort({ _id: 1 });
}

export async function inspectApplicationDeliveries(
  db: mongo.Db,
  id: Types.ObjectId,
) {
  const [messages, assignments, copies, parent] = await Promise.all([
    deliveryHistoryCursor(db, messageCollection, id).toArray(),
    deliveryHistoryCursor(db, assignmentCollection, id).toArray(),
    notificationCopies(db, id),
    db.collection('applications').findOne({ _id: id }),
  ]);
  const reconciliations: Array<{
    kind: 'message' | 'assignment';
    deliveryId: string;
    version: string;
    state: 'sending' | 'unknown';
    canReconcile: boolean;
  }> = [];
  for (const row of messages) {
    if (
      row.direction !== 'outbound' ||
      row.reconciliation ||
      !['sending', 'unknown'].includes(row.status)
    )
      continue;
    reconciliations.push({
      kind: 'message',
      deliveryId: String(row._id),
      version: deliveryVersion('message', row),
      state: row.status,
      canReconcile: row.status === 'unknown',
    });
  }
  for (const row of assignments) {
    if (
      !row.grantedAt ||
      row.reconciliation ||
      (row.result && row.result.outcome !== 'unknown')
    )
      continue;
    const state = row.result?.outcome === 'unknown' ? 'unknown' : 'sending';
    reconciliations.push({
      kind: 'assignment',
      deliveryId: String(row._id),
      version: deliveryVersion('assignment', row),
      state,
      canReconcile: state === 'unknown',
    });
  }
  reconciliations.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) || a.deliveryId.localeCompare(b.deliveryId),
  );
  const notices = assignmentNotices(parent);
  let brokenAssignment = notices.some(
    ([, duty, notice, revision]) =>
      ['claimed', 'unknown'].includes(notice?.state) &&
      !assignments.some(
        (row) =>
          row._id === notice.claimId &&
          row.applicationId === String(id) &&
          row.grantedAt &&
          Array.isArray(row.parts) &&
          row.parts.some(
            (part: mongo.Document) =>
              part?.duty === duty && part.revision === revision,
          ),
      ),
  );
  if (
    parent?.handoff?.requestId &&
    Types.ObjectId.isValid(parent.handoff.requestId)
  ) {
    const request = await db
      .collection('therapyrequests')
      .findOne({ _id: new Types.ObjectId(parent.handoff.requestId) });
    for (const stage of reminderStages) {
      const notice = request?.reminders?.[stage];
      if (!['claimed', 'unknown'].includes(notice?.state)) continue;
      const attempt = assignments.find((row) => row._id === notice.claimId);
      if (
        !attempt?.grantedAt ||
        !(await validReminderHistory(db, attempt, parent))
      )
        brokenAssignment = true;
    }
  }
  const primary = copies.exact.filter(
    (row) => row.applicationEvent.kind === 'creation',
  );
  const audience = parent?.initialNotification?.audience;
  const changedAudience = primary.some(
    (row) =>
      !audience ||
      !sameAudience(row.recipients, audience.recipients) ||
      !sameAudience(row.roles, audience.roles),
  );
  const ambiguous = copies.ambiguous || primary.length > 1 || changedAudience;
  return {
    creationCopies: primary.length,
    unresolvedNotices: brokenAssignment,
    pendingReplies: messages.some((row) => row.replyEffect === 'pending'),
    pendingDeliveries:
      messages.filter((row) => row.status === 'pending').length +
      notices.filter(([, , notice]) =>
        ['pending', 'retryable'].includes(notice?.state),
      ).length,
    serviceIssues:
      copies.closable.filter((row) => !row.dispatchClosed).length +
      (parent?.initialNotification?.state === 'pending' ? 1 : 0) +
      messages.filter((row) => row.notification?.state === 'pending').length,
    history:
      messages.length > 0 ||
      assignments.length > 0 ||
      copies.exact.some((row) => row.applicationEvent.kind !== 'creation'),
    ambiguous,
    reconciliations,
    version: commandDigest([
      messages.map((row) => [
        String(row._id),
        row.status,
        row.replyEffect,
        row.notification,
        row.reconciliation,
      ]),
      assignments.map((row) => [
        row._id,
        row.grantedAt,
        row.result,
        row.reconciliation,
      ]),
      copies.closable.map((row) => [
        String(row._id),
        row.applicationReferences,
        row.dispatchClosed,
        row.received,
      ]),
      ambiguous,
      brokenAssignment,
      parent?.initialNotification,
    ]),
  };
}

async function lifecycleOwner(
  db: mongo.Db,
  id: Types.ObjectId,
  key: string,
  purge = false,
  generation?: number,
) {
  const parent = await db.collection('applications').findOne({
    _id: id,
    'lifecycleOperation.key': key,
    ...(generation == null
      ? {}
      : {
          'lifecycleOperation.generation': generation,
          lifecycleGeneration: generation,
        }),
    'lifecycleOperation.phase': purge
      ? { $in: ['issues_closed', 'copies_removed'] }
      : 'admitted',
    ...(purge ? { 'lifecycleOperation.action': 'purge' } : {}),
    replyOperation: null,
    deliveryOperation: null,
  });
  if (!parent) applicationError(409, 'application_busy');
  return parent;
}

export async function closeApplicationDeliveries(
  db: mongo.Db,
  id: Types.ObjectId,
  key: string,
  generation?: number,
) {
  const parent = await lifecycleOwner(db, id, key, false, generation);
  const inspection = await inspectApplicationDeliveries(db, id);
  if (inspection.unresolvedNotices || inspection.reconciliations.length)
    applicationError(409, 'application_delivery_unresolved');
  if (parent.lifecycleOperation.action === 'purge') {
    if (inspection.ambiguous || inspection.history || inspection.pendingReplies)
      applicationError(409, 'application_removal_forbidden');
    // A clean application has no messages or personal assignments to close.
    await db.collection('notifications').updateMany(
      {
        'applicationEvent.applicationId': id,
        'applicationEvent.kind': 'creation',
        'applicationEvent.version': 1,
        'applicationEvent.eventId': String(id),
      },
      { $set: { dispatchClosed: true, status: NotificationStatuses.INACTIVE } },
    );
    return;
  }
  const set: Record<string, unknown> = {};
  for (const [path, duty, notice, revision] of assignmentNotices(parent)) {
    if (!['pending', 'retryable', 'claimed', 'unknown'].includes(notice?.state))
      continue;
    if (['claimed', 'unknown'].includes(notice.state)) {
      const delivery = await db.collection<any>(assignmentCollection).findOne({
        _id: notice.claimId,
        applicationId: String(id),
        parts: { $elemMatch: { duty, revision } },
      });
      if (
        !delivery?.grantedAt ||
        (!delivery.result && !delivery.reconciliation)
      )
        applicationError(409, 'application_delivery_unresolved');
      // A terminal report can be durable before the parent update succeeds.
      // Reconciliation wins over late reports. Never schedule a retry on restore.
      if (
        !delivery.reconciliation &&
        ['sent', 'failed'].includes(delivery.result?.outcome)
      ) {
        set[`${path}.state`] = delivery.result.outcome;
        set[`${path}.retryAt`] = null;
        continue;
      }
    }
    set[`${path}.state`] = 'failed';
    set[`${path}.errorCode`] = 'application_trashed';
  }
  await db.collection(messageCollection).updateMany(
    { applicationId: id, status: 'pending' },
    {
      $set: {
        status: 'failed',
        deliveryErrorCode: 'application_trashed',
        updatedAt: new Date(),
      },
    },
  );
  if (parent.initialNotification?.state === 'pending')
    set['initialNotification.state'] = 'cancelled';
  if (Object.keys(set).length)
    await db.collection('applications').updateOne(
      {
        _id: id,
        'lifecycleOperation.key': key,
        'lifecycleOperation.phase': 'admitted',
      },
      { $set: set },
    );
  await db.collection(messageCollection).updateMany(
    { applicationId: id, 'notification.state': 'pending' },
    {
      $set: { 'notification.state': 'cancelled' },
    },
  );
  const copies = await notificationCopies(db, id);
  await db.collection('notifications').updateMany(
    {
      _id: {
        $in: copies.closable.map((row) => row._id),
      },
    },
    {
      $set: { dispatchClosed: true, status: NotificationStatuses.INACTIVE },
    },
  );
}

export async function removeApplicationNotificationCopies(
  db: mongo.Db,
  id: Types.ObjectId,
  key: string,
  generation?: number,
) {
  await lifecycleOwner(db, id, key, true, generation);
  const inspection = await inspectApplicationDeliveries(db, id);
  if (
    inspection.unresolvedNotices ||
    inspection.history ||
    inspection.ambiguous ||
    inspection.pendingReplies ||
    inspection.reconciliations.length
  )
    applicationError(409, 'application_removal_forbidden');
  const { exact } = await notificationCopies(db, id);
  await db.collection('notifications').deleteMany({
    _id: { $in: exact.map((row) => row._id) },
    dispatchClosed: true,
    'applicationEvent.version': 1,
    'applicationEvent.kind': 'creation',
    'applicationEvent.eventId': String(id),
    'applicationEvent.applicationId': id,
  });
}

export async function initializeApplicationNotification(
  db: mongo.Db,
  id: Types.ObjectId,
  notificationService: NotificationsService,
  routesService: ApplicationNotificationRoutesService,
  targetTitle: string | null,
  publicWebUrl: string,
): Promise<void> {
  // Older creation mocks have no native connection or trusted-event method.
  // They must not turn a successful intake into a failed public POST.
  if (
    !db ||
    !notificationService?.createApplicationEvent ||
    !routesService?.resolveAudience
  )
    return;
  if (
    await db
      .collection('events')
      .findOne(
        { 'registrationOperation.applicationId': String(id) },
        { projection: { _id: 1 } },
      )
  )
    return;
  await runDeliveryOperation(
    db,
    id,
    'notification',
    { kind: 'creation', eventId: String(id) },
    async () => {
      await finishApplicationNotification(
        db,
        id,
        notificationService,
        routesService,
        publicWebUrl,
        undefined,
        targetTitle,
      );
    },
  );
}

export async function finishApplicationNotification(
  db: mongo.Db,
  id: Types.ObjectId,
  notifications: NotificationsService,
  routes: ApplicationNotificationRoutesService,
  publicWebUrl: string,
  inboundId?: Types.ObjectId,
  targetTitle?: string | null,
) {
  const parents = db.collection('applications');
  const parent = await parents.findOne({
    _id: id,
    intakePending: { $exists: false },
  });
  if (!parent) return;
  const source = inboundId ? db.collection(messageCollection) : parents;
  const sourceId = inboundId ?? id;
  const field = inboundId ? 'notification' : 'initialNotification';
  let row = inboundId ? await source.findOne({ _id: sourceId }) : parent;
  if (row?.[field]?.state !== 'pending') return;
  const event = {
    version: 1 as const,
    kind: inboundId ? ('reply' as const) : ('creation' as const),
    eventId: String(sourceId),
    applicationId: id,
  };
  const filter = { _id: sourceId, [`${field}.state`]: 'pending' };
  const existing = await db.collection('notifications').findOne({
    'applicationEvent.kind': event.kind,
    'applicationEvent.eventId': event.eventId,
  });
  if (
    existing &&
    String(existing.applicationEvent.applicationId) !== String(id)
  )
    applicationError(409, 'application_operation_conflict');
  if (existing) {
    const audience = row[field].audience;
    if (
      !audience ||
      !sameAudience(existing.recipients ?? [], audience.recipients ?? []) ||
      !sameAudience(existing.roles ?? [], audience.roles ?? [])
    )
      applicationError(409, 'application_operation_conflict');
  }
  const cancelled =
    !!parent.trash ||
    (inboundId &&
      (row[field].visibilityRevision ?? 0) !==
        (parent.visibilityRevision ?? 0));
  if (cancelled) {
    if (existing)
      await db.collection('notifications').updateOne(
        { _id: existing._id },
        {
          $set: {
            dispatchClosed: true,
            status: NotificationStatuses.INACTIVE,
          },
        },
      );
    await source.updateOne(filter, {
      $set: { [`${field}.state`]: 'cancelled' },
    });
    return;
  }
  if (existing) {
    await source.updateOne(filter, {
      $set: { [`${field}.state`]: 'created' },
      $unset: { [`${field}.targetTitle`]: '' },
    });
    return;
  }
  if (!row[field].audience) {
    const audience = await routes.resolveAudience(parent.formType);
    if (audience.mode === 'unavailable' || !audience.recipientIds.length) {
      await source.updateOne(filter, {
        $set: { [`${field}.state`]: 'unavailable' },
      });
      return;
    }
    await source.updateOne(
      { ...filter, [`${field}.audience`]: null },
      {
        $set: {
          [`${field}.audience`]: {
            roles: audience.roles,
            recipients: audience.recipientIds,
          },
        },
      },
    );
    row = await source.findOne({ _id: sourceId });
  }
  const audience = row[field].audience;
  const applicationUrl = buildApplicationAdminUrl(publicWebUrl, String(id));
  const content = inboundId
    ? formatApplicationReplyNotification({
        applicantName: parent.applicant.name,
        applicationUrl,
      })
    : formatApplicationNotification({
        formType: parent.formType,
        applicantName: parent.applicant.name,
        targetTitle: targetTitle ?? row[field].targetTitle,
        publicWebOrigin: publicWebUrl,
        applicationUrl,
      });
  const created = await notifications.createApplicationEvent(
    { type: NotificationTypes.MESSAGE, ...content, ...audience },
    event,
  );
  // false is a terminal refusal only after checking that no insert happened.
  const confirmed =
    created ||
    (await db.collection('notifications').findOne({
      'applicationEvent.kind': event.kind,
      'applicationEvent.eventId': event.eventId,
    }));
  await source.updateOne(filter, {
    $set: { [`${field}.state`]: confirmed ? 'created' : 'failed' },
    $unset: { [`${field}.targetTitle`]: '' },
  });
}
