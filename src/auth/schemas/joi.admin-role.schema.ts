import * as Joi from 'joi';
import { switchableRoles } from '@/auth/admin-role';
import { Role } from '@/roles/enums/roles.enum';

export const adminRoleSchema = Joi.object<{ role: Role }>({
  role: Joi.string()
    .valid(...switchableRoles)
    .required(),
})
  .unknown(false)
  .required();
