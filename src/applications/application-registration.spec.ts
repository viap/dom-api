import { Types } from 'mongoose';
import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import {
  activeApplicationRegistrations,
  applicationRegistrationIdentity,
} from '@/applications/application-registration';

describe('application registration identity and counting contract', () => {
  const id = new Types.ObjectId(),
    other = new Types.ObjectId();
  const row = (
    source = { entityType: 'event', entityId: id },
    payload: Record<string, unknown> = { eventId: String(id) },
  ) => ({ formType: ApplicationFormType.EventRegistration, source, payload });
  it('recognizes registration from the form and payload even without a source, without inventing a counted place', () => {
    expect(
      applicationRegistrationIdentity(row(undefined, { eventId: String(id) })),
    ).toMatchObject({ registration: true, eventId: String(id) });
    expect(
      applicationRegistrationIdentity({ ...row(), source: undefined }),
    ).toMatchObject({
      registration: true,
      countedSource: false,
      eventId: String(id),
    });
    expect(
      applicationRegistrationIdentity({
        ...row(),
        formType: ApplicationFormType.General,
      }),
    ).toMatchObject({ registration: false, eventId: null });
  });
  it.each([
    [{ entityType: 'event', entityId: other }, { eventId: String(id) }],
    [{ entityType: 'program', entityId: id }, { eventId: String(id) }],
    [{ entityType: 'event', entityId: id }, { eventId: 'invalid' }],
  ])(
    'marks conflicting or malformed references as ambiguous',
    (source, payload) => {
      expect(
        applicationRegistrationIdentity(row(source, payload)),
      ).toMatchObject({ ambiguous: true, eventId: null });
    },
  );
  it('preserves canonical source counting for old records, excludes only pending intake and cancellation', () => {
    const filter = activeApplicationRegistrations(String(id));
    expect(filter).toMatchObject({
      formType: 'event_registration',
      registrationCancelledAt: null,
      intakePending: { $exists: false },
      'source.entityType': 'event',
    });
    expect(filter).not.toHaveProperty('status');
    expect(filter).not.toHaveProperty('trash');
    expect(() => activeApplicationRegistrations('bad')).toThrow();
  });
});
