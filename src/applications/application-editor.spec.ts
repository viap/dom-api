import { BadRequestException } from '@nestjs/common';
import {
  applicationTelegramContact,
  canCoordinate,
  directContact,
  editedPayload,
  handoffContacts,
} from './application-editor';
import { ApplicationFormType as Form } from './enums/application-form-type.enum';
import { PreferredContactType } from './types/preferred-contact.type';
import { Role } from '@/roles/enums/roles.enum';
import { SocialNetworks } from '@/common/enums/social-networks.enum';

describe('Administrative application payload edits', () => {
  it.each([
    [Form.General, undefined, 'message', 1000],
    [Form.Partnership, 1, 'organizationName', 150],
    [Form.Partnership, 3, 'message', 1000],
    [Form.ProgramEnrollment, 1, 'message', 1000],
    [Form.EventRegistration, 2, 'message', 1000],
    [Form.CorporateTraining, 1, 'companyName', 150],
    [Form.CorporateTraining, 3, 'message', 1000],
    [Form.SpecialistRequest, 1, 'specialization', 150],
    [Form.SpecialistRequest, 3, 'message', 1000],
    [Form.Supervision, 2, 'requestText', 1000],
    [Form.Supervision, 3, 'professionalRole', 150],
  ])(
    'validates only changed %s V%s field %s',
    (formType, schemaVersion, field, limit) => {
      const application = {
        formType,
        schemaVersion,
        payload: { historicalKey: ['retained'] },
      };
      const exact = 'x'.repeat(limit);
      expect(
        editedPayload(application, { payloadChanges: { [field]: exact } }),
      ).toEqual({ historicalKey: ['retained'], [field]: exact });
      expect(() =>
        editedPayload(application, {
          payloadChanges: { [field]: exact + 'x' },
        }),
      ).toThrow(BadRequestException);
    },
  );

  it.each([undefined, '', 'retired_format', 'online'])(
    'preserves a stored consultation format %s on unrelated partial edits',
    (format) => {
      const application = {
        formType: Form.SpecialistRequest,
        schemaVersion: 2,
        payload: { consultationFormat: format, message: 'Previous' },
      };
      expect(
        editedPayload(application, { payloadChanges: { message: null } }),
      ).toEqual({ consultationFormat: format });
      if (format !== 'online') {
        expect(
          editedPayload(application, { payload: { message: 'Legacy edit' } }),
        ).toEqual({ consultationFormat: format, message: 'Legacy edit' });
      }
      expect(() =>
        editedPayload(application, {
          payloadChanges: { consultationFormat: null },
        }),
      ).toThrow(BadRequestException);
    },
  );

  it('requires a previously valid format in full mode and preserves historical extras', () => {
    const application = {
      formType: Form.SpecialistRequest,
      schemaVersion: 3,
      payload: {
        consultationFormat: 'online',
        legacy: true,
        message: 'Previous',
      },
    };
    expect(() =>
      editedPayload(application, { payload: { message: 'Edited' } }),
    ).toThrow(BadRequestException);
    expect(
      editedPayload(application, {
        payload: { consultationFormat: 'in_person_tbilisi' },
      }),
    ).toEqual({ consultationFormat: 'in_person_tbilisi', legacy: true });
    expect(() =>
      editedPayload(application, { payloadChanges: { legacy: null } }),
    ).toThrow(BadRequestException);
    expect(() =>
      editedPayload(application, {
        payload: {},
        payloadChanges: { message: 'Both' },
      }),
    ).toThrow(BadRequestException);
  });
});

