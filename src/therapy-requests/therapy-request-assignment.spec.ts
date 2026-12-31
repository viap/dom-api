import { Test } from '@nestjs/testing';
import { model } from 'mongoose';
import {
  TherapyRequestClock,
  hour,
} from '@/therapy-requests/therapy-request-clock';
import {
  assignmentFence,
  assignmentRevision,
  assertAssignmentAuthority,
  assertAssignmentSelection,
  beginAssignment,
  endAssignment,
  originalCreator,
  requestVersion,
  systemArchiveActor,
  isLinkedArchivedRequest,
  isSystemArchivedRequest,
} from '@/therapy-requests/therapy-request-assignment';
import {
  assignmentSelectionSchema,
  linkedManagementSchema,
} from '@/therapy-requests/schemas/joi.therapy-request-assignment.schema';
import { acceptTherapyRequestSchema } from '@/therapy-requests/schemas/joi.accept-therapy-request.schema';
import { joiCreateTherapyRequestSchema } from '@/therapy-requests/schemas/joi.create-therapy-request.schema';
import { schemaTherapyRequest } from '@/therapy-requests/schemas/therapy-request.schema';
import { historyShape } from '@/psychologists/course-migration-snapshot';
import { oid } from '@/psychologists/course-records';
import { Role } from '@/roles/enums/roles.enum';

const id = '1'.repeat(24),
  owner = '2'.repeat(24),
  creator = '3'.repeat(24);
const at = new Date('2026-12-29T11:00:00.000Z');
const row = () => ({
  _id: oid(id),
  psychologist: oid(owner),
  accepted: false,
  courseRevision: 2,
  ...beginAssignment({}, at).$set,
});
describe('assignment deadlines and immutable input', () => {
  let clock: TherapyRequestClock;
  beforeEach(async () => {
    clock = (
      await Test.createTestingModule({
        providers: [TherapyRequestClock],
      }).compile()
    ).get(TherapyRequestClock);
  });
  it.each([
    [72, 'psychologist3', false, true],
    [168, 'psychologist3', true, false],
    [168, 'psychologist7', false, true],
    [168, 'creator7', false, true],
    [720, 'psychologist7', true, false],
    [720, 'creator7', true, false],
  ] as const)(
    'uses the exact %s hour boundary for %s',
    (hours, stage, before, exact) => {
      clock.setClock(() => new Date(at.getTime() + hours * hour - 1));
      expect(!!clock.window(row(), stage)).toBe(before);
      clock.setClock(() => new Date(at.getTime() + hours * hour));
      expect(!!clock.window(row(), stage)).toBe(exact);
      expect(!!clock.window(row(), stage)).toBe(exact);
    },
  );
  it('gives archive priority at 720 hours without a bot or a read', () => {
    clock.setClock(() => new Date(at.getTime() + 720 * hour));
    expect(clock.expired(row())).toBe(true);
    expect(clock.attention(row())).toBe(true);
    expect(clock.window(row(), 'creator7')).toBeNull();
  });
  it('distinguishes missing generation from zero and preserves it after ending', () => {
    expect(assignmentRevision({})).toBeNull();
    expect(assignmentFence({})).toEqual({
      assignmentRevision: { $exists: false },
    });
    expect(endAssignment({}).$set).toEqual({ assignmentRevision: 0 });
    expect(
      beginAssignment({ assignmentRevision: 2 }, at).$set.assignmentRevision,
    ).toBe(3);
  });
  it('takes the creator only from the first proven creation', () => {
    const linked = {
      sourceApplicationId: oid(id),
      handoffHistory: [
        { state: 'awaiting', revision: 2, owner, actorId: creator, at },
        { state: 'awaiting', revision: 3, owner, actorId: id, at },
      ],
    };
    expect(originalCreator(linked)).toBe(creator);
    expect(originalCreator({ ...linked, createdBy: id })).toBe(id);
    expect(
      originalCreator({
        ...linked,
        handoffHistory: linked.handoffHistory
          .slice(1)
          .map((event) => ({ ...event, state: 'revoked' })),
      }),
    ).toBeNull();
    expect(
      originalCreator({ user: creator, psychologist: creator }),
    ).toBeNull();
  });
  it('rejects stale A to B to A and an omitted or invented null revision', () => {
    const current = row();
    const selection = {
      expectedAssignmentRevision: 1,
      expectedCourseVersion: requestVersion(current),
      expectedOwner: owner,
      context: 'personal' as const,
    };
    expect(() => assertAssignmentSelection(current, selection)).not.toThrow();
    expect(() =>
      assertAssignmentSelection(
        { ...current, assignmentRevision: 3 },
        selection,
      ),
    ).toThrow();
    expect(() =>
      assertAssignmentSelection(current, {
        ...selection,
        expectedAssignmentRevision: null,
      }),
    ).toThrow();
    expect(
      assignmentSelectionSchema.validate({
        ...selection,
        expectedAssignmentRevision: undefined,
      }).error,
    ).toBeDefined();
    expect(
      assignmentSelectionSchema.validate({
        ...selection,
        expectedAssignmentRevision: null,
      }).error,
    ).toBeUndefined();
  });
  it.each([
    { roles: [Role.Psychologist] },
    { roles: [Role.Psychologist, Role.Admin] },
    { roles: [Role.Psychologist, Role.Editor] },
  ])('keeps personal ownership with roles $roles', ({ roles }) => {
    const selection = {
      expectedOwner: owner,
      expectedAssignmentRevision: 1,
      expectedCourseVersion: 'a'.repeat(64),
      context: 'personal' as const,
    };
    expect(() =>
      assertAssignmentAuthority(
        { userId: id, owner: creator, roles },
        selection,
        'accept',
      ),
    ).toThrow();
  });
  it('keeps the course choice version independent from assignment selection', () => {
    const input = {
      expectedAssignmentRevision: 1,
      expectedCourseVersion: 'a'.repeat(64),
      expectedOwner: owner,
      context: 'personal',
      mode: 'attach',
      expectedVersion: 'b'.repeat(64),
      clientEntryId: creator,
    };
    expect(acceptTherapyRequestSchema.validate(input).error).toBeUndefined();
    expect(
      acceptTherapyRequestSchema.validate({
        ...input,
        expectedCourseVersion: undefined,
      }).error,
    ).toBeDefined();
  });
  it('does not expose private reminder fields from a newly created document', () => {
    const Request = model('ReminderPrivacyTest', schemaTherapyRequest);
    const doc = new Request({
      name: 'Synthetic',
      descr: 'Synthetic',
      createdBy: creator,
      reminderHistory: [{ claimId: 'secret' }],
      ...beginAssignment({}, at).$set,
    });
    for (const output of [doc.toObject(), doc.toJSON()])
      for (const field of [
        'createdBy',
        'assignmentRevision',
        'assignedAt',
        'waitingForClientAt',
        'reminders',
        'reminderHistory',
      ])
        expect(output).not.toHaveProperty(field);
    expect(
      joiCreateTherapyRequestSchema.validate({
        name: 'Synthetic',
        descr: 'Synthetic',
        createdBy: creator,
      }).error,
    ).toBeDefined();
  });
  it.each(['assignment_timeout', 'initial_cleanup'])(
    'admits only the request system history for %s',
    (reason) => {
      const event = {
        action: 'archive',
        at,
        by: systemArchiveActor,
        reason,
        inputVersion: 'a'.repeat(64),
      };
      expect(historyShape([event], true)).toEqual([]);
      expect(historyShape([event], false)).toBe(false);
      expect(historyShape([{ ...event, reason: 'other' }], true)).toBe(false);
      expect(historyShape([{ ...event, action: 'restore' }], true)).toBe(false);
      expect(historyShape([{ ...event, by: 'bad-manual-id' }], true)).toBe(
        false,
      );
      expect(historyShape([{ ...event, inputVersion: 'bad' }], true)).toBe(
        false,
      );
    },
  );
});

