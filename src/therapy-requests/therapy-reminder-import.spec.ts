import {
  classifyReminderImport,
  monthStartTbilisi,
  validateReminderBoundary,
} from '@/therapy-requests/therapy-reminder-import';
import { oid } from '@/psychologists/course-records';
const boundary = {
  cutoverAt: new Date('2026-12-30T11:00:00Z'),
  monthStart: new Date('2026-11-30T20:00:00Z'),
};
const row = {
  _id: oid('1'.repeat(24)),
  createdAt: new Date('2026-12-01T00:00:00Z'),
  accepted: false,
};
const ordinary = { kind: 'ordinary' as const };
describe('fixed one-time reminder import classification', () => {
  it('uses the Tbilisi calendar month and does not recompute a resumed boundary', () => {
    expect(
      monthStartTbilisi(new Date('2026-11-30T19:59:59.999Z')).toISOString(),
    ).toBe('2026-10-31T20:00:00.000Z');
    expect(monthStartTbilisi(new Date('2026-11-30T20:00:00.000Z'))).toEqual(
      boundary.monthStart,
    );
    expect(validateReminderBoundary(boundary)).toBe(boundary);
    expect(() =>
      validateReminderBoundary({
        ...boundary,
        monthStart: new Date('2026-12-01'),
      }),
    ).toThrow();
  });
  it.each([
    [{ accepted: true }, 'accepted_or_archived'],
    [{ status: 'archived' }, 'accepted_or_archived'],
    [{ assignmentRevision: 0 }, 'current'],
    [{ createdAt: boundary.cutoverAt }, 'current'],
    [{ acceptancePending: true }, 'deferred'],
    [{ createdAt: new Date(boundary.monthStart.getTime() - 1) }, 'old'],
    [{ createdAt: boundary.monthStart }, 'unassigned'],
    [{ psychologist: oid('2'.repeat(24)) }, 'assigned'],
  ])('places each row in one group: %j', (patch, group) => {
    expect(
      classifyReminderImport({ ...row, ...patch }, ordinary, boundary).group,
    ).toBe(group);
  });
  it('checks links before grouping by age', () => {
    expect(
      classifyReminderImport(
        { ...row, createdAt: new Date('2026-01-01') },
        { kind: 'conflict' },
        boundary,
      ).group,
    ).toBe('conflict');
  });
  it('requires the proven current handoff time, never updatedAt', () => {
    const owner = '2'.repeat(24);
    const linked = {
      ...row,
      psychologist: oid(owner),
      websiteHandoff: { revision: 3 },
      updatedAt: boundary.cutoverAt,
      handoffHistory: [
        {
          state: 'awaiting',
          owner,
          revision: 3,
          at: new Date('2026-12-29T00:00:00Z'),
        },
      ],
    };
    const relation = {
      kind: 'linked' as const,
      application: { _id: oid('3'.repeat(24)) },
    };
    expect(
      classifyReminderImport(linked, relation, boundary).assignedAt,
    ).toEqual(linked.handoffHistory[0].at);
    expect(
      classifyReminderImport(
        { ...linked, handoffHistory: [] },
        relation,
        boundary,
      ).group,
    ).toBe('conflict');
  });
});
