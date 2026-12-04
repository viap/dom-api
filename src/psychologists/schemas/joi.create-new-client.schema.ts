import * as Joi from 'joi';
import { Contact } from '@/common/schemas/contact.schema';
import { joiContactSchema } from '@/common/schemas/joi.contacts.schema';
import { CreateNewClientDto } from '../dto/create-new-client.dto';

export const joiCreateNewClientSchema = Joi.object<CreateNewClientDto>({
  operationId: Joi.string().hex().length(24).lowercase(),
  name: Joi.string().required(),
  descr: Joi.string(),
  therapyRequest: Joi.string(),
  contacts: Joi.array<Contact>().items(joiContactSchema),
});
