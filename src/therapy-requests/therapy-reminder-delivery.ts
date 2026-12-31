import { mongo } from 'mongoose';
import { oid, rawId } from '@/psychologists/course-records';
import { reminderStages } from '@/therapy-requests/therapy-request-assignment';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';

export function reminderAttemptMatches(
  attempt: mongo.Document,
  key: mongo.Document,
) {
  return (
    attempt.channel === reminderCapability &&
    attempt.requestId === key.requestId &&
    attempt.assignmentRevision === key.assignmentRevision &&
    attempt.stage === key.stage &&
    attempt._id === key.claimId
  );
}
export async function validReminderHistory(
  db: mongo.Db,
  attempt: mongo.Document,
  parent?: mongo.Document,
) {
  if (
    attempt.channel !== reminderCapability ||
    !rawId(attempt.requestId) ||
    !Number.isSafeInteger(attempt.assignmentRevision) ||
    attempt.assignmentRevision < 1 ||
    !reminderStages.includes(attempt.stage) ||
    attempt.parts?.length !== 1 ||
    attempt.parts[0].duty !== attempt.stage ||
    !Number.isSafeInteger(attempt.parts[0].revision) ||
    attempt.parts[0].revision < 1
  )
    return false;
  const app =
    parent ??
    (await db
      .collection('applications')
      .findOne({ _id: oid(attempt.applicationId) }));
  if (!app || app.handoff?.requestId !== attempt.requestId) return false;
  const row = await db
    .collection('therapyrequests')
    .findOne({ _id: oid(attempt.requestId) });
  if (!row)
    return (
      app.handoff.state === 'revoked' &&
      app.handoff.reason === 'deleted' &&
      app.handoff.deletedRequest?.requestId === attempt.requestId &&
      app.handoff.deletedRequest.deliveries?.some(
        (proof: mongo.Document) =>
          proof.claimId === attempt._id &&
          proof.handoffRevision === attempt.parts[0].revision &&
          proof.assignmentRevision === attempt.assignmentRevision,
      )
    );
  if (
    rawId(row.sourceApplicationId) !== String(app._id) ||
    attempt.parts[0].revision > app.handoff.revision ||
    attempt.assignmentRevision > row.assignmentRevision
  )
    return false;
  return (
    row.reminderHistory?.some(
      (proof: mongo.Document) =>
        proof.claimId === attempt._id &&
        proof.requestId === attempt.requestId &&
        proof.assignmentRevision === attempt.assignmentRevision &&
        proof.stage === attempt.stage &&
        proof.handoffRevision === attempt.parts[0].revision &&
        proof.userId === attempt.userId &&
        proof.telegramId === attempt.telegramId,
    ) === true
  );
}
