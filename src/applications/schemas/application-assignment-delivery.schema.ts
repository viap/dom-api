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
  @Prop({ required: true }) userId: string;
  @Prop({ required: true }) telegramId: string;
  @Prop({ type: Array, required: true }) parts: Array<{
    duty: NoticePart;
    revision: number;
  }>;
  @Prop({ required: true }) expiresAt: Date;
  @Prop() grantedAt?: Date;
  @Prop({ type: Object }) result?: DeliveryResult;
}

export type ApplicationAssignmentDeliveryDocument =
  HydratedDocument<ApplicationAssignmentDelivery>;
export const applicationAssignmentDeliverySchema = SchemaFactory.createForClass(
  ApplicationAssignmentDelivery,
);
