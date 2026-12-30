import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ADMIN_ROLE_ACCESS } from './decorators/admin-role-access.decorator';
import { ROLES_KEY } from './decorators/role.docorator';
import { Role } from './enums/roles.enum';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<Array<Role>>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    const { user, userContext, activeRole } = context
      .switchToHttp()
      .getRequest<EnhancedRequest>();
    if (activeRole) {
      const allowed = this.reflector.get<Role[]>(
        ADMIN_ROLE_ACCESS,
        context.getHandler(),
      );
      if (!allowed) return false;
      return requiredRoles
        ? requiredRoles.includes(Role.Admin) &&
            requiredRoles.includes(activeRole)
        : allowed.includes(activeRole);
    }
    if (!requiredRoles) return true;

    const contextRoles = userContext ? userContext.roles : [];
    const availableRoles = user ? user.roles : contextRoles;

    return requiredRoles.some((role) => availableRoles.includes(role));
  }
}
