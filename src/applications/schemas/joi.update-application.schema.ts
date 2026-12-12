import * as Joi from 'joi';
import { joiUtcIsoDateTime } from '@/common/schemas/joi.datetime.schema';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';
import { ApplicationStatus } from '../enums/application-status.enum';

export const updateApplicationSchema = Joi.object({
  operationId: Joi.string().uuid().optional(),
  coordinatorRevision: Joi.number()
    .integer()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  handoffRevision: Joi.number()
    .integer()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  handoff: Joi.alternatives().try(
    Joi.object({
      action: Joi.string().valid('assign').required(),
      psychologistId: joiObjectId.required(),
    }),
    Joi.object({ action: Joi.string().valid('cancel', 'revoke').required() }),
  ),
  telegramUsername: Joi.string()
    .trim()
    .pattern(/^[A-Za-z0-9_]{5,32}$/)
    .allow(null),
  clarifiedTelegramUsername: Joi.string()
    .trim()
    .pattern(/^[A-Za-z0-9_]{5,32}$/)
    .allow(null),
  clarifiedContact: Joi.alternatives()
    .try(
      Joi.object({
        type: Joi.string().valid('telegram').required(),
        username: Joi.string()
          .trim()
          .pattern(/^[A-Za-z0-9_]{5,32}$/)
          .required(),
      }),
      Joi.object({
        type: Joi.string().valid('phone').required(),
        phoneE164: Joi.string()
          .trim()
          .pattern(/^\+[1-9]\d{6,14}$/)
          .required(),
        whatsappAvailable: Joi.boolean().required(),
      }),
    )
    .allow(null),
  note: Joi.string().trim().min(1).max(1000),
  domainId: joiObjectId.optional(),

  status: Joi.string()
    .valid(...Object.values(ApplicationStatus))
    .optional(),

  assignedTo: joiObjectId.allow(null).optional(),

  source: Joi.object({
    entityType: Joi.string()
      .valid('program', 'event', 'partner', 'person')
      .optional(),
    entityId: joiObjectId.optional(),
    utm: Joi.object()
      .pattern(Joi.string().max(50), Joi.string().max(200))
      .optional(),
  }).optional(),

  payload: Joi.object().unknown(true).optional(),

  payloadChanges: Joi.object().unknown(true).min(1),

  notes: Joi.array()
    .items(
      Joi.object({
        text: Joi.string().trim().min(1).max(1000).required(),
        authorId: joiObjectId.required(),
        createdAt: joiUtcIsoDateTime.required(),
      }),
    )
    .max(200)
    .optional(),
})
  .oxor('payload', 'payloadChanges')
  .oxor('note', 'notes')
  .with('payloadChanges', 'operationId')
  .with('note', 'operationId')
  .with('clarifiedContact', 'operationId')
  .with('clarifiedTelegramUsername', 'operationId')
  .with('telegramUsername', 'operationId')
  .oxor('telegramUsername', 'clarifiedTelegramUsername')
  .with('handoff', ['operationId', 'handoffRevision'])
  .min(1);
