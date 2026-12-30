import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import type { UserContext } from '@/common/user-context/user-context.interface';
import { Role } from '@/roles/enums/roles.enum';

export const switchableRoles = Object.freeze(
  Object.values(Role).filter((role): boolean => role !== Role.Admin),
);

export interface AdminRoleClaims {
  purpose: 'admin-role';
  sub: string;
  activeRole: Role;
  clientName: string;
  authMethod: 'password';
  webCredentialVersion: number;
  iat: number;
  exp: number;
}

export type SessionClaims = (UserContext & { exp?: number }) | AdminRoleClaims;

export function isWebClient(name: string | undefined) {
  return !!name && name === process.env.WEB_CLIENT_NAME;
}

export function isAdminRoleToken(
  value: SessionClaims,
): value is AdminRoleClaims {
  return (
    value &&
    'purpose' in value &&
    value.purpose === 'admin-role' &&
    !('userId' in value) &&
    !('roles' in value) &&
    typeof value.sub === 'string' &&
    !!value.sub &&
    typeof value.activeRole === 'string' &&
    !!value.activeRole &&
    value.authMethod === 'password' &&
    isWebClient(value.clientName) &&
    Number.isSafeInteger(value.iat) &&
    Number.isSafeInteger(value.exp) &&
    value.exp > value.iat &&
    value.exp > Math.floor(Date.now() / 1000)
  );
}

// Called only after AuthGuard has verified the signed version against the DB.
export function maySwitchRole(
  request: EnhancedRequest,
  now = Math.floor(Date.now() / 1000),
) {
  const actor = request?.userContext;
  return (
    !!actor &&
    !request.activeRole &&
    actor.authMethod === 'password' &&
    isWebClient(actor.clientName) &&
    actor.roles.includes(Role.Admin) &&
    Number.isSafeInteger(request.originalExp) &&
    request.originalExp > now
  );
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function requestId(value?: string) {
  return typeof value === 'string' && UUID_REGEX.test(value)
    ? value
    : randomUUID();
}

const logger = new Logger('AdminRole');
export function auditAdminRole(
  request: EnhancedRequest,
  role: Role,
  issuing = false,
) {
  const route = request.route?.path;
  const response = request.res;
  if (!response || typeof route !== 'string') return;
  if (
    !issuing &&
    (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method) ||
      /\/(bulk|entity-collection\/preview)$/.test(route))
  )
    return;
  const id = requestId(request.get('x-request-id'));
  const actorId = request.userContext.userId;
  const record = (status: number) => {
    response.off('finish', finished);
    response.off('close', closed);
    logger.log(
      JSON.stringify({
        event: issuing ? 'auth.admin_role.issued' : 'auth.admin_role.mutation',
        actorId,
        role,
        route,
        status,
        requestId: id,
      }),
    );
  };
  const finished = () => record(response.statusCode);
  // 499 is an audit-only transport status. The underlying write may still commit.
  const closed = () =>
    record(response.writableFinished ? response.statusCode : 499);
  if (response.destroyed || response.closed || response.writableFinished)
    return closed();
  response.once('finish', finished);
  response.once('close', closed);
}
