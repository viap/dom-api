import * as Joi from 'joi';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';

export const assignmentCapability = 'application-assignments-v1';
const capability = Joi.string().valid(assignmentCapability).required();
const telegramId = Joi.string()
  .pattern(/^[1-9][0-9]{0,19}$/)
  .required();
const session = Joi.object({
  userId: joiObjectId.required(),
  telegramId,
}).required();

export const assignmentsDueSchema = Joi.object({
  capability,
  sessions: Joi.array().items(session.optional()).max(2000).required(),
});

export const assignmentClaimSchema = Joi.object({
  capability,
  applicationId: joiObjectId.required(),
  key: Joi.string().hex().length(64).required(),
  session,
});

export const assignmentResultSchema = Joi.object({
  capability,
  claimId: Joi.string().uuid().required(),
  result: Joi.object({
    outcome: Joi.string()
      .valid('sent', 'retryable', 'failed', 'markup', 'unknown')
      .required(),
    messageId: Joi.when('outcome', {
      is: 'sent',
      then: Joi.number()
        .integer()
        .min(1)
        .max(Number.MAX_SAFE_INTEGER)
        .required(),
      otherwise: Joi.forbidden(),
    }),
    retryAfter: Joi.when('outcome', {
      is: 'retryable',
      then: Joi.number().integer().min(1).max(86400),
      otherwise: Joi.forbidden(),
    }),
  }).required(),
});
