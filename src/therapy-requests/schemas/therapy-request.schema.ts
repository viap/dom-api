import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { PsychologistDocument } from '@/psychologists/schemas/psychologist.schema';
import mongoose, { Document } from 'mongoose';
import { Contact, contactSchema } from '@/common/schemas/contact.schema';
import { UserDocument } from '@/users/schemas/user.schema';
import { idCollation } from '@/psychologists/course-records';
import { isLegacyCourseSchema } from '@/psychologists/course-runtime';
import type { HandoffSnapshot } from '@/applications/types/application-handoff';
import {
  TherapyRequestCategory,
  TherapyRequestClientGender,
} from '../enums/therapy-request-analytics.enum';
import {
  AnalyticsInference,
  analyticsInferenceSchema,
} from './analytics-inference.schema';

@Schema({ timestamps: true })
export class TherapyRequest {
  @Prop({ type: String, select: false, immutable: true }) createdBy?: string;
  @Prop({ type: Number, select: false }) assignmentRevision?: number;
  @Prop({ type: Date, select: false }) assignedAt?: Date;
  @Prop({ type: Date, select: false }) waitingForClientAt?: Date;
  @Prop({ type: Array, select: false, default: undefined })
  reminderHistory?: unknown[];
  @Prop({ type: Array, select: false, default: undefined })
  returnNotifications?: unknown[];
  @Prop({ type: Object, select: false }) reminders?: Record<string, unknown>;
  @Prop() clientEntryId?: string;
  @Prop() acceptancePending?: boolean;
  @Prop() courseRevision?: number;
  @Prop({ type: Object, select: false }) acceptance?: Record<string, unknown>;
  @Prop() status?: string;
  @Prop() transitionedAt?: Date;
  @Prop({ type: Array, select: false, default: undefined }) history?: unknown[];
  @Prop({ type: Object, select: false }) lastTransition?: object;
  @Prop({ type: mongoose.Schema.Types.ObjectId, select: false })
  sourceApplicationId?: mongoose.Types.ObjectId;
  @Prop({ type: Object, select: false }) handoffSnapshot?: HandoffSnapshot;
  @Prop({ type: Object, select: false }) websiteHandoff?: {
    revision: number;
    state: string;
  };
  @Prop({ type: Array, select: false, default: undefined })
  handoffHistory?: unknown[];
  @Prop({ type: Object, select: false }) legacyHandoffAcceptance?: Record<
    string,
    unknown
  >;

  @Prop({ required: true })
  name: string;

  @Prop({
    required(this: TherapyRequest) {
      return !this.sourceApplicationId;
    },
    default: '',
  })
  descr?: string;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'Psychologist' })
  psychologist: PsychologistDocument;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'User' })
  user: UserDocument;

  @Prop({
    required: true,
    schema: contactSchema,
    default: [],
  })
  contacts: Array<Contact>;

  @Prop({
    required: true,
    default: false,
  })
  accepted: boolean;

  @Prop({
    required: true,
    enum: Object.values(TherapyRequestClientGender),
    default: TherapyRequestClientGender.Unknown,
  })
  clientGender: TherapyRequestClientGender;

  @Prop({
    required: true,
    enum: Object.values(TherapyRequestCategory),
    default: TherapyRequestCategory.Unknown,
  })
  requestCategory: TherapyRequestCategory;

  @Prop({ required: true, default: true })
  analyticsReviewRequired: boolean;

  @Prop({ schema: analyticsInferenceSchema, default: {} })
  analyticsInference: AnalyticsInference;
}

export type TherapyRequestDocument = TherapyRequest &
  Document & { createdAt: Date; updatedAt: Date };
export const schemaTherapyRequest =
  SchemaFactory.createForClass(TherapyRequest);

schemaTherapyRequest.index({ psychologist: 1, createdAt: 1 });
schemaTherapyRequest.index({ user: 1, createdAt: 1 });
schemaTherapyRequest.index({ accepted: 1, createdAt: 1 });
schemaTherapyRequest.index({ createdAt: 1 });
schemaTherapyRequest.index({ clientGender: 1, createdAt: 1 });
schemaTherapyRequest.index({ requestCategory: 1, createdAt: 1 });

export const sourceApplicationIndexName = 'source_application_unique';
schemaTherapyRequest.index(
  { sourceApplicationId: 1 },
  {
    name: sourceApplicationIndexName,
    unique: true,
    partialFilterExpression: { sourceApplicationId: { $type: 'objectId' } },
  },
);
// Purge must also discover historical string links, including duplicates.
// Keep the ObjectId-only uniqueness contract on its original key pattern.
schemaTherapyRequest.index(
  { sourceApplicationId: 1, _id: 1 },
  { partialFilterExpression: { sourceApplicationId: { $exists: true } } },
);

if (!isLegacyCourseSchema()) {
  schemaTherapyRequest.index(
    { clientEntryId: 1 },
    { sparse: true, collation: idCollation, name: 'course_reverse_ci' },
  );
  schemaTherapyRequest.index(
    { 'acceptance.owner': 1, 'acceptance.userId': 1 },
    { partialFilterExpression: { acceptancePending: true } },
  );
}

schemaTherapyRequest.index(
  { 'returnNotifications.authorId': 1 },
  {
    name: 'therapy_return_pending_author',
    partialFilterExpression: { 'returnNotifications.state': 'pending' },
  },
);

export const reminderIndexName = 'therapy_assignment_due';
schemaTherapyRequest.index(
  { assignedAt: 1, _id: 1 },
  {
    name: reminderIndexName,
    partialFilterExpression: { assignedAt: { $type: 'date' } },
  },
);
// Creation returns an in-memory document, where select:false is insufficient.
for (const option of ['toJSON', 'toObject'] as const) {
  schemaTherapyRequest.set(option, {
    transform: (_doc, ret) => {
      for (const key of [
        'createdBy',
        'assignmentRevision',
        'assignedAt',
        'waitingForClientAt',
        'reminders',
        'reminderHistory',
        'returnNotifications',
      ])
        delete ret[key];
      return ret;
    },
  });
}
