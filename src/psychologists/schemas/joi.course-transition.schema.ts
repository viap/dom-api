import { joiObjectId } from '@/common/schemas/joi.object-id.schema';
import * as Joi from 'joi';
import { ArchiveCommand } from '../course-archive';
const expectedVersion = Joi.string().hex().length(64).required();
export const archiveSchema = Joi.object<ArchiveCommand>({
  expectedVersion,
  comment: Joi.string().trim().empty('').max(500),
}).required();
export const restoreSchema = Joi.object<
  Pick<ArchiveCommand, 'expectedVersion'> & {
    operationId?: string;
    targetOwner?: string | null;
  }
>({
  expectedVersion,
  operationId: Joi.string().uuid(),
  targetOwner: joiObjectId.allow(null),
})
  .and('operationId', 'targetOwner')
  .required();
