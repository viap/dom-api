import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

@Schema({ timestamps: true, versionKey: false })
export class ApplicationEditorOperation {
  @Prop({ type: String }) _id: string;
  @Prop({ required: true }) fingerprint: string;
  @Prop() applicationId?: string;
  @Prop() actorId?: string;
  @Prop() operationId?: string;
  @Prop({ enum: ['editor', 'quick_status'] }) action?: string;
  @Prop() errorCode?: string;
  @Prop() errorStatus?: number;
  @Prop({ type: Object }) result?: Record<string, unknown>;
}

export type ApplicationEditorOperationDocument =
  HydratedDocument<ApplicationEditorOperation>;
export const applicationEditorOperationSchema = SchemaFactory.createForClass(
  ApplicationEditorOperation,
);
applicationEditorOperationSchema.index({ applicationId: 1, _id: 1 });
// Legacy receipts may only identify the application in their saved result.
applicationEditorOperationSchema.index(
  { 'result._id': 1, _id: 1 },
  { partialFilterExpression: { 'result._id': { $exists: true } } },
);
