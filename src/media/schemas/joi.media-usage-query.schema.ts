import * as Joi from 'joi';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { ownerKinds } from '../types/media-usage.interface';

export const mediaUsageQuerySchema = Joi.object({
  coverage: Joi.string().valid('manual-v1'),
  cursor: Joi.string()
    .max(64)
    .custom((value: string, helpers) => {
      const [mediaId, kind, id, extra] = value.split(':');
      if (
        extra !== undefined ||
        !validateObjectId(mediaId) ||
        !ownerKinds.some((item) => item === kind) ||
        !validateObjectId(id)
      ) {
        return helpers.error('any.invalid');
      }
      return { mediaId: mediaId.toLowerCase(), kind, id };
    }),
});
