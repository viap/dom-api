import { SetMetadata } from '@nestjs/common';
import { Role } from '@/roles/enums/roles.enum';

export const ADMIN_ROLE_ACCESS = Symbol('admin-role-access');

// Only opt in individual handlers. Where @Roles exists it owns the role list.
export const AdminRoleAccess = (...roles: Role[]): MethodDecorator =>
  SetMetadata(ADMIN_ROLE_ACCESS, roles);
