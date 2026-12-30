import type {
  AssignmentSelection,
  AcceptanceContinuation,
} from '@/therapy-requests/therapy-request-assignment';
export type AcceptanceChoice =
  | { mode: 'attach'; expectedVersion: string; clientEntryId: string }
  | { mode: 'separate'; expectedVersion: string };
export type AcceptTherapyRequestDto = Partial<AssignmentSelection> & {
  mode?: 'attach' | 'separate';
  expectedVersion?: string;
  clientEntryId?: string;
  continuation?: AcceptanceContinuation;
};
