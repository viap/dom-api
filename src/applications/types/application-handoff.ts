import type {
  AssignmentSelection,
  SystemArchiveReason,
} from '@/therapy-requests/therapy-request-assignment';
import type { mongo } from 'mongoose';
import type { AcceptTherapyRequestDto } from '@/therapy-requests/dto/accept-therapy-request.dto';
import type { HandoffContacts } from '../application-editor';

export type HandoffState =
  | 'not_transferred'
  | 'planned'
  | 'awaiting'
  | 'needs_psychologist'
  | 'revoked'
  | 'accepted';

export interface AssignmentNotice {
  operation: string;
  dueAt: Date;
  state: 'pending' | 'claimed' | 'retryable' | 'sent' | 'failed' | 'unknown';
  claimId?: string;
  expiresAt?: Date;
  plain?: boolean;
  retryAt?: Date;
  returnAuthorId?: string | null;
}

export interface ApplicationHandoff {
  revision: number;
  state: HandoffState;
  reason?:
    | 'declined'
    | 'ineligible'
    | 'contact_missing'
    | 'revoked'
    | 'closed'
    | 'trashed'
    | 'deleted';
  psychologistId?: string;
  psychologistName?: string;
  recipientId?: string;
  requestId?: string;
  plannedBy?: string;
  notice?: AssignmentNotice;
  followup?: AssignmentNotice;
  deletedRequest?: {
    requestId: string;
    deliveries: Array<{
      claimId: string;
      handoffRevision: number;
      assignmentRevision: number;
    }>;
  };
}

export interface HandoffSnapshot extends HandoffContacts {
  name: string;
  description?: string;
  consultationFormat?: string;
  specialization?: string;
}

interface ReservedHandoff {
  id: string;
  requestId: string;
  at: Date;
  actorId?: string;
  previous: ApplicationHandoff;
  next: ApplicationHandoff;
  requestGuard?: mongo.Document;
  selection?: AssignmentSelection;
  restoreArchived?: boolean;
  returned?: mongo.Document;
}

export type HandoffReservation = ReservedHandoff &
  (
    | { kind: 'create'; snapshot: HandoffSnapshot }
    | { kind: 'change' | 'delete' | 'waiting' }
    | { kind: 'edit'; patch: { name?: string; descr?: string } }
    | { kind: 'manual_archive'; comment?: string }
    | { kind: 'reminder_initialize'; assignedAt?: Date }
    | {
        kind: 'system_archive';
        reason: SystemArchiveReason;
        monthStart?: Date;
        cutoverAt?: Date;
      }
    | {
        kind: 'system_restore';
        inputVersion: string;
        targetOwner: string | null;
      }
    | { kind: 'accept'; choice?: AcceptTherapyRequestDto }
  );

export const initialHandoff: ApplicationHandoff = {
  revision: 0,
  state: 'not_transferred',
};
