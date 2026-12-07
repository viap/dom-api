import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { UserDocument } from '@/users/schemas/user.schema';
import { idCollation } from '@/psychologists/course-records';
import { isLegacyCourseSchema } from '../course-runtime';
import { Currencies } from '../enums/currencies.enum';
import { Client, clientSchema } from './clients.schema';
import { Education, educationSchema } from './education.schema';
import {
  SessionDuration,
  sessionDurationSchema,
} from './session-duration.schema';

export type PsychologistDocument = Psychologist & Document;

@Schema()
export class Psychologist {
  @Prop({ required: true, type: mongoose.Schema.Types.ObjectId, ref: 'User' })
  user: UserDocument;

  @Prop({
    required: true,
    enum: Object.values(Currencies),
    default: Currencies.Gel,
  })
  currency: Currencies;

  @Prop({ required: true, schema: sessionDurationSchema, default: [] })
  sessionDurations: Array<SessionDuration>;

  @Prop({ required: true, schema: educationSchema, default: [] })
  education: Array<Education>;

  @Prop({ required: true, default: false })
  isInTheClub: boolean;

  @Prop({
    required: true,
    type: [clientSchema],
    default: [],
  })
  clients: Array<Client>;

  @Prop({ type: Array, select: false, default: undefined })
  sessionAdmissions?: object[];
  @Prop({ type: Number, select: false }) deletionGeneration?: number;
  @Prop({ type: Object, select: false }) manualIntents?: Record<string, object>;
  @Prop({ type: Object, select: false }) manualReceipts?: Record<
    string,
    object
  >;
  @Prop({ type: Object, select: false }) courseLocks?: Record<string, string>;
  @Prop({ type: Object, select: false }) courseVersions?: Record<
    string,
    number
  >;
}

export const psychologistSchema = SchemaFactory.createForClass(Psychologist);

psychologistSchema.index({ user: 1 });
psychologistSchema.index({ isInTheClub: 1 });

if (!isLegacyCourseSchema()) {
  psychologistSchema.index(
    { 'clients.clientEntryId': 1 },
    { sparse: true, collation: idCollation, name: 'course_entry_ci' },
  );
  psychologistSchema.index(
    { 'clients.therapyRequest': 1 },
    { sparse: true, collation: idCollation, name: 'course_forward_ci' },
  );
}
