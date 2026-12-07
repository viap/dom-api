import { Role } from '@/roles/enums/roles.enum';
import { courseVersion, mayManage } from './course-archive';
import {
  archiveSchema,
  restoreSchema,
} from './schemas/joi.course-transition.schema';

describe('course transition contract', () => {
  const expectedVersion = courseVersion('pair', 'owner', 'request', 'entry', 0);
  it('binds the type, owner, both IDs and revision and accepts a legacy missing revision as zero', () => {
    expect(expectedVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(courseVersion('pair', 'owner', 'request', 'entry', undefined)).toBe(
      expectedVersion,
    );
    const values = [
      courseVersion('pending', 'owner', 'request', null, 0),
      courseVersion('pair', 'another', 'request', 'entry', 0),
      courseVersion('pair', 'owner', 'different', 'entry', 0),
      courseVersion('pair', 'owner', 'request', 'another', 0),
      courseVersion('pair', 'owner', 'request', 'entry', 1),
    ];
    for (const value of values) expect(value).not.toBe(expectedVersion);
  });
  it('accepts an archive comment only after trimming and keeps author and time server-owned', () => {
    expect(
      archiveSchema.validate({ expectedVersion, comment: '  ' }).value,
    ).toEqual({ expectedVersion });
    expect(
      archiveSchema.validate({
        expectedVersion,
        comment: ' ' + 'x'.repeat(500) + ' ',
      }).error,
    ).toBeUndefined();
    expect(
      archiveSchema.validate({ expectedVersion, comment: 'x'.repeat(501) })
        .error,
    ).toBeDefined();
    for (const field of ['comment', 'at', 'by'])
      expect(
        restoreSchema.validate({ expectedVersion, [field]: 'value' }).error,
      ).toBeDefined();
  });
  it.each([
    [[Role.Psychologist], 'owner', true, true, true, true],
    [[Role.Psychologist], 'other', false, false, false, false],
    [[Role.Admin], undefined, true, true, false, false],
    [[Role.Editor], undefined, true, false, false, false],
    [[Role.Accountant], undefined, false, false, false, false],
    [[Role.User], undefined, false, false, false, false],
    [[Role.Admin, Role.Editor], undefined, true, true, false, false],
    [[Role.Admin, Role.Psychologist], 'owner', true, true, true, true],
    [[Role.Editor, Role.Psychologist], 'owner', true, true, true, true],
    [[Role.Editor, Role.Psychologist], 'other', true, false, false, false],
  ] as const)(
    'applies record-specific permissions %#',
    (roles, owner, pending, pair, manual, personalPair) => {
      const actor = { userId: 'actor', roles: [...roles], owner };
      expect(mayManage(actor, 'owner', false, false)).toBe(pending);
      expect(mayManage(actor, 'owner', true, false)).toBe(pair);
      expect(mayManage(actor, 'owner', false, true)).toBe(manual);
      expect(mayManage(actor, 'owner', true, true)).toBe(personalPair);
    },
  );
});
