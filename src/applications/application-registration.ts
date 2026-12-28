import { Model, mongo, Types } from 'mongoose';
import { Application } from '@/applications/schemas/application.schema';
import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import {
  applicationError,
  publishedApplication,
} from '@/applications/application-inbox-policy';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { getRegistrationAvailability } from '@/events/utils/event-policy';
import { DomainEventDocument } from '@/events/schemas/domain-event.schema';

export function applicationRegistrationIdentity(
  row: Pick<Application, 'formType' | 'source' | 'payload'>,
) {
  const registration = row.formType === ApplicationFormType.EventRegistration;
  const source =
    row.source?.entityType === 'event'
      ? validateObjectId(String(row.source.entityId ?? ''))?.toLowerCase()
      : null;
  const payload = validateObjectId(row.payload?.eventId)?.toLowerCase();
  const ambiguous =
    registration &&
    ((!!source && !!payload && source !== payload) ||
      (!!row.source?.entityType && row.source.entityType !== 'event') ||
      (row.source?.entityId != null && !source) ||
      (row.payload?.eventId != null && !payload) ||
      (!source && !payload));
  return {
    registration,
    ambiguous,
    countedSource: !!source && !ambiguous,
    eventId: registration && !ambiguous ? source ?? payload ?? null : null,
  };
}

/** Shared counting policy: visibility and business status do not restore participation. */
export function activeApplicationRegistrations(
  eventId: string,
): Record<string, unknown> {
  return activeApplicationRegistrationsForEvents([eventId]);
}
export function activeApplicationRegistrationsForEvents(
  eventIds: string[],
): Record<string, unknown> {
  const refs = eventIds.flatMap((eventId) => {
    const id = validateObjectId(eventId);
    if (!id) applicationError(400, 'application_command_invalid');
    return [new Types.ObjectId(id), id];
  });
  return {
    ...publishedApplication(),
    formType: ApplicationFormType.EventRegistration,
    registrationCancelledAt: null,
    'source.entityType': 'event',
    'source.entityId': { $in: refs },
  };
}

/** Aggregation preserves historical string references; query casting would turn
 * both alternatives of the source predicate into ObjectIds. */
export async function countApplicationRegistrations(
  model: Model<any>,
  eventId: string,
) {
  const rows = await model
    .aggregate<{ count: number }>([
      { $match: activeApplicationRegistrations(eventId) },
      { $count: 'count' },
    ])
    .option({ maxTimeMS: 4000 })
    .exec();
  return rows[0]?.count ?? 0;
}

/** Read-only; unlike EventsService.assertRegistrationAvailable it never reconciles dates. */
export async function inspectApplicationRegistration(
  db: mongo.Db,
  row: Application,
  now = new Date(),
) {
  const identity = applicationRegistrationIdentity(row);
  const event = identity.eventId
    ? await db
        .collection('events')
        .findOne({ _id: new Types.ObjectId(identity.eventId) })
    : null;
  const activeCount = identity.eventId
    ? await db
        .collection('applications')
        .countDocuments(activeApplicationRegistrations(identity.eventId))
    : 0;
  return applicationRegistrationFacts(row, event, activeCount, now);
}
export function applicationRegistrationFacts(
  row: Application,
  event: any,
  activeCount: number,
  now = new Date(),
) {
  const identity = applicationRegistrationIdentity(row);
  const availability = event
    ? getRegistrationAvailability({
        event: event as unknown as DomainEventDocument,
        registeredCount: activeCount,
        now,
      })
    : 'closed';
  return {
    ...identity,
    activeCount,
    availability,
    cancelled: !!row.registrationCancelledAt,
    canRestore:
      !!row.registrationCancelledAt &&
      identity.countedSource &&
      !identity.ambiguous &&
      String(event?.domainId) === String(row.domainId) &&
      availability === 'open',
    eventFacts: event && {
      _id: event._id,
      domainId: event.domainId,
      status: event.status,
      registration: event.registration,
      capacity: event.capacity,
      schedule: event.schedule,
      startAt: event.startAt,
      endAt: event.endAt,
      revision: event.__v ?? 0,
      registrationRevision: event.registrationRevision ?? 0,
      registrationOperation: event.registrationOperation,
    },
  };
}
export type ApplicationRegistrationFacts = Awaited<
  ReturnType<typeof inspectApplicationRegistration>
>;
