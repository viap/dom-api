import { classifyLink } from './course-records';
import { acceptTherapyRequestSchema } from '@/therapy-requests/schemas/joi.accept-therapy-request.schema';

describe('raw course identity', () => {
  const pair = {
    requestExists: true,
    accepted: true,
    ownerMatches: true,
    forwardCount: 1,
    reverseCount: 1,
    reverseMatches: true,
  };
  it.each([
    [pair, 'pair'],
    [{ requestExists: false, forwardCount: 0, reverseCount: 0 }, 'manual'],
    [
      {
        requestExists: true,
        accepted: false,
        forwardCount: 0,
        reverseCount: 0,
      },
      'pending',
    ],
    [{ ...pair, ownerMatches: false }, 'OWNER_MISMATCH'],
    [{ ...pair, reverseMatches: false }, 'REVERSE_MISMATCH'],
    [{ ...pair, forwardCount: 2 }, 'MULTIPLE_REQUEST_LINKS'],
    [{ ...pair, forwardCount: 0 }, 'ACCEPTED_WITHOUT_ENTRY'],
    [{ ...pair, requestExists: false }, 'REQUEST_MISSING'],
    [
      {
        ...pair,
        accepted: false,
        forwardCount: 0,
        reverseCount: 0,
        sessionLinked: true,
      },
      'PENDING_HAS_LINK',
    ],
  ] as const)('classifies %j as %s', (facts, expected) => {
    expect(classifyLink(facts)).toBe(expected);
  });
  it.each([
    {},
    { mode: 'separate', expectedVersion: 'a'.repeat(64) },
    {
      mode: 'attach',
      clientEntryId: 'a'.repeat(24),
      expectedVersion: 'b'.repeat(64),
    },
  ])('accepts %j', (body) => {
    expect(acceptTherapyRequestSchema.validate(body).error).toBeUndefined();
  });
  it.each([
    { mode: 'attach' },
    { expectedVersion: 'a'.repeat(64) },
    { clientEntryId: 'a'.repeat(24) },
    {
      mode: 'separate',
      expectedVersion: 'a'.repeat(64),
      clientEntryId: 'a'.repeat(24),
    },
  ])('rejects %j', (body) => {
    expect(acceptTherapyRequestSchema.validate(body).error).toBeDefined();
  });
});
