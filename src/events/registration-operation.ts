import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ApplicationLifecycleOperation } from '@/applications/application-inbox-policy';

export const registrationOwner = {
  host: hostname(),
  pid: process.pid,
  startedAt: new Date(Date.now() - process.uptime() * 1000),
  instanceId: randomUUID(),
};
export interface RegistrationOperation {
  key: string;
  generation: number;
  phase: 'acquired' | 'writing' | 'recovering';
  owner: typeof registrationOwner;
  startedAt: Date;
  applicationId: string;
  kind: 'intake' | 'edit' | 'visibility';
  targetKey?: string;
  applicationOperation?: {
    key: string;
    generation: number;
    phase?: ApplicationLifecycleOperation['phase'];
  };
}
export function newRegistrationKey() {
  return JSON.stringify({ ...registrationOwner, commandId: randomUUID() });
}
export function ownerFromRegistrationKey(
  key: string,
): typeof registrationOwner | undefined {
  try {
    const owner = JSON.parse(key);
    if (
      typeof owner.host === 'string' &&
      Number.isInteger(owner.pid) &&
      typeof owner.instanceId === 'string' &&
      Number.isFinite(new Date(owner.startedAt).getTime())
    )
      return owner;
  } catch {
    /* Legacy/unknown ownership is not proof of a stopped process. */
  }
  return undefined;
}
// Shared by every connection/service instance in this process, including recovery.
export const activeRegistrations = new Set<string>();
export const registrationEnded = new Map<string, number>();
export function registrationOwnerStopped(op: RegistrationOperation): boolean {
  const other = op.owner;
  if (!other || other.host !== registrationOwner.host) return false;
  if (other.pid === registrationOwner.pid) {
    if (
      other.instanceId === registrationOwner.instanceId &&
      new Date(other.startedAt).getTime() ===
        registrationOwner.startedAt.getTime()
    )
      return !activeRegistrations.has(op.key);
    return (
      other.instanceId !== registrationOwner.instanceId &&
      new Date(other.startedAt).getTime() <
        registrationOwner.startedAt.getTime()
    );
  }
  try {
    process.kill(other.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
export function eventRegistrationBusy(): never {
  throw new ConflictException({
    statusCode: 409,
    code: 'event_registration_busy',
    message: 'Event registration is busy',
    retryable: true,
  });
}
export function withoutRegistrationInternals<T>(event: T): T {
  const value = { ...event } as T & {
    registrationOperation?: unknown;
    registrationRevision?: unknown;
  };
  delete value.registrationOperation;
  delete value.registrationRevision;
  return value as T;
}
