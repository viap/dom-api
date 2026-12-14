import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { Role } from '@/roles/enums/roles.enum';
import { UsersService } from '@/users/users.service';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';

describe('AuthGuard', () => {
  let guard: AuthGuard;
  let authService: jest.Mocked<AuthService>;
  let usersService: jest.Mocked<UsersService>;
  let reflector: jest.Mocked<Reflector>;

  function createContext(request: Record<string, unknown>): ExecutionContext {
    return {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: jest.fn(),
      getClass: jest.fn(),
    } as unknown as ExecutionContext;
  }

  beforeEach(() => {
    authService = {
      verifyToken: jest.fn(),
    } as any;

    usersService = {
      getSessionUser: jest.fn(),
    } as any;

    reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as any;

    guard = new AuthGuard(authService, reflector, usersService);
  });

  it('uses current database roles instead of token roles', async () => {
    authService.verifyToken.mockResolvedValue({
      userId: 'user-id',
      roles: [Role.Admin],
      clientName: 'domWeb',
    });
    const user = { _id: 'user-id', roles: [Role.User] };
    usersService.getSessionUser.mockResolvedValue(user as any);
    const request: Record<string, any> = {
      headers: { authorization: 'Bearer token' },
    };

    await expect(guard.canActivate(createContext(request))).resolves.toBe(true);
    expect(request.user).toBe(user);
    expect(request.userContext).toEqual({
      userId: 'user-id',
      roles: [Role.User],
      clientName: 'domWeb',
    });
  });

  it.each([
    [{ authMethod: 'password', webCredentialVersion: 2 }, 2, false, true],
    [{ authMethod: 'password', webCredentialVersion: 1 }, 2, false, false],
    [{ authMethod: 'password', webCredentialVersion: 2 }, 2, true, false],
    [{ authMethod: 'telegram' }, 2, true, true],
    [{}, 0, false, true],
    [{}, 1, false, false],
    [{ webCredentialVersion: 0 }, 0, false, false],
    [{ authMethod: 'password' }, 0, false, false],
    [{ authMethod: 'telegram', webCredentialVersion: 0 }, 0, false, false],
  ] as const)(
    'checks signed method and version %j against %s/%s',
    async (claims, version, flag, allowed) => {
      authService.verifyToken.mockResolvedValue({
        userId: 'user-id',
        roles: [],
        ...claims,
      } as any);
      usersService.getSessionUser.mockResolvedValue({
        roles: [],
        webCredentialVersion: version,
        mustChangePassword: flag,
      } as any);
      const check = guard.canActivate(
        createContext({ headers: { authorization: 'Bearer test' } }),
      );
      if (allowed) await expect(check).resolves.toBe(true);
      else await expect(check).rejects.toThrow(UnauthorizedException);
    },
  );

  it('rejects tokens of deleted users', async () => {
    authService.verifyToken.mockResolvedValue({
      userId: 'user-id',
      roles: [Role.Admin],
    });
    usersService.getSessionUser.mockResolvedValue(null);

    await expect(
      guard.canActivate(
        createContext({ headers: { authorization: 'Bearer token' } }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects invalid tokens without a database lookup', async () => {
    authService.verifyToken.mockResolvedValue(undefined);

    await expect(
      guard.canActivate(
        createContext({ headers: { authorization: 'Bearer token' } }),
      ),
    ).rejects.toThrow(UnauthorizedException);
    expect(usersService.getSessionUser).not.toHaveBeenCalled();
  });
});
