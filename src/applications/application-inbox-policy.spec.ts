import { Application } from '@/applications/schemas/application.schema';
import { ApplicationStatus } from '@/applications/enums/application-status.enum';
import {
  applicationCapabilities,
  statusControl,
  statusEffects,
  statusVersion,
} from './application-inbox-policy';
import { Role } from '@/roles/enums/roles.enum';
import { publicApplicationDto } from '@/applications/dto/public-application.dto';

const sample = () =>
  ({
    _id: 'synthetic-id',
    status: ApplicationStatus.InReview,
  } as unknown as Application & { _id: string });

describe('Inbox shared status policy', () => {
  it('only warns when the transition affects an existing handoff', () => {
    const row = sample();
    expect(statusEffects(row, ApplicationStatus.Archived)).toEqual([]);
    const planned = {
      ...row,
      handoff: { state: 'planned', revision: 1 },
    } as Application;
    expect(statusEffects(planned, ApplicationStatus.Rejected)).toEqual([
      { code: 'cancel_handoff' },
    ]);
    expect(statusEffects(planned, ApplicationStatus.New)).toEqual([]);
  });
  it.each([
    'editRevision',
    'visibilityRevision',
    'replyRevision',
    'coordinatorRevision',
  ])('invalidates %s; missing revision equals zero', (field) => {
    const row = sample();
    expect(statusVersion(row)).toBe(statusVersion({ ...row, [field]: 0 }));
    expect(statusVersion(row)).not.toBe(statusVersion({ ...row, [field]: 1 }));
  });
  it('invalidates handoff and exact date values', () => {
    const row = sample();
    for (const mutate of [
      (copy) => (copy.handoff = { state: 'accepted', revision: 2 }),
      (copy) =>
        (copy.coordinatorNotice = { state: 'pending', dueAt: new Date() }),
    ]) {
      const copy = JSON.parse(JSON.stringify(row));
      mutate(copy);
      expect(statusVersion(copy)).not.toBe(statusVersion(row));
    }
    const dated = {
      ...row,
      coordinatorNotice: {
        operation: 'test',
        state: 'pending',
        dueAt: new Date(1),
      },
    } as Application;
    expect(statusVersion(dated)).not.toBe(
      statusVersion({
        ...dated,
        coordinatorNotice: { ...dated.coordinatorNotice, dueAt: new Date(2) },
      }),
    );
  });
  it('reports all five statuses and grants capabilities solely by role', () => {
    expect(statusControl(sample()).options).toHaveLength(5);
    expect(applicationCapabilities([Role.Admin])).toEqual({
      quickStatus: true,
      trashRead: true,
      trashWrite: true,
      purge: true,
      restoreRegistration: true,
    });
    expect(applicationCapabilities([Role.Editor])).toEqual({
      quickStatus: true,
      trashRead: false,
      trashWrite: false,
      purge: false,
      restoreRegistration: false,
    });
    expect(Object.values(applicationCapabilities([Role.User]))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
  it('keeps editor versions stable when pristine evidence is revoked', () => {
    const row = sample();
    expect(statusVersion({ ...row, purgePristine: true })).toBe(
      statusVersion({ ...row, purgePristine: false }),
    );
  });
  it('blocks all five quick statuses only while a registration write is pending', () => {
    const row = sample();
    const options = (allowed: boolean, reasons: string[]) =>
      Object.values(ApplicationStatus).map((status) => ({
        status,
        allowed,
        effects: [],
        reasons,
      }));
    expect(statusControl(row).options).toHaveLength(5);
    expect(statusControl(row).options).toEqual(options(true, []));
    row.registrationWrite = {
      key: 'registration-write',
      generation: 1,
      applicationId: row._id,
    };
    expect(statusControl(row).options).toEqual(
      options(false, ['operation_pending']),
    );
    delete row.registrationWrite;
    expect(statusControl(row).options).toEqual(options(true, []));
  });
  it('public recursive whitelist rejects private fields even inside persisted nested data', () => {
    const privateValue = {
      purgePristine: true,
      initialNotification: { recipients: ['private-recipient'] },
      writeAttempt: { fingerprint: 'private-fingerprint' },
    };
    const result = publicApplicationDto({
      ...privateValue,
      _id: 'id',
      domainId: 'domain',
      formType: 'general',
      schemaVersion: 3,
      status: 'new',
      applicant: {
        ...privateValue,
        name: 'Synthetic',
        contacts: [
          {
            ...privateValue,
            network: 'phone',
            username: '+995555010101',
            hidden: false,
          },
        ],
        preferredContact: {
          ...privateValue,
          type: 'phone',
          phoneE164: '+995555010101',
        },
      },
      payload: { ...privateValue, message: 'Synthetic' },
      notes: [],
      source: { ...privateValue, utm: { campaign: 'safe', privateValue } },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private-|initialNotification|writeAttempt|purgePristine/,
    );
    expect(result.payload).toEqual({ message: 'Synthetic' });
    expect(result.source).toEqual({ utm: { campaign: 'safe' } });
  });
});
