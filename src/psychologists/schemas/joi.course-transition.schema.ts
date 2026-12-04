import * as Joi from 'joi';
import { ArchiveCommand } from '../course-archive';
const expectedVersion = Joi.string().hex().length(64).required();
export const archiveSchema = Joi.object<ArchiveCommand>({
  expectedVersion,
  comment: Joi.string().trim().empty('').max(500),
}).required();
export const restoreSchema = Joi.object<
  Pick<ArchiveCommand, 'expectedVersion'>
>({ expectedVersion }).required();
