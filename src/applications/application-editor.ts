import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Role } from '@/roles/enums/roles.enum';
import { editableApplicationFields } from './schemas/joi.create-application.schema';
import { ApplicationFormType } from './enums/application-form-type.enum';
import { ApplicationStatus } from './enums/application-status.enum';
import { Application } from './schemas/application.schema';
import { UpdateApplicationDto } from './dto/update-application.dto';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import { PreferredContactType } from './types/preferred-contact.type';

export const coordinatorRoles = [
  Role.Admin,
  Role.Editor,
  Role.Psychologist,
  Role.Accountant,
];

export const canCoordinate = (roles: Role[] = []) =>
  coordinatorRoles.some((role) => roles.includes(role));

export const canManageApplication = (roles: Role[] = []) =>
  roles.includes(Role.Admin) || roles.includes(Role.Editor);

export const isClosedApplication = (status: ApplicationStatus) =>
  status === ApplicationStatus.Rejected ||
  status === ApplicationStatus.Archived;

export const assignmentDelayMs = 15_000;

export type ClarifiedContact =
  | { type: 'telegram'; username: string }
  | { type: 'phone'; phoneE164: string; whatsappAvailable: boolean };

export type DirectContact = ClarifiedContact & {
  provenance: 'preferred' | 'legacy' | 'clarified';
  verified?: boolean;
};

export interface HandoffContacts {
  contact: DirectContact;
  secondaryContact?: DirectContact;
}

type ContactApplication = Pick<
  Application,
  | 'applicant'
  | 'clarifiedContact'
  | 'clarifiedTelegramUsername'
  | 'telegramUsernameOverride'
>;

export function normalizeTelegramUsername(value?: string | null) {
  const username = value?.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{5,32}$/.test(username ?? '') ? username : undefined;
}

function normalizePhone(value?: string) {
  const normalized = value?.trim().replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{6,14}$/.test(normalized ?? '') ? normalized : undefined;
}

export function applicationTelegramContact(application: ContactApplication): {
  connected: boolean;
  username?: string;
  provenance: DirectContact['provenance'];
} {
  const preferred = application.applicant?.preferredContact;
  if (preferred?.type === PreferredContactType.TelegramIdentity) {
    return {
      connected: true,
      username: normalizeTelegramUsername(preferred.usernameSnapshot),
      provenance: 'preferred',
    };
  }

  const clarified = application.clarifiedContact;
  const selected =
    clarified?.type === 'telegram'
      ? normalizeTelegramUsername(clarified.username)
      : undefined;
  if (selected || application.telegramUsernameOverride !== undefined) {
    return {
      connected: false,
      username:
        selected ??
        normalizeTelegramUsername(application.telegramUsernameOverride),
      provenance: 'clarified',
    };
  }
  const legacyCorrection = normalizeTelegramUsername(
    application.clarifiedTelegramUsername,
  );
  if (legacyCorrection) {
    return {
      connected: false,
      username: legacyCorrection,
      provenance: 'clarified',
    };
  }
  const submitted =
    preferred?.type === PreferredContactType.TelegramUsername
      ? normalizeTelegramUsername(preferred.username)
      : undefined;
  if (submitted) {
    return { connected: false, username: submitted, provenance: 'preferred' };
  }

  const username = (application.applicant?.contacts ?? [])
    .filter(
      ({ network, hidden }) => network === SocialNetworks.Telegram && !hidden,
    )
    .map((contact) => normalizeTelegramUsername(contact.username))
    .find(Boolean);
  return { connected: false, username, provenance: 'legacy' };
}

export function intakePhoneContact(
  application: Pick<Application, 'applicant'>,
): DirectContact | undefined {
  const preferred = application.applicant?.preferredContact;
  if (preferred?.type === PreferredContactType.Phone) {
    const phoneE164 = normalizePhone(preferred.phoneE164);
    if (phoneE164) return { ...preferred, phoneE164, provenance: 'preferred' };
  }

  const contacts = (application.applicant?.contacts ?? []).filter(
    ({ hidden }) => !hidden,
  );
  for (const contact of contacts) {
    if (
      contact.network === SocialNetworks.Phone ||
      contact.network === SocialNetworks.WhatsApp
    ) {
      const phoneE164 = normalizePhone(contact.username);
      if (phoneE164)
        return {
          type: 'phone',
          phoneE164,
          provenance: 'legacy',
          whatsappAvailable: contacts.some(
            (entry) =>
              entry.network === SocialNetworks.WhatsApp &&
              normalizePhone(entry.username) === phoneE164,
          ),
        };
    }
  }
}

