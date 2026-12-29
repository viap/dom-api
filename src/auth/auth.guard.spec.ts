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

  it('projects one role on a distinct document, retaining the real actor and timezone', async () => {
    const previous = process.env.WEB_CLIENT_NAME;
    process.env.WEB_CLIENT_NAME = 'web';
    try {
      const now = Math.floor(Date.now() / 1000);
      const user = {
        roles: [Role.Admin, Role.Accountant],
        timeZone: '+04:00',
        $clone() {
          return { ...this };
        },
      };
      usersService.getSessionUser.mockResolvedValue(user as any);
      const payload = {
        purpose: 'admin-role',
        sub: 'owner',
        clientName: 'web',
        authMethod: 'password',
        webCredentialVersion: 0,
        activeRole: Role.Editor,
        iat: now,
        exp: now + 5,
      } as const;
      authService.verifyToken.mockResolvedValue(payload);
      const req: any = { headers: { authorization: 'Bearer token' } };
      await guard.canActivate(createContext(req));
      expect(req.user).not.toBe(user);
      expect(user.roles).toEqual([Role.Admin, Role.Accountant]);
      expect(req.user).toMatchObject({
        timeZone: '+04:00',
        roles: [Role.Editor],
      });
      expect(req.userContext).toEqual({
        userId: 'owner',
        roles: [Role.Editor],
        authMethod: 'password',
        clientName: 'web',
        webCredentialVersion: 0,
      });
      for (const changes of [
        { mustChangePassword: true },
        { webCredentialVersion: 1 },
        null,
      ]) {
        usersService.getSessionUser.mockResolvedValue(
          changes ? ({ ...user, ...changes } as any) : null,
        );
        await expect(guard.canActivate(createContext(req))).rejects.toThrow(
          UnauthorizedException,
        );
      }
    } finally {
      if (previous === undefined) delete process.env.WEB_CLIENT_NAME;
      else process.env.WEB_CLIENT_NAME = previous;
    }
  });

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
