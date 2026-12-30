import * as Joi from 'joi';
export const reminderBoundarySchema = Joi.object({
  cutoverAt: Joi.date().iso().required(),
  monthStart: Joi.date().iso().required(),
}).required();
