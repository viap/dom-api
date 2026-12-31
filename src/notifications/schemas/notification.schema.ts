import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { Role } from '@/roles/enums/roles.enum';
import { UserDocument } from '@/users/schemas/user.schema';
import { NotificationStatuses } from '../enums/notification-statuses.enum';
import { NotificationTypes } from '../enums/notification-types.enum';
import { NotificationMessageEntity } from '../types/notification-message-entity';

export type NotificationDocument = Notification &
  Document & { createdAt: Date; updatedAt: Date };

@Schema({ timestamps: true })
export class Notification {
  @Prop({ type: Object, select: false })
  therapyReturn?: {
    requestId: string;
    assignmentRevision: number | null;
    authorId: string;
  };

  @Prop({ type: Object, select: false })
  applicationEvent?: {
    version: 1;
    kind: 'creation' | 'reply';
    eventId: string;
    applicationId: mongoose.Types.ObjectId;
  };

  @Prop({ select: false })
  dispatchClosed?: boolean;

  @Prop({
    type: [mongoose.Schema.Types.ObjectId],
    default: undefined,
    select: false,
  })
  applicationReferences?: mongoose.Types.ObjectId[];

  @Prop({ required: true, default: () => new Date() })
  startsAt: Date;

  @Prop({ required: false })
  finishAt?: Date;

  @Prop({ required: false, default: '' })
  title: string;

  @Prop({ required: false, default: '' })
  message: string;

  @Prop({
    required: false,
    type: [
      {
        _id: false,
        type: { type: String, required: true },
        offset: { type: Number, required: true },
        length: { type: Number, required: true },
        url: { type: String, required: false },
      },
    ],
    default: [],
  })
  messageEntities: Array<NotificationMessageEntity>;

  @Prop({ required: true, default: [] })
  roles: Array<Role>;

  @Prop({
    required: true,
    type: Array<{ type: mongoose.Schema.Types.ObjectId; ref: 'User' }>,
    default: [],
  })
  recipients: Array<UserDocument>;

  @Prop({
    required: true,
    type: Array<{ type: mongoose.Schema.Types.ObjectId; ref: 'User' }>,
    default: [],
  })
  received: Array<UserDocument>;

  @Prop({ required: true })
  type: NotificationTypes;

  @Prop({ required: true, default: NotificationStatuses.ACTIVE })
  status: NotificationStatuses;
}

export const schemaNotification = SchemaFactory.createForClass(Notification);

schemaNotification.set('toJSON', {
  transform: (_document, value) => {
    delete value.therapyReturn;
    delete value.applicationEvent;
    delete value.applicationReferences;
    delete value.dispatchClosed;
    return value;
  },
});

schemaNotification.index({ status: 1, startsAt: 1, finishAt: 1 });
schemaNotification.index({ recipients: 1 });
schemaNotification.index({ received: 1 });
schemaNotification.index({ roles: 1 });
schemaNotification.index(
  { 'applicationEvent.kind': 1, 'applicationEvent.eventId': 1 },
  { unique: true, partialFilterExpression: { 'applicationEvent.version': 1 } },
);
schemaNotification.index({ 'applicationEvent.applicationId': 1 });

schemaNotification.set('toObject', {
  transform: (_document, value) => {
    delete value.therapyReturn;
    return value;
  },
});
