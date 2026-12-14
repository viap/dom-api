import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { Contact, contactSchema } from '@/common/schemas/contact.schema';
import { Role } from '@/roles/enums/roles.enum';
import { DEFAULT_TIMEZONE } from '@/common/const/timezone';

export type UserDocument = User & Document;

@Schema()
export class User {
  @Prop({ required: true })
  name: string;

  @Prop({ unique: true, sparse: true })
  login: string;

  @Prop({ select: false })
  password: string;

  @Prop({ select: false }) mustChangePassword?: boolean;
  @Prop({ select: false }) webCredentialVersion?: number;

  @Prop({ required: true, default: [Role.User] })
  roles: Array<Role>;

  @Prop()
  descr: string;

  @Prop({ trim: true, default: DEFAULT_TIMEZONE })
  timeZone: string;

  @Prop({
    required: true,
    schema: contactSchema,
    default: [],
  })
  contacts: Array<Contact>;

  @Prop({ select: false }) manualCreationKey?: string;

  // Telegram login identity. Written only by Telegram login (new accounts, or
  // claimed by a legacy account on its first login); not part of any API
  // input schema, so profile edits cannot move a login to another account.
  @Prop({ select: false }) courseUseVersion?: number;

  @Prop()
  telegramId?: string;
}

export const userSchema = SchemaFactory.createForClass(User);

// Transform function to ensure password is never included in JSON output
userSchema.set('toJSON', {
  transform: function (_, ret) {
    delete ret.password;
    delete ret.mustChangePassword;
    delete ret.webCredentialVersion;
    delete ret.manualCreationKey;
    return ret;
  },
});

userSchema.index({ roles: 1 });
userSchema.index(
  { telegramId: 1 },
  {
    unique: true,
    partialFilterExpression: { telegramId: { $type: 'string' } },
  },
);
userSchema.index({ name: 'text' });
