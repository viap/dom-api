import { ConflictException } from '@nestjs/common';

// Selected once by bootstrap. The operator restarts the API after migration.
let legacy = false;
let legacyRosterWrites: Promise<unknown> = Promise.resolve();

export function useLegacyCourseSchema(value: boolean) {
  legacy = value;
}

export function isLegacyCourseSchema() {
  return legacy;
}

// In legacy mode roster writes and account deletion span collections on a
// standalone MongoDB. The API already runs as a single PM2 fork.
export function withLegacyRosterWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = legacyRosterWrites.then(write);
  legacyRosterWrites = result.catch(() => undefined);
  return result;
}

export function requirePreparedCourseSchema() {
  if (isLegacyCourseSchema())
    throw new ConflictException({ code: 'COURSE_MIGRATION_REQUIRED' });
}
