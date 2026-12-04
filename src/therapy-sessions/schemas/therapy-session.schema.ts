import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { Price, priceSchema } from '@/common/schemas/price.schema';
import { PsychologistDocument } from '@/psychologists/schemas/psychologist.schema';
import { TherapyRequestDocument } from '@/therapy-requests/schemas/therapy-request.schema';
import { UserDocument } from '@/users/schemas/user.schema';

@Schema({ timestamps: true })
export class TherapySession {
  @Prop() clientEntryId?: string;
  @Prop({ required: true, default: () => Date.now() })
  dateTime: number;

  @Prop({ required: true, type: mongoose.Schema.Types.ObjectId, ref: 'User' })
  client: UserDocument;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'TherapyRequest' })
  therapyRequest?: TherapyRequestDocument;

  @Prop({
    required: true,
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Psychologist',
  })
  psychologist: PsychologistDocument;

  @Prop({ required: true })
  duration: number;

  @Prop({ required: true, schema: priceSchema })
  price: Price;

  @Prop({ schema: priceSchema })
  commission: Price;

  @Prop({ default: '' })
  descr: string;
}

export type TherapySessionDocument = TherapySession &
  Document & { createdAt: Date; updatedAt: Date };
export const therapySessionSchema =
  SchemaFactory.createForClass(TherapySession);

therapySessionSchema.index({ psychologist: 1, dateTime: 1 });
therapySessionSchema.index({ psychologist: 1, client: 1 });
// KPI lifecycle aggregation uses $firstN, so production MongoDB must be 5.2+.
therapySessionSchema.index({ therapyRequest: 1, dateTime: 1, _id: 1 });
therapySessionSchema.index({ dateTime: 1 });
therapySessionSchema.index({ client: 1 });
