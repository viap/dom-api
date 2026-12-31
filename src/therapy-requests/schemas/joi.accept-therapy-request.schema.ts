import {
  decisionFields,
  acceptanceContinuationSchema,
} from '@/therapy-requests/schemas/joi.therapy-request-assignment.schema';
import * as Joi from 'joi';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';
import { AcceptTherapyRequestDto } from '../dto/accept-therapy-request.dto';

export const acceptTherapyRequestSchema = Joi.object<AcceptTherapyRequestDto>({
  ...decisionFields,
  continuation: acceptanceContinuationSchema,
  mode: Joi.string().valid('attach', 'separate'),
  expectedVersion: Joi.string().hex().length(64),
  clientEntryId: Joi.when('mode', {
    is: Joi.valid('attach').required(),
    then: joiObjectId.lowercase().required(),
    otherwise: Joi.forbidden(),
  }),
})
  .and('mode', 'expectedVersion')
  .and(...Object.keys(decisionFields))
  .oxor('continuation', 'expectedAssignmentRevision');
