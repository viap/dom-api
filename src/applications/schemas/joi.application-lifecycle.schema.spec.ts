import { randomUUID } from 'node:crypto';
import {
  restoreApplicationSchema,
  trashApplicationSchema,
  purgeApplicationSchema,
} from '@/applications/schemas/joi.application-lifecycle.schema';

describe('closed lifecycle command schemas', () => {
  const command = () => ({
    operationId: randomUUID(),
    expectedVersion: 'opaque',
    confirmedEffects: [{ code: 'cancel_handoff' }],
  });
  it('requires the whole command and rejects internal fields', () => {
    expect(trashApplicationSchema.validate(command()).error).toBeUndefined();
    for (const field of [
      'operationId',
      'expectedVersion',
      'confirmedEffects',
    ]) {
      const input = command();
      delete input[field];
      expect(trashApplicationSchema.validate(input).error).toBeDefined();
    }
    for (const field of ['trash', 'actorId', 'lifecycleOperation', 'bypass'])
      expect(
        trashApplicationSchema.validate({ ...command(), [field]: true }).error,
      ).toBeDefined();
  });
  it('rejects unknown/duplicate effects and requires explicit restoration choice', () => {
    expect(
      trashApplicationSchema.validate({
        ...command(),
        confirmedEffects: [{ code: 'invented' }],
      }).error,
    ).toBeDefined();
    expect(
      trashApplicationSchema.validate({
        ...command(),
        confirmedEffects: [
          { code: 'cancel_handoff' },
          { code: 'cancel_handoff' },
        ],
      }).error,
    ).toBeDefined();
    expect(restoreApplicationSchema.validate(command()).error).toBeDefined();
    for (const registration of ['keep_cancelled', 'restore'])
      expect(
        restoreApplicationSchema.validate({ ...command(), registration }).error,
      ).toBeUndefined();
  });
  it('requires the actual boolean confirmation for purge and a closed reason vocabulary', () => {
    for (const confirmIrreversible of [false, 'true', 1, undefined])
      expect(
        purgeApplicationSchema.validate({
          ...command(),
          reason: 'mistake',
          confirmIrreversible,
        }).error,
      ).toBeDefined();
    expect(
      purgeApplicationSchema.validate({
        ...command(),
        reason: 'mistake',
        confirmIrreversible: true,
      }).error,
    ).toBeUndefined();
  });
});
