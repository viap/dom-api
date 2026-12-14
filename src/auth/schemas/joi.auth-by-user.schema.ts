import * as Joi from 'joi';
import { joiApiClientSchema } from '../../api-clients/schemas/joi.api-client.schema';
import { AuthByUserDto } from '../dto/auth-by-user.dto';

import {
  newPasswordSchema,
  versionSchema,
} from '@/users/schemas/joi.profile.schema';

export const joiAuthByUserSchema = Joi.object<AuthByUserDto>({
  apiClient: joiApiClientSchema.required(),
  user: Joi.object({
    login: Joi.string().trim().min(1).max(100).required(),
    password: Joi.string().max(128).required(),
    newPassword: newPasswordSchema,
    passwordChangeUserId: Joi.string().hex().length(24),
    passwordChangeVersion: versionSchema,
  })
    .and('newPassword', 'passwordChangeUserId', 'passwordChangeVersion')
    .required(),
});
