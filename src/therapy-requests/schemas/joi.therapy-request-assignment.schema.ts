import * as Joi from 'joi';
import { joiObjectId } from '@/common/schemas/joi.object-id.schema';

export const assignmentSelectionFields = {
  expectedAssignmentRevision: Joi.number()
    .integer()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .allow(null)
    .strict()
    .required(),
  expectedCourseVersion: Joi.string().hex().length(64).required(),
  expectedOwner: joiObjectId.lowercase().allow(null).required(),
  context: Joi.string().valid('personal', 'general').required(),
};
export const assignmentSelectionSchema = Joi.object(assignmentSelectionFields);
export const acceptanceContinuationSchema = Joi.object({
  operationId: Joi.alternatives()
    .try(joiObjectId, Joi.string().uuid())
    .required(),
  assignmentRevision: assignmentSelectionFields.expectedAssignmentRevision,
  owner: joiObjectId.required(),
  inputVersion: Joi.string().hex().length(64).required(),
});
export const decisionFields = Object.fromEntries(
  Object.entries(assignmentSelectionFields).map(([key, schema]) => [
    key,
    schema.optional(),
  ]),
);
export const decisionSchema = Joi.object(decisionFields).and(
  ...Object.keys(decisionFields),
);
export const reminderCardSchema = Joi.object({
  route: Joi.string().valid('p', 'm').required(),
  assignmentRevision: Joi.number()
    .integer()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .required(),
});
export const attentionQuerySchema = Joi.object({
  search: Joi.string().trim().max(200).allow(''),
  limit: Joi.number().integer().min(1).max(100).default(20),
  offset: Joi.number().integer().min(0).default(0),
});
