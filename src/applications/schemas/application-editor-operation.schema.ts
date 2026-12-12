import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

@Schema({ timestamps: true, versionKey: false })
export class ApplicationEditorOperation {
  @Prop({ type: String }) _id: string;
  @Prop({ required: true }) fingerprint: string;
  @Prop({ type: Object }) result?: Record<string, unknown>;
}

export type ApplicationEditorOperationDocument =
  HydratedDocument<ApplicationEditorOperation>;
export const applicationEditorOperationSchema = SchemaFactory.createForClass(
  ApplicationEditorOperation,
);
