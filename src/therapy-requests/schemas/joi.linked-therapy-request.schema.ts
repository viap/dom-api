import {
  decisionFields,
  acceptanceContinuationSchema,
} from '@/therapy-requests/schemas/joi.therapy-request-assignment.schema';
import * as Joi from 'joi';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';
import { acceptTherapyRequestSchema } from './joi.accept-therapy-request.schema';

export const linkedSelectionSchema = Joi.object({
  owner: joiObjectId.required(),
  revision: Joi.number()
    .integer()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .required(),
});

export const linkedMutationSchema = linkedSelectionSchema
  .keys({
    ...decisionFields,
    continuation: acceptanceContinuationSchema,
    action: Joi.string()
      .valid('accept', 'decline', 'redirect', 'waiting')
      .required(),
    target: Joi.when('action', {
      is: 'redirect',
      then: joiObjectId.required(),
      otherwise: Joi.forbidden(),
    }),
    choice: Joi.when('action', {
      is: 'accept',
      then: acceptTherapyRequestSchema,
      otherwise: Joi.forbidden(),
    }),
  })
  .and(...Object.keys(decisionFields))
  .oxor('continuation', 'expectedAssignmentRevision');
