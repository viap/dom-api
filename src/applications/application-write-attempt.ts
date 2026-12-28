import { HttpException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ApplicationWriteAttempt } from '@/applications/application-inbox-policy';

const instance = randomUUID();
const startedAt = new Date(Date.now() - process.uptime() * 1000);
const running = new Set<string>();

export interface EditorWriteAttempt extends ApplicationWriteAttempt {
  owner?: {
    host: string;
    pid: number;
    instance: string;
    startedAt: Date;
    token: string;
  };
  uncertain?: boolean;
  rejection?: string;
  rejectionStatus?: number;
  // One remaining cleanup pass, never permission to run the command again.
  cleanup?: 'release' | 'reject';
}

export function startEditorExecution() {
  const owner = {
    host: hostname(),
    pid: process.pid,
    instance,
    startedAt,
    token: randomUUID(),
  };
  running.add(owner.token);
  return { owner, finish: () => running.delete(owner.token) };
}

export function editorOwnerStopped(attempt: EditorWriteAttempt) {
  const previous = attempt.owner;
  // Legacy reservations and unknown transport outcomes need explicit evidence;
  // neither elapsed time nor a matching command key establishes ownership.
  if (!previous?.token || previous.host !== hostname() || attempt.uncertain)
    return false;
  if (previous.instance === instance) return !running.has(previous.token);
  if (previous.pid === process.pid)
    return new Date(previous.startedAt).getTime() < startedAt.getTime();
  if (!Number.isInteger(previous.pid) || previous.pid <= 0) return false;
  try {
    process.kill(previous.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export const editorAttemptFilter = (attempt: EditorWriteAttempt) => ({
  'writeAttempt.phase': 'reserved' as const,
  'writeAttempt.key': attempt.key,
  'writeAttempt.generation': attempt.generation,
  'writeAttempt.owner.token': attempt.owner?.token,
});

export function terminalEditorError(error: unknown): string | undefined {
  if (!(error instanceof HttpException)) return;
  const response = error.getResponse();
  const code =
    typeof response === 'object'
      ? (response as { code?: string }).code
      : undefined;
  if (error.getStatus() === 503 && code === 'application_assignments_disabled')
    return code;
  if ([400, 403, 404].includes(error.getStatus()))
    return code ?? 'application_command_invalid';
  if (
    error.getStatus() === 409 &&
    [
      'application_version_conflict',
      'application_registration_unavailable',
      'coordinator_changed',
      'notes_changed',
      'handoff_changed',
      'telegram_contact_connected',
    ].includes(code)
  )
    return code;
}
