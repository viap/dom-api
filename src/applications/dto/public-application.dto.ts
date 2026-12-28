import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import { ApplicationStatus } from '@/applications/enums/application-status.enum';
import { editableApplicationFields } from '@/applications/schemas/joi.create-application.schema';

export interface PublicApplicationDto {
  _id: unknown;
  domainId: unknown;
  formType: ApplicationFormType;
  applicant: {
    name: string;
    contacts: Record<string, unknown>[];
    preferredContact?: Record<string, unknown>;
  };
  payload: Record<string, unknown>;
  status: ApplicationStatus;
  notes: Record<string, unknown>[];
  schemaVersion: number;
  createdAt?: Date;
  updatedAt?: Date;
  __v?: number;
  source?: Record<string, unknown>;
}
function pick(value: any, keys: string[]): Record<string, any> {
  return Object.fromEntries(
    keys
      .filter((key) => value?.[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
}
// Only scalar schema-owned payload fields are public. Never copy a nested object
// from a saved document: notification/recovery may already have enriched it.
export function publicApplicationDto(snapshot: any): PublicApplicationDto {
  const applicant = snapshot.applicant;
  const payloadKeys = Object.keys(
    editableApplicationFields(
      snapshot.formType,
      snapshot.schemaVersion,
    )?.describe().keys ?? {},
  );
  const result = {
    ...pick(snapshot, [
      '_id',
      'domainId',
      'formType',
      'status',
      'schemaVersion',
      'createdAt',
      'updatedAt',
      '__v',
    ]),
    applicant: {
      name: applicant.name,
      contacts: (applicant.contacts ?? []).map((contact) =>
        pick(contact, ['_id', 'id', 'network', 'username', 'hidden']),
      ),
      ...(applicant.preferredContact
        ? {
            preferredContact: pick(applicant.preferredContact, [
              'type',
              'username',
              'verification',
              'identityId',
              'usernameSnapshot',
              'verifiedAt',
              'phoneE164',
              'whatsappAvailable',
            ]),
          }
        : {}),
    },
    payload: Object.fromEntries(
      payloadKeys
        .filter(
          (key) =>
            ['string', 'number', 'boolean'].includes(
              typeof snapshot.payload?.[key],
            ) || snapshot.payload?.[key] === null,
        )
        .map((key) => [key, snapshot.payload[key]]),
    ),
    notes: (snapshot.notes ?? []).map((note) =>
      pick(note, ['_id', 'text', 'authorId', 'createdAt']),
    ),
  } as PublicApplicationDto;
  if (snapshot.source) {
    result.source = pick(snapshot.source, ['entityType', 'entityId']);
    if (snapshot.source.utm)
      result.source.utm = Object.fromEntries(
        Object.entries(
          snapshot.source.utm instanceof Map
            ? Object.fromEntries(snapshot.source.utm)
            : snapshot.source.utm,
        ).filter(([, value]) => typeof value === 'string'),
      );
  }
  return result;
}
