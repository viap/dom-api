import { ApplicationEffect } from '@/applications/application-inbox-policy';
import { ApplicationAdminDto } from '@/applications/dto/application-admin.dto';

export interface LifecycleCommand {
  operationId: string;
  expectedVersion: string;
  confirmedEffects: ApplicationEffect[];
}
export interface RestoreApplicationCommand extends LifecycleCommand {
  registration: 'keep_cancelled' | 'restore';
}
export interface PurgeApplicationCommand extends LifecycleCommand {
  reason: 'mistake' | 'test' | 'spam' | 'duplicate';
  confirmIrreversible: true;
}
export type RemovalAction = {
  allowed: boolean;
  effects: ApplicationEffect[];
  reasons: string[];
} & (
  | { action: 'trash' | 'purge' }
  | {
      action: 'restore';
      registration: RestoreApplicationCommand['registration'];
      retained: string[];
    }
);
export type RemovalPreview =
  | {
      applicationId: string;
      state: 'inbox' | 'trash';
      version: string;
      actions: RemovalAction[];
      reconciliations: Array<{
        kind: 'message' | 'assignment';
        deliveryId: string;
        version: string;
        state: 'sending' | 'unknown';
        canReconcile: boolean;
      }>;
    }
  | { applicationId: string; state: 'absent'; actions: [] };
export interface TrashedApplication extends ApplicationAdminDto {
  trash: { at: Date; by: string };
}
export interface TrashedApplicationDetail extends TrashedApplication {
  visibilityHistory: Array<{
    action: 'trash' | 'restore' | 'reply_restore';
    at: Date;
    by: string;
  }>;
}
