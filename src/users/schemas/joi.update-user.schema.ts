import * as Joi from 'joi';

import { Contact } from '@/common/schemas/contact.schema';
import { Role } from '@/roles/enums/roles.enum';
import { joiContactSchema } from '@/common/schemas/joi.contacts.schema';
import { timeZoneRegEx } from '@/common/const/time-zone-pattern';

import { newPasswordSchema, versionSchema } from './joi.profile.schema';

export const joiUpdateUserSchema = Joi.object({
  name: Joi.string(),
  login: Joi.string(),
  password: newPasswordSchema,
  expectedLogin: Joi.string().strict().allow('', null),
  expectedCredentialVersion: versionSchema,
  roles: Joi.array<Role>().items(...Object.values(Role)),
  descr: Joi.string(),
  contacts: Joi.array<Contact>().items(joiContactSchema),
  timeZone: Joi.string().pattern(timeZoneRegEx),
})
  .with('expectedLogin', 'password')
  .with('expectedCredentialVersion', 'password');