describe('Coordinator eligibility and direct contact', () => {
  it.each([
    [[Role.Tenant, Role.Psychologist], true],
    [[Role.Accountant], true],
    [[Role.Editor], true],
    [[Role.User, Role.Admin], true],
    [[Role.Tenant, Role.CommunityMember, Role.User], false],
    [[], false],
  ])('checks current roles %j', (roles, expected) => {
    expect(canCoordinate(roles as Role[])).toBe(expected);
  });

  it('keeps an internal identity separate and accepts a matching legacy WhatsApp number', () => {
    const applicant = {
      name: 'Synthetic applicant',
      contacts: [],
      preferredContact: {
        type: PreferredContactType.TelegramIdentity as const,
        identityId: 'private',
        verifiedAt: '2026-12-11',
      },
    };
    expect(directContact({ applicant })).toBeUndefined();
    expect(
      directContact({
        applicant: {
          ...applicant,
          contacts: [
            {
              network: SocialNetworks.Phone,
              username: '+995 555 123 456',
              hidden: false,
            },
            {
              network: SocialNetworks.WhatsApp,
              username: '+995555123456',
              hidden: false,
            },
          ],
        },
      }),
    ).toEqual({
      type: 'phone',
      phoneE164: '+995555123456',
      whatsappAvailable: true,
      provenance: 'legacy',
    });
    expect(
      directContact({
        applicant,
        clarifiedContact: { type: 'telegram', username: 'clarified_user' },
      }),
    ).toBeUndefined();
    expect(
      directContact({
        applicant: { name: applicant.name, contacts: [] },
        clarifiedContact: { type: 'telegram', username: 'clarified_user' },
      }),
    ).toEqual({
      type: 'telegram',
      username: 'clarified_user',
      provenance: 'clarified',
      verified: false,
    });
  });

  it('uses the additional phone only when no other direct contact is available', () => {
    const application = {
      applicant: {
        name: 'Synthetic applicant',
        contacts: [],
        preferredContact: {
          type: PreferredContactType.TelegramIdentity as const,
          identityId: 'private',
          verifiedAt: '2026-12-11',
        },
      },
      clarifiedContact: {
        type: 'phone' as const,
        phoneE164: '+995555123456',
        whatsappAvailable: true,
      },
    };

    expect(directContact(application)).toEqual({
      ...application.clarifiedContact,
      provenance: 'clarified',
      verified: false,
    });
    expect(
      directContact({
        ...application,
        applicant: {
          ...application.applicant,
          preferredContact: {
            type: PreferredContactType.Phone,
            phoneE164: '+995555123457',
            whatsappAvailable: false,
          },
        },
      }),
    ).toMatchObject({
      type: 'phone',
      phoneE164: '+995555123457',
      whatsappAvailable: false,
      provenance: 'preferred',
    });
    expect(
      directContact({
        ...application,
        applicant: {
          ...application.applicant,
          preferredContact: {
            ...application.applicant.preferredContact,
            usernameSnapshot: 'linked_user',
          },
        },
      }),
    ).toMatchObject({
      type: 'telegram',
      username: 'linked_user',
      verified: true,
    });
    expect(
      directContact({
        ...application,
        applicant: { name: application.applicant.name, contacts: [] },
        telegramUsernameOverride: 'staff_user',
      }),
    ).toMatchObject({
      type: 'telegram',
      username: 'staff_user',
      verified: false,
    });
  });

  it.each([true, false])(
    'keeps Telegram first and selects one phone when an intake number exists: %s',
    (hasIntakePhone) => {
      const intakePhone = '+995555123457';
      const fallbackPhone = '+995555123456';
      expect(
        handoffContacts({
          applicant: {
            name: 'Synthetic applicant',
            preferredContact: {
              type: PreferredContactType.TelegramUsername,
              username: 'submitted_user',
              verification: 'unverified',
            },
            contacts: hasIntakePhone
              ? [
                  {
                    network: SocialNetworks.Phone,
                    username: intakePhone,
                    hidden: false,
                  },
                ]
              : [],
          },
          clarifiedContact: {
            type: 'phone',
            phoneE164: fallbackPhone,
            whatsappAvailable: true,
          },
        }),
      ).toMatchObject({
        contact: { type: 'telegram', username: 'submitted_user' },
        secondaryContact: {
          type: 'phone',
          phoneE164: hasIntakePhone ? intakePhone : fallbackPhone,
          whatsappAvailable: !hasIntakePhone,
        },
      });
    },
  );

  it('can clear the effective username without interpreting a legacy null as a removal', () => {
    const application = {
      applicant: {
        name: 'Synthetic applicant',
        contacts: [],
        preferredContact: {
          type: PreferredContactType.TelegramUsername as const,
          username: 'submitted_user',
          verification: 'unverified' as const,
        },
      },
      clarifiedTelegramUsername: null,
    };
    expect(applicationTelegramContact(application).username).toBe(
      'submitted_user',
    );
    expect(
      applicationTelegramContact({
        ...application,
        telegramUsernameOverride: null,
      }).username,
    ).toBeUndefined();
  });
});
