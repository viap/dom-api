import {
  Body,
  Controller,
  Get,
  Headers,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UsePipes,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { normalizeLogin } from '@/common/utils/normalize-login';
import { GetUserContext } from '../common/user-context/user-context.decorator';
import { UserContext } from '../common/user-context/user-context.interface';
import { AuthLoginAttemptsService } from './auth-login-attempts.service';
import { AuthService } from './auth.service';
import { getClientIp, hasUntrustedClientIpHeader } from './utils/client-ip';
import { Public } from './decorators/public.decorator';
import { AuthByTelegramDto } from './dto/auth-by-telegram.dto';
import { AuthByUserDto } from './dto/auth-by-user.dto';
import { AuthFailureError } from './errors/auth-failure.error';
import { AuthFailureReason } from './enums/auth-failure-reason.enum';
import { joiAuthByTelegramSchema } from './schemas/joi.auth-by-telegram.schema';
import { joiAuthByUserSchema } from './schemas/joi.auth-by-user.schema';
import { AuthRequestMetadata } from './types/auth-request-metadata.interface';
import { Role } from '@/roles/enums/roles.enum';
import { AdminRoleAccess } from '@/roles/decorators/admin-role-access.decorator';
import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { requestId, switchableRoles } from './admin-role';
import { adminRoleSchema } from './schemas/joi.admin-role.schema';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private authService: AuthService,
    private authLoginAttemptsService: AuthLoginAttemptsService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('login/telegram')
  @HttpCode(HttpStatus.OK)
  @UsePipes(new JoiValidationPipe(joiAuthByTelegramSchema))
  async getAuthTokenForTelegram(
    @Body() data: AuthByTelegramDto,
    @Req() request: Request,
    @Headers('x-request-id') requestIdHeader?: string,
  ) {
    const normalizedTelegramId = this.normalizeTelegramId(data.telegram?.id);
    const metadata = this.getRequestMetadata(
      request,
      requestIdHeader,
      normalizedTelegramId,
      data.apiClient?.name,
    );

    // No failed-attempt lockout here: the only failure is a wrong API client,
    // which says nothing about the Telegram account, and counting it per
    // Telegram id would let anyone lock a user out of the bot. Attempts are
    // limited per IP by the route throttle.
    return this.authService.signInByTelegram(
      data.apiClient,
      data.telegram,
      metadata,
    );
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('login/user')
  @HttpCode(HttpStatus.OK)
  @UsePipes(new JoiValidationPipe(joiAuthByUserSchema))
  async getAuthTokenForUser(
    @Body() data: AuthByUserDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Headers('x-request-id') requestIdHeader?: string,
  ) {
    const normalizedLogin = normalizeLogin(data.user?.login);
    const metadata = this.getRequestMetadata(
      request,
      requestIdHeader,
      normalizedLogin,
      data.apiClient?.name,
    );

    const lockedState = this.authLoginAttemptsService.getLockedState(
      metadata.sourceIp,
      normalizedLogin,
    );

    if (normalizedLogin && lockedState.locked) {
      this.authService.logAuthFailure({
        reason: AuthFailureReason.InvalidUserCredentials,
        metadata,
        locked: true,
      });
      this.throwTooManyAttempts(response, lockedState.retryAfterSeconds);
    }

    try {
      const token = await this.authService.signInByAuthUser(
        data.apiClient,
        data.user,
        metadata,
      );
      if (normalizedLogin) {
        this.authLoginAttemptsService.reset(metadata.sourceIp, normalizedLogin);
      }
      return token;
    } catch (error) {
      if (error instanceof AuthFailureError) {
        if (
          error.reason === AuthFailureReason.InvalidUserCredentials &&
          normalizedLogin
        ) {
          const attempt = this.authLoginAttemptsService.registerFailure(
            metadata.sourceIp,
            normalizedLogin,
          );

          if (attempt.locked) {
            this.authService.logAuthFailure({
              reason: AuthFailureReason.InvalidUserCredentials,
              metadata,
              locked: true,
            });
          }
        }
      }
      throw error;
    }
  }

  @Post('admin-role')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  issueAdminRole(
    @Req() request: EnhancedRequest,
    @Body(new JoiValidationPipe(adminRoleSchema)) body: { role: Role },
  ) {
    return this.authService.issueAdminRole(request, body.role);
  }

  @Post('refresh-token')
  @HttpCode(HttpStatus.OK)
  refreshToken(@GetUserContext() userContext: UserContext) {
    return this.authService.refreshToken(userContext);
  }

  @AdminRoleAccess(...switchableRoles)
  @Get('check-token')
  @HttpCode(HttpStatus.OK)
  checkToken(): boolean {
    // NOTICE: the token itself checks in the auth guard
    return true;
  }

  @Public()
  @Get('ping')
  @HttpCode(HttpStatus.OK)
  ping(): string {
    return 'pong';
  }

  private getRequestMetadata(
    request: Request,
    requestIdHeader?: string,
    normalizedLogin?: string,
    clientName?: string,
  ): AuthRequestMetadata {
    const sourceIp = getClientIp(request);
    if (hasUntrustedClientIpHeader(request)) {
      this.logger.warn(
        JSON.stringify({ event: 'auth.client_ip_header.untrusted', sourceIp }),
      );
    }

    const userAgent = this.readHeaderValue(request.headers['user-agent']);

    return {
      requestId: requestId(requestIdHeader),
      sourceIp,
      userAgent,
      normalizedLogin,
      clientName,
    };
  }

  private readHeaderValue(value: string | string[] | undefined): string {
    if (!value) {
      return '';
    }
    return Array.isArray(value) ? value[0] || '' : value;
  }

  private normalizeTelegramId(value: string | undefined): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private throwTooManyAttempts(
    response: Response,
    retryAfterSeconds: number | undefined,
  ): never {
    if (retryAfterSeconds !== undefined) {
      response.setHeader('Retry-After', String(retryAfterSeconds));
    }
    throw new HttpException(
      {
        message: 'Too many failed attempts',
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
