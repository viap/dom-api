import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { oid, newId } from '@/psychologists/course-records';
import { TherapyRequest } from '@/therapy-requests/schemas/therapy-request.schema';
import { TherapyRequestRemindersService } from '@/therapy-requests/therapy-request-reminders.service';
import { TherapyRequestClock } from '@/therapy-requests/therapy-request-clock';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';

// The result is durable before the stage changes. A repeated acknowledgement
// must finish that interrupted update and must use the originally granted key.
describe('ordinary reminder result recovery', () => {
  async function fixture() {
    const key = {
      requestId: newId(),
      assignmentRevision: 2,
      stage: 'psychologist7' as const,
    };
    const claimId = randomUUID();
    const result = { outcome: 'retryable' as const, retryAfter: 5 };
    const proof = { ...key, claimId, result };
    const row = {
      _id: oid(key.requestId),
      assignmentRevision: 3,
      reminderHistory: [proof],
    };
    const requests = {
      findOne: jest.fn().mockResolvedValue(row),
      updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
    };
    const attempts = { findOne: jest.fn().mockResolvedValue(null) };
    const module = await Test.createTestingModule({
      providers: [
        TherapyRequestRemindersService,
        TherapyRequestClock,
        { provide: ApplicationHandoffService, useValue: {} },
        {
          provide: getModelToken(TherapyRequest.name),
          useValue: {
            db: {
              db: {
                collection: (name: string) =>
                  name === 'therapyrequests' ? requests : attempts,
              },
            },
          },
        },
      ],
    }).compile();
    return {
      module,
      key,
      claimId,
      proof,
      requests,
      service: module.get(TherapyRequestRemindersService),
    };
  }
  it('replays the saved result under its old generation and marks only its own history', async () => {
    const f = await fixture();
    try {
      expect(
        await f.service.report(f.key, f.claimId, {
          outcome: 'sent',
          messageId: 1,
        }),
      ).toBe(true);
      expect(f.requests.updateOne).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          assignmentRevision: 2,
          'reminders.psychologist7.claimId': f.claimId,
        }),
        expect.objectContaining({
          $set: expect.objectContaining({
            'reminders.psychologist7.state': 'retryable',
          }),
        }),
      );
      expect(f.requests.updateOne).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          reminderHistory: {
            $elemMatch: { claimId: f.claimId, result: f.proof.result },
          },
        }),
        expect.objectContaining({
          $set: { 'reminderHistory.$.reportAppliedAt': expect.any(Date) },
        }),
      );
    } finally {
      await f.module.close();
    }
  });
  it.each(['stage', 'assignmentRevision', 'requestId', 'claimId'])(
    'rejects a report whose %s does not match the durable proof',
    async (part) => {
      const f = await fixture();
      try {
        const key = { ...f.key };
        if (part === 'stage') key.stage = 'creator7' as any;
        if (part === 'assignmentRevision') key.assignmentRevision++;
        if (part === 'requestId') key.requestId = newId();
        expect(
          await f.service.report(
            key,
            part === 'claimId' ? randomUUID() : f.claimId,
            { outcome: 'sent', messageId: 1 },
          ),
        ).toBe(false);
        expect(f.requests.updateOne).not.toHaveBeenCalled();
      } finally {
        await f.module.close();
      }
    },
  );
});

describe('terminal reminder history', () => {
  it('marks invalid history without changing request reminders', async () => {
    const service = Object.create(TherapyRequestRemindersService.prototype);
    const updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    const requests = { updateOne: jest.fn() };
    Object.defineProperty(service, 'attempts', { value: { updateOne } });
    Object.defineProperty(service, 'requests', { value: requests });
    Object.defineProperty(service, 'db', { value: {} });
    service.logger = { warn: jest.fn() };
    const now = new Date();
    const attempt = { _id: 'invalid', result: { outcome: 'unknown' } };
    expect(await service.finishReport(attempt, now)).toBe(false);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: 'invalid', result: attempt.result, reportAppliedAt: null },
      { $set: { reportAppliedAt: now, historyInvalid: true } },
    );
    expect(requests.updateOne).not.toHaveBeenCalled();
  });
});

describe('reminder polling work', () => {
  it('classifies once, checks pending once, and skips eligibility for other sessions', async () => {
    const row = {
      _id: oid(newId()),
      psychologist: newId(),
      assignmentRevision: 1,
      assignedAt: new Date(),
      reminders: {
        psychologist3: { state: 'pending' },
        psychologist7: { state: 'pending' },
        creator7: { state: 'pending' },
      },
    };
    const cursor = {
      sort() {
        return this;
      },
      batchSize() {
        return this;
      },
      close: jest.fn().mockResolvedValue(undefined),
      async *[Symbol.asyncIterator]() {
        yield row;
      },
    };
    const service = Object.create(TherapyRequestRemindersService.prototype);
    service.duePositions = new Map();
    service.clock = { now: () => new Date(), window: () => new Date() };
    service.expire = jest
      .fn()
      .mockRejectedValue(new Error('poll must not sweep'));
    const classify = jest.fn().mockResolvedValue({ kind: 'ordinary' });
    const checkPending = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(service, 'requests', {
      value: { find: () => cursor },
    });
    Object.defineProperty(service, 'relations', {
      value: { require: classify },
    });
    Object.defineProperty(service, 'records', { value: { checkPending } });
    const session = { userId: newId(), telegramId: '1234' };
    service.recipient = jest.fn().mockResolvedValue(session);
    expect(await service.due([session])).toHaveLength(3);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(checkPending).toHaveBeenCalledTimes(1);
    checkPending.mockClear();
    expect(
      await service.due([{ userId: newId(), telegramId: '5678' }]),
    ).toEqual([]);
    expect(checkPending).not.toHaveBeenCalled();
    expect(service.expire).not.toHaveBeenCalled();
    expect(cursor.close).toHaveBeenCalledTimes(2);
  });
});
