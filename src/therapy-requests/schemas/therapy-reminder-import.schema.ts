import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
@Schema({
  collection: 'therapyReminderImports',
  versionKey: false,
  autoCreate: false,
  autoIndex: false,
})
export class TherapyReminderImportRecord {
  @Prop({ type: String }) _id: string;
  @Prop({ required: true }) cutoverAt: Date;
  @Prop({ required: true }) monthStart: Date;
  @Prop() phase?: string;
  @Prop({ type: Object }) counts?: Record<string, number>;
}
export const therapyReminderImportSchema = SchemaFactory.createForClass(
  TherapyReminderImportRecord,
);