describe('D7 management contract and archive provenance', () => {
  const choice = {
    context: 'general',
    expectedOwner: null,
    expectedAssignmentRevision: 0,
    expectedCourseVersion: 'a'.repeat(64),
    handoffRevision: 1,
  };
  it.each([
    { action: 'transfer', psychologist: owner },
    { action: 'edit', name: 'Name' },
    { action: 'edit', descr: '' },
    { action: 'close', comment: 'Reason' },
    { action: 'delete' },
  ])('accepts only action-specific management data: %j', (command) => {
    expect(
      linkedManagementSchema.validate({ ...choice, ...command }).error,
    ).toBeUndefined();
  });
  it.each([
    { action: 'edit' },
    { action: 'transfer' },
    { action: 'delete', name: 'Unexpected' },
    { action: 'edit', descr: '', contacts: [] },
    { action: 'close', context: 'personal' },
    { action: 'close', handoffRevision: '1' },
    { action: 'close', createdBy: creator },
    { action: 'close', expectedOwner: undefined },
  ])('rejects malformed or cross-action management data: %j', (command) => {
    expect(
      linkedManagementSchema.validate({ ...choice, ...command }).error,
    ).toBeDefined();
  });
  it('requires a matching manual archive operation and real actor without broadening system markers', () => {
    const operationId = '0a256e53-2501-49b2-9f84-7a15baebd411';
    const archive = {
      _id: oid(id),
      sourceApplicationId: oid(owner),
      status: 'archived',
      accepted: false,
      websiteHandoff: { state: 'revoked', revision: 2 },
      history: [
        {
          action: 'archive',
          reason: 'manual',
          by: creator,
          at,
          inputVersion: 'a'.repeat(64),
          operationId,
          handoffRevision: 1,
          previousOwner: owner,
          assignmentRevision: 1,
        },
      ],
      handoffHistory: [
        {
          state: 'revoked',
          reason: 'closed',
          revision: 2,
          operationId,
          actorId: creator,
          at,
        },
      ],
    };
    expect(isLinkedArchivedRequest(archive)).toBe(true);
    expect(isSystemArchivedRequest(archive)).toBe(false);
    expect(historyShape(archive.history, true)).toEqual([]);
    for (const patch of [
      { psychologist: oid(owner) },
      { clientEntryId: id },
      { assignedAt: at },
      { acceptance: {} },
      { websiteHandoff: { state: 'revoked', revision: 3 } },
      { handoffHistory: [] },
      { history: [{ ...archive.history[0], by: systemArchiveActor }] },
      { history: [{ ...archive.history[0], operationId: 'invented' }] },
    ])
      expect(isLinkedArchivedRequest({ ...archive, ...patch })).toBeFalsy();
  });
});
