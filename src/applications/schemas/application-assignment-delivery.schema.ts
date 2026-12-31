import type { ReminderStage } from '@/therapy-requests/therapy-request-assignment';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type NoticePart = 'coordinator' | 'psychologist' | 'followup';
export type DeliveryResult =
  | { outcome: 'sent'; messageId: number }
  | { outcome: 'retryable'; retryAfter?: number }
  | { outcome: 'failed' | 'markup' | 'unknown' };

@Schema({ timestamps: true, versionKey: false })
export class ApplicationAssignmentDelivery {
  @Prop({ type: String }) _id: string;
  @Prop({ required: true }) applicationId: string;
  @Prop() channel?: 'therapy-reminders-v1';
  @Prop() requestId?: string;
  @Prop() assignmentRevision?: number;
  @Prop() stage?: ReminderStage;
  @Prop() connectionId?: string;
  @Prop({ required: true }) userId: string;
  @Prop({ required: true }) telegramId: string;
  @Prop({ type: Array, required: true }) parts: Array<{
    duty: NoticePart | ReminderStage;
    revision: number;
  }>;
  @Prop({ required: true }) expiresAt: Date;
  @Prop() grantedAt?: Date;
  @Prop({ type: Object }) result?: DeliveryResult;
  @Prop({ select: false }) reportAppliedAt?: Date;
  @Prop({ select: false }) historyInvalid?: boolean;
  @Prop({ type: Object, select: false }) reconciliation?: Record<
    string,
    unknown
  >;
}

export type ApplicationAssignmentDeliveryDocument =
  HydratedDocument<ApplicationAssignmentDelivery>;
export const applicationAssignmentDeliverySchema = SchemaFactory.createForClass(
  ApplicationAssignmentDelivery,
);
applicationAssignmentDeliverySchema.index({ applicationId: 1, _id: 1 });
applicationAssignmentDeliverySchema.index({
  expiresAt: 1,
  'result.outcome': 1,
});
applicationAssignmentDeliverySchema.index({ reportAppliedAt: 1, updatedAt: 1 });
