import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose from 'mongoose';
import { TherapyRequestDocument } from '@/therapy-requests/schemas/therapy-request.schema';
import { UserDocument } from '@/users/schemas/user.schema';

@Schema({ _id: false, strict: false })
export class Client {
  @Prop() clientEntryId?: string;
  @Prop() status?: string;
  @Prop() transitionedAt?: Date;
  @Prop({ type: Array, select: false, default: undefined }) history?: unknown[];
  @Prop({ type: Object, select: false }) lastTransition?: object;
  @Prop() revision?: number;
  @Prop({ required: true, type: mongoose.Schema.Types.ObjectId, ref: 'User' })
  user: UserDocument;

  @Prop({ required: true, default: '' })
  descr: string;

  @Prop({
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TherapyRequest',
  })
  therapyRequest?: TherapyRequestDocument;
}

export const clientSchema = SchemaFactory.createForClass(Client);
