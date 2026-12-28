import type {
  ApplicationTrash,
  ApplicationLifecycleOperation,
} from '@/applications/application-inbox-policy';
import type { EditorWriteAttempt } from '@/applications/application-write-attempt';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { Contact, contactSchema } from '@/common/schemas/contact.schema';
import { UserDocument } from '@/users/schemas/user.schema';
import { ApplicationFormType } from '../enums/application-form-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import type { ClarifiedContact } from '../application-editor';
import type {
  ApplicationHandoff,
  AssignmentNotice,
  HandoffReservation,
} from '../types/application-handoff';
import {
  PreferredContact,
  PreferredContactType,
} from '../types/preferred-contact.type';

export type ApplicationDocument = Application &
  Document & { createdAt: Date; updatedAt: Date };

const preferredContactSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: Object.values(PreferredContactType),
    },
    username: { type: String },
    verification: { type: String, enum: ['unverified'] },
    identityId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'TelegramIdentity',
    },
    usernameSnapshot: { type: String },
    verifiedAt: { type: String },
    phoneE164: { type: String },
    whatsappAvailable: { type: Boolean },
  },
  { _id: false, strict: true },
);

const applicationApplicantSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    contacts: { type: [contactSchema], required: true, default: [] },
    preferredContact: { type: preferredContactSchema },
  },
  { _id: false, strict: true },
);

@Schema({ timestamps: true })
export class Application {
  @Prop({ required: true, type: mongoose.Schema.Types.ObjectId, ref: 'Domain' })
  domainId: mongoose.Types.ObjectId;

  @Prop({ required: true, enum: Object.values(ApplicationFormType) })
  formType: ApplicationFormType;

  @Prop({
    type: {
      entityType: { type: String },
      entityId: { type: mongoose.Schema.Types.ObjectId },
      utm: { type: Map, of: String },
    },
    _id: false,
  })
  source?: {
    entityType?: string;
    entityId?: mongoose.Types.ObjectId;
    utm?: Record<string, string>;
  };

  @Prop({
    required: true,
    type: applicationApplicantSchema,
  })
  applicant: {
    name: string;
    contacts: Array<Contact>;
    preferredContact?: PreferredContact;
  };

  @Prop({ type: Object, default: {} })
  payload: Record<string, unknown>;

  @Prop({
    required: true,
    enum: Object.values(ApplicationStatus),
    default: ApplicationStatus.New,
  })
  status: ApplicationStatus;

  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'User' })
  assignedTo?: UserDocument;

  @Prop({
    required: true,
    type: [
      {
        text: { type: String, required: true },
        authorId: { type: mongoose.Schema.Types.ObjectId, required: true },
        createdAt: { type: String, required: true },
      },
    ],
    default: [],
  })
  notes: Array<{
    text: string;
    authorId: mongoose.Types.ObjectId;
    createdAt: string;
  }>;

  @Prop({ required: true, default: 1 })
  schemaVersion: number;

  @Prop() editRevision?: number;
  @Prop() coordinatorRevision?: number;
  @Prop({ type: Object }) coordinatorNotice?: AssignmentNotice;
  @Prop({ type: Object }) clarifiedContact?: ClarifiedContact | null;
  @Prop({ type: String }) clarifiedTelegramUsername?: string | null;
  @Prop({ type: String }) telegramUsernameOverride?: string | null;
  @Prop({ type: Object }) handoff?: ApplicationHandoff;
  @Prop({ type: Object }) reservation?: HandoffReservation;
  @Prop() activeSave?: string;
  @Prop({ type: Object }) trash?: ApplicationTrash;
  @Prop() visibilityRevision?: number;
  @Prop() replyRevision?: number;
  @Prop() registrationCancelledAt?: Date;
  @Prop({ type: Object }) registrationWrite?: {
    key: string;
    generation: number;
    applicationId: string;
  };
  @Prop() registrationGeneration?: number;
  @Prop({ type: Object }) lifecycleOperation?: ApplicationLifecycleOperation;
  @Prop({ type: Object }) replyOperation?: Record<string, unknown>;
  @Prop({ type: Object }) deliveryOperation?: Record<string, unknown>;
  @Prop() lifecycleGeneration?: number;
  @Prop({ type: [Object], default: undefined }) visibilityHistory?: Record<
    string,
    unknown
  >[];
  @Prop({ type: [Object], default: undefined }) lifecycleReceipts?: Record<
    string,
    unknown
  >[];
  @Prop() creationProtocolVersion?: number;
  @Prop({ type: Boolean }) purgePristine?: boolean;
  @Prop({ type: Object }) initialNotification?: Record<string, unknown>;
  @Prop({ type: Object }) intakePending?: {
    key: string;
    generation: number;
    startedAt: Date;
  };
  @Prop({ type: Object }) writeAttempt?: EditorWriteAttempt;
}

