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
}

export type HandoffReservation = ReservedHandoff &
  (
    | { kind: 'create'; snapshot: HandoffSnapshot }
    | { kind: 'change' | 'delete' }
    | { kind: 'accept'; choice?: AcceptTherapyRequestDto }
  );

export const initialHandoff: ApplicationHandoff = {
  revision: 0,
  state: 'not_transferred',
};
