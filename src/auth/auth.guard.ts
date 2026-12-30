import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import {
  CanActivate,
  ForbiddenException,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  auditAdminRole,
  isAdminRoleToken,
  SessionClaims,
  switchableRoles,
} from './admin-role';
import { Role } from '@/roles/enums/roles.enum';
import extractTokenFromHeaders from '@/common/utils/extract-token-from-headers';
import { UsersService } from '@/users/users.service';
import { AuthService } from './auth.service';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private authService: AuthService,
    private reflector: Reflector,
    private usersService: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<EnhancedRequest>();
    const token = extractTokenFromHeaders(request.headers);
    if (!token) {
      throw new UnauthorizedException();
    }

    let verified: SessionClaims | undefined;
    try {
      verified = await this.authService.verifyToken(token);
    } catch {
      throw new UnauthorizedException();
    }

    const payload = verified;
    if (!payload || typeof payload !== 'object')
      throw new UnauthorizedException();
    const working = isAdminRoleToken(payload);
    if (
      !working &&
      ('purpose' in payload ||
        'sub' in payload ||
        'activeRole' in payload ||
        typeof payload.userId !== 'string' ||
        !payload.userId)
    )
      throw new UnauthorizedException();
    const userId = working ? payload.sub : payload.userId;

    // Roles come from the database, not the token, so role changes and
    // deleted accounts take effect before the token expires.
    const user = await this.usersService.getSessionUser(userId);
    if (!user) {
      throw new UnauthorizedException();
    }

    const version = user.webCredentialVersion ?? 0;
    const method = payload.authMethod;
    const legacy =
      method === undefined &&
      payload.webCredentialVersion === undefined &&
      version === 0;
    const password =
      method === 'password' &&
      Number.isSafeInteger(payload.webCredentialVersion) &&
      payload.webCredentialVersion >= 0 &&
      payload.webCredentialVersion === version;
    const telegram =
      method === 'telegram' && payload.webCredentialVersion === undefined;
    if (!telegram && (user.mustChangePassword || !(legacy || password)))
      throw new UnauthorizedException();
    if (working) {
      if (!user.roles.includes(Role.Admin))
        throw new ForbiddenException({ code: 'ADMIN_ROLE_REVOKED' });
      if (!switchableRoles.includes(payload.activeRole))
        throw new ForbiddenException({ code: 'ADMIN_ROLE_UNAVAILABLE' });
      request.activeRole = payload.activeRole;
      request.user = user.$clone();
      request.user.roles = [payload.activeRole];
    } else {
      request.originalExp = payload.exp;
      request.user = user;
    }
    request.userContext = {
      userId,
      roles: request.user.roles,
      clientName: payload.clientName,
      ...(method ? { authMethod: method } : {}),
      ...(password
        ? { webCredentialVersion: payload.webCredentialVersion }
        : {}),
    };
    if (working) auditAdminRole(request, payload.activeRole);
    return true;
  }
}