export const applicationSchema = SchemaFactory.createForClass(Application);
applicationSchema.index({ domainId: 1, formType: 1, status: 1, createdAt: -1 });
applicationSchema.index(
  { assignedTo: 1, status: 1, createdAt: -1 },
  { sparse: true },
);
applicationSchema.index({ 'source.entityType': 1, 'source.entityId': 1 });
applicationSchema.index({ 'handoff.state': 1, 'handoff.notice.dueAt': 1 });
applicationSchema.index({
  'coordinatorNotice.state': 1,
  'coordinatorNotice.dueAt': 1,
});
applicationSchema.index({
  'handoff.notice.state': 1,
  'handoff.notice.dueAt': 1,
});
applicationSchema.index({
  'handoff.followup.state': 1,
  'handoff.followup.dueAt': 1,
});
applicationSchema.index({
  'coordinatorNotice.state': 1,
  'coordinatorNotice.expiresAt': 1,
});
applicationSchema.index({
  'handoff.notice.state': 1,
  'handoff.notice.expiresAt': 1,
});
applicationSchema.index({
  'handoff.followup.state': 1,
  'handoff.followup.expiresAt': 1,
});
applicationSchema.index({ 'reservation.id': 1 }, { sparse: true });
applicationSchema.index({ activeSave: 1 }, { sparse: true });
applicationSchema.index({ registrationWrite: 1 }, { sparse: true });
applicationSchema.index(
  { 'intakePending.startedAt': 1 },
  { partialFilterExpression: { intakePending: { $exists: true } } },
);
applicationSchema.index({ 'lifecycleOperation.phase': 1 }, { sparse: true });
applicationSchema.index({ 'trash.at': -1, _id: -1 });
// Keep list order stable, including when timestamps coincide. These partial
// indexes also cover pre-protocol rows where trash is absent.
applicationSchema.index(
  { createdAt: -1, _id: -1 },
  { partialFilterExpression: { trash: null } },
);
applicationSchema.index(
  { status: 1, createdAt: -1, _id: -1 },
  { partialFilterExpression: { trash: null } },
);
applicationSchema.index(
  { 'lifecycleOperation.startedAt': 1, _id: 1 },
  { partialFilterExpression: { 'lifecycleOperation.key': { $exists: true } } },
);
applicationSchema.index(
  { _id: 1, 'replyOperation.key': 1 },
  { partialFilterExpression: { replyOperation: { $exists: true } } },
);
applicationSchema.index({ 'lifecycleReceipts.key': 1 }, { sparse: true });
// Equality queue prefixes followed by _id retain recovery traversal order.
applicationSchema.index(
  { 'deliveryOperation.kind': 1, _id: 1 },
  { partialFilterExpression: { 'deliveryOperation.kind': { $exists: true } } },
);
applicationSchema.index(
  { 'initialNotification.state': 1, creationProtocolVersion: 1, _id: 1 },
  { partialFilterExpression: { 'initialNotification.state': 'pending' } },
);
applicationSchema.index(
  { 'writeAttempt.phase': 1, _id: 1 },
  { partialFilterExpression: { 'writeAttempt.phase': 'reserved' } },
);
applicationSchema.index(
  { _id: 1, activeSave: 1 },
  { partialFilterExpression: { activeSave: { $exists: true } } },
);