function additionalPhoneContact(
  contact?: ClarifiedContact | null,
): DirectContact | undefined {
  if (contact?.type !== 'phone') return undefined;
  const phoneE164 = normalizePhone(contact.phoneE164);
  if (!phoneE164) return undefined;
  return { ...contact, phoneE164, provenance: 'clarified', verified: false };
}

export function handoffContacts(
  application: ContactApplication,
): HandoffContacts | undefined {
  const { connected, username, provenance } =
    applicationTelegramContact(application);
  const telegram: DirectContact | undefined = username
    ? { type: 'telegram', username, provenance, verified: connected }
    : undefined;
  const phone = intakePhoneContact(application);
  const availablePhone =
    phone ?? additionalPhoneContact(application.clarifiedContact);
  if (!telegram) return availablePhone && { contact: availablePhone };
  if (!availablePhone) return { contact: telegram };
  if (phone && primaryContact(application, phone, telegram) === phone)
    return { contact: phone, secondaryContact: telegram };
  return { contact: telegram, secondaryContact: availablePhone };
}

export function directContact(application: ContactApplication) {
  return handoffContacts(application)?.contact;
}

function primaryContact(
  application: ContactApplication,
  phone: DirectContact,
  telegram: DirectContact,
): DirectContact {
  if (telegram.verified || application.clarifiedContact?.type === 'telegram')
    return telegram;
  const preferred = application.applicant?.preferredContact;
  if (
    preferred?.type === PreferredContactType.Phone &&
    phone.provenance === 'preferred'
  ) {
    return phone;
  }
  if (preferred?.type === PreferredContactType.TelegramUsername)
    return telegram;
  const firstLegacy = (application.applicant?.contacts ?? []).find(
    ({ network, hidden, username }) =>
      !hidden &&
      (network === SocialNetworks.Telegram
        ? !!normalizeTelegramUsername(username)
        : [SocialNetworks.Phone, SocialNetworks.WhatsApp].includes(network) &&
          !!normalizePhone(username)),
  );
  return firstLegacy?.network === SocialNetworks.Telegram ? telegram : phone;
}

export function editedPayload(
  application: Pick<Application, 'formType' | 'schemaVersion' | 'payload'>,
  command: UpdateApplicationDto,
): Record<string, unknown> | undefined {
  const { payload, payloadChanges } = command;
  if (payload === undefined && payloadChanges === undefined) return undefined;
  if (payload !== undefined && payloadChanges !== undefined) {
    throw new BadRequestException('Choose one payload edit mode');
  }
  const existing = application.payload ?? {};
  const fields = editableApplicationFields(
    application.formType,
    application.schemaVersion,
  );
  const keys = new Set(Object.keys(fields?.describe().keys ?? {}));
  const input = payloadChanges ?? payload;
  if (payloadChanges && Object.keys(input).some((key) => !keys.has(key))) {
    throw new BadRequestException({
      code: 'invalid_payload_field',
      message: 'Unknown payload field',
    });
  }
  const result = { ...existing };
  for (const key of keys) {
    if (payloadChanges && !Object.prototype.hasOwnProperty.call(input, key))
      continue;
    const supplied = input[key];
    if (
      payload &&
      key === 'consultationFormat' &&
      supplied === undefined &&
      existing[key] !== 'online' &&
      existing[key] !== 'in_person_tbilisi'
    )
      continue;
    if (isDeepStrictEqual(existing[key], supplied)) continue;
    const value = supplied === null ? undefined : supplied;
    const validated = fields.extract(key).validate(value);
    if (validated.error) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'invalid_payload_field',
        field: key,
        message: validated.error.message,
      });
    }
    if (value === undefined) delete result[key];
    else result[key] = validated.value;
  }
  return result;
}

export function noteToAppend(
  existing: Application['notes'],
  command: UpdateApplicationDto,
) {
  if (command.note !== undefined) return command.note;
  if (!command.notes) return undefined;
  const { notes } = command;
  if (
    notes.length !== existing.length + 1 ||
    !existing.every(
      (note, index) =>
        note.text === notes[index]?.text &&
        String(note.authorId) === notes[index]?.authorId &&
        Date.parse(note.createdAt) === Date.parse(notes[index]?.createdAt),
    )
  ) {
    throw new ConflictException({
      statusCode: 409,
      code: 'notes_changed',
      message: 'Application notes have changed',
    });
  }
  return notes.at(-1).text;
}

export function commandDigest(value: unknown): string {
  const canonical = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(canonical);
    if (!part || typeof part !== 'object') return part;
    return Object.fromEntries(
      Object.entries(part)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
