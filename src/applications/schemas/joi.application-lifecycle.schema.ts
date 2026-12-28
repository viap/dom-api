import * as Joi from 'joi';

const effectCodes = [
  'cancel_registration',
  'restore_registration',
  'cancel_handoff',
  'revoke_handoff',
  'clear_psychologist_followup',
  'stop_pending_deliveries',
  'stop_service_issues',
];
const command = {
  operationId: Joi.string().guid({ version: 'uuidv4' }).required(),
  expectedVersion: Joi.string().min(1).max(2048).required(),
  confirmedEffects: Joi.array()
    .items(
      Joi.object({
        code: Joi.string()
          .valid(...effectCodes)
          .required(),
        count: Joi.number().integer().min(0).optional(),
      }).unknown(false),
    )
    .max(effectCodes.length)
    .unique('code')
    .required(),
};
export const trashApplicationSchema = Joi.object(command).unknown(false);
export const restoreApplicationSchema = Joi.object({
  ...command,
  registration: Joi.string().valid('keep_cancelled', 'restore').required(),
}).unknown(false);
export const purgeApplicationSchema = Joi.object({
  ...command,
  reason: Joi.string().valid('mistake', 'test', 'spam', 'duplicate').required(),
  confirmIrreversible: Joi.boolean().valid(true).strict().required(),
}).unknown(false);
export const applicationTrashQuerySchema = Joi.object({
  limit: Joi.number().integer().min(1).max(100).optional(),
  offset: Joi.number().integer().min(0).optional(),
}).unknown(false);
