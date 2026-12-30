import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { Role } from '@/roles/enums/roles.enum';
import {
  AdminRoleClaims,
  SessionClaims,
  maySwitchRole,
  switchableRoles,
  auditAdminRole,
} from './admin-role';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'crypto';
import { ApiClientsService } from '@/api-clients/api-clients.service';
import { ApiClientDto } from '@/api-clients/dto/api-client.dto';
import { normalizeLogin } from '@/common/utils/normalize-login';
import { isSameSecret } from '@/common/utils/same-secret';
import { isTrustedApiClient } from './utils/client-ip';
import { UsersService } from '@/users/users.service';
import { UserContext } from '../common/user-context/user-context.interface';
import { AuthUserDto } from './dto/auth-user.dto';
import { TelegramUserDto } from './dto/telegram.dto';
import { AuthFailureError } from './errors/auth-failure.error';
import { AuthFailureReason } from './enums/auth-failure-reason.enum';
import {
  AuthFailureLogContext,
  AuthRequestMetadata,
} from './types/auth-request-metadata.interface';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private clientService: ApiClientsService,
    private jwtService: JwtService,
    private userService: UsersService,
  ) {}

  async verifyToken(token: string): Promise<SessionClaims | undefined> {
    return await this.jwtService.verifyAsync(token).catch(() => undefined);
  }

  isAvailableClient(initClient: ApiClientDto): boolean {
    const apiClient = this.clientService.findOne(initClient.name);

    if (!apiClient?.password) {
      return false;
    }

    return isSameSecret(apiClient.password, initClient.password || '');
  }

  async signInByTelegram(
    initClient: ApiClientDto,
    telegram: TelegramUserDto,
    metadata?: AuthRequestMetadata,
  ): Promise<{ auth_token: string }> | never {
    const authMetadata = this.buildAuthMetadata(metadata, {
      normalizedLogin: metadata?.normalizedLogin,
      clientName: initClient?.name || metadata?.clientName,
    });

    // Telegram identity is trusted only from the bot, which receives it from
    // Telegram itself. Other clients would let callers pick any Telegram id.
    if (!isTrustedApiClient(initClient, 'BOT')) {
      this.logAuthFailure({
        reason: AuthFailureReason.InvalidApiClient,
        metadata: authMetadata,
      });
      throw new AuthFailureError(AuthFailureReason.InvalidApiClient);
    }

    const user =
      (await this.userService.getByTelegramId(telegram.id)) ||
      (await this.userService.createFromTelegram(telegram));

    const payload: UserContext = {
      userId: user._id.toString(),
      authMethod: 'telegram',
      roles: user.roles,
      clientName: initClient.name,
    };

    return { auth_token: await this.jwtService.signAsync(payload) };
  }

  async signInByAuthUser(
    initClient: ApiClientDto,
    authUser: AuthUserDto,
    metadata?: AuthRequestMetadata,
  ): Promise<{ auth_token: string }> | never {
    const normalizedLogin = normalizeLogin(authUser?.login);
    const authMetadata = this.buildAuthMetadata(metadata, {
      normalizedLogin: metadata?.normalizedLogin || normalizedLogin,
      clientName: metadata?.clientName || initClient?.name,
    });

    if (!this.isAvailableClient(initClient)) {
      this.logAuthFailure({
        reason: AuthFailureReason.InvalidApiClient,
        metadata: authMetadata,
      });
      throw new AuthFailureError(AuthFailureReason.InvalidApiClient);
    }

    let user = await this.userService.getByAuthUser(authUser);

    if (!user) {
      this.logAuthFailure({
        reason: AuthFailureReason.InvalidUserCredentials,
        metadata: authMetadata,
      });
      throw new AuthFailureError(AuthFailureReason.InvalidUserCredentials);
    }

    if (authUser.newPassword !== undefined) {
      if (
        !user.mustChangePassword ||
        user._id.toString() !== authUser.passwordChangeUserId ||
        user.webCredentialVersion !== authUser.passwordChangeVersion
      )
        throw new ConflictException({ code: 'CREDENTIALS_CHANGED' });
      user = await this.userService.replacePassword(
        user,
        authUser.newPassword,
        true,
      );
    } else if (user.mustChangePassword) {
      throw new ForbiddenException({
        code: 'PASSWORD_CHANGE_REQUIRED',
        passwordChangeUserId: user._id.toString(),
        passwordChangeVersion: user.webCredentialVersion ?? 0,
      });
    }
    const payload: UserContext = {
      userId: user._id.toString(),
      authMethod: 'password',
      webCredentialVersion: user.webCredentialVersion ?? 0,
      roles: user.roles,
      clientName: initClient.name,
    };

    return { auth_token: await this.jwtService.signAsync(payload) };
  }

  async issueAdminRole(request: EnhancedRequest, role: Role) {
    const iat = Math.floor(Date.now() / 1000);
    if (!maySwitchRole(request, iat) || !switchableRoles.includes(role))
      throw new ForbiddenException();
    const actor = request.userContext;
    const claims: Omit<AdminRoleClaims, 'exp'> = {
      purpose: 'admin-role',
      sub: actor.userId,
      activeRole: role,
      clientName: actor.clientName,
      authMethod: 'password',
      webCredentialVersion: actor.webCredentialVersion,
      iat,
    };
    const auth_token = await this.jwtService.signAsync(claims, {
      expiresIn: request.originalExp - iat,
    });
    auditAdminRole(request, role, true);
    return { auth_token, role, actorId: actor.userId };
  }

  async refreshToken(userContext?: UserContext) {
    const user = await this.userService.getById(userContext.userId);

    if (!user) {
      throw new UnauthorizedException();
    }

    const tokenPayload: UserContext = {
      ...userContext,
      roles: user.roles,
    };

    return { auth_token: await this.jwtService.signAsync(tokenPayload) };
  }

  logAuthFailure(context: AuthFailureLogContext): void {
    const { reason, metadata, locked = false } = context;
    const loginFingerprint = metadata.normalizedLogin
      ? this.getLoginFingerprint(metadata.normalizedLogin)
      : undefined;

    this.logger.warn(
      JSON.stringify({
        event: 'auth.login.failure',
        reason,
        requestId: metadata.requestId,
        sourceIp: metadata.sourceIp,
        userAgent: metadata.userAgent,
        clientName: metadata.clientName,
        loginFingerprint,
        locked,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  private getLoginFingerprint(normalizedLogin: string): string {
    return createHash('sha256')
      .update(normalizedLogin)
      .digest('hex')
      .slice(0, 16);
  }

  private buildAuthMetadata(
    metadata: AuthRequestMetadata | undefined,
    overrides: Partial<AuthRequestMetadata>,
  ): AuthRequestMetadata {
    return {
      requestId: metadata?.requestId || 'unknown',
      sourceIp: metadata?.sourceIp || 'unknown',
      userAgent: metadata?.userAgent,
      normalizedLogin: metadata?.normalizedLogin,
      clientName: metadata?.clientName,
      ...overrides,
    };
  }
}
