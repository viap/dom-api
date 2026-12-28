import { ApplicationStatus } from '../enums/application-status.enum';
import type { ClarifiedContact } from '../application-editor';

export type HandoffIntent =
  | { action: 'assign'; psychologistId: string }
  | { action: 'cancel' | 'revoke' };

export interface UpdateApplicationDto {
  mode?: 'quick_status';
  expectedVersion?: string;
  domainId?: string;
  status?: ApplicationStatus;
  assignedTo?: string | null;
  source?: {
    entityType?: string;
    entityId?: string;
    utm?: Record<string, string>;
  };
  payload?: Record<string, unknown>;
  payloadChanges?: Record<string, unknown>;
  operationId?: string;
  coordinatorRevision?: number;
  handoffRevision?: number;
  handoff?: HandoffIntent;
  clarifiedContact?: ClarifiedContact | null;
  clarifiedTelegramUsername?: string | null;
  telegramUsername?: string | null;
  note?: string;
  notes?: Array<{
    text: string;
    authorId: string;
    createdAt: string;
  }>;
}

export interface QuickStatusDto {
  mode: 'quick_status';
  status: ApplicationStatus;
  operationId: string;
  expectedVersion: string;
}
