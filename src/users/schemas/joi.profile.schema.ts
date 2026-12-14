import * as Joi from 'joi';

export const newPasswordSchema = Joi.string().max(72, 'utf8').strict();
export const versionSchema = Joi.number().integer().min(0).strict();
export const profileNameSchema = Joi.object({
  name: Joi.string().trim().required(),
});
export const profilePasswordSchema = Joi.object({
  currentPassword: Joi.string().max(128).required(),
  newPassword: newPasswordSchema.required(),
});
