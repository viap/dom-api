import * as Joi from 'joi';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';
import { reminderStages } from '@/therapy-requests/therapy-request-assignment';
export const reminderCapability = 'therapy-reminders-v1';
const capability = Joi.string().valid(reminderCapability).required();
const session = Joi.object({
  userId: joiObjectId.required(),
  telegramId: Joi.string()
    .pattern(/^[1-9][0-9]{0,19}$/)
    .required(),
});
export const reminderKeyFields = {
  requestId: joiObjectId.required(),
  assignmentRevision: Joi.number()
    .integer()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .strict()
    .required(),
  stage: Joi.string()
    .valid(...reminderStages)
    .required(),
};
export const remindersDueSchema = Joi.object({
  capability,
  sessions: Joi.array().items(session).max(2000).required(),
}).required();
export const reminderClaimSchema = Joi.object({
  capability,
  ...reminderKeyFields,
  session: session.required(),
  claimId: Joi.string().uuid(),
}).required();
export const reminderResultSchema = Joi.object({
  capability,
  ...reminderKeyFields,
  claimId: Joi.string().uuid().required(),
  result: Joi.object({
    outcome: Joi.string()
      .valid('sent', 'retryable', 'not_called', 'failed', 'unknown')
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
      is: Joi.valid('retryable', 'not_called'),
      then: Joi.number().integer().min(1).max(86400),
      otherwise: Joi.forbidden(),
    }),
  }).required(),
}).required();
