import type { Application } from '@/applications/schemas/application.schema';
import type { ApplicationStatusControl } from '@/applications/application-inbox-policy';
import type { ApplicationHandoffService } from '@/applications/application-handoff.service';

// Internal lifecycle/queue state is deliberately absent, even for lean reads.
export interface ApplicationAdminDto
  extends Pick<
    Application,
    | 'domainId'
    | 'formType'
    | 'source'
    | 'applicant'
    | 'payload'
    | 'status'
    | 'assignedTo'
    | 'schemaVersion'
    | 'clarifiedContact'
    | 'clarifiedTelegramUsername'
  > {
  _id: unknown;
  createdAt: Date;
  updatedAt: Date;
  coordinatorRevision: number;
  coordinator: {
    id: string;
    name: string;
    eligible: boolean;
    exists: boolean;
    telegramLinked: boolean;
  } | null;
  notes: Array<Application['notes'][number] & { authorName: string }>;
  telegramContact: { connected: boolean; username?: string };
  handoffSummary: ReturnType<ApplicationHandoffService['summarize']>;
  assignmentsEnabled: boolean;
  statusControl: ApplicationStatusControl;
  registrationCancelledAt?: Date;
}
