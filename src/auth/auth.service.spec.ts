import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { ApiClientsService } from '../api-clients/api-clients.service';
import { UsersService } from '../users/users.service';
import { AuthService } from './auth.service';
import { AuthFailureReason } from './enums/auth-failure-reason.enum';

describe('AuthService', () => {
  let service: AuthService;
  let mockApiClientsService: any;
  let mockUsersService: any;
  let mockJwtService: any;

  beforeEach(async () => {
    mockApiClientsService = {
      findOne: jest.fn(),
    };

    mockJwtService = {
      verifyAsync: jest.fn(),
      signAsync: jest.fn(),
    };

    mockUsersService = {
      getById: jest.fn(),
      getByTelegramId: jest.fn(),
      getByAuthUser: jest.fn(),
      create: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: ApiClientsService,
          useValue: mockApiClientsService,
        },
        {
          provide: JwtService,
          useValue: mockJwtService,
        },
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('isAvailableClient returns true only for exact secret match', () => {
    mockApiClientsService.findOne.mockReturnValue({
      name: 'domWeb',
      password: 'expected-password',
    });

    expect(
      service.isAvailableClient({
        name: 'domWeb',
        password: 'expected-password',
      }),
    ).toBe(true);
    expect(
      service.isAvailableClient({
        name: 'domWeb',
        password: 'wrong-password',
      }),
    ).toBe(false);
  });

  it('throws invalid_api_client reason when api client credentials are wrong', async () => {
    mockApiClientsService.findOne.mockReturnValue({
      name: 'domWeb',
      password: 'expected-password',
    });

    await expect(
      service.signInByAuthUser(
        { name: 'domWeb', password: 'wrong-password' },
        { login: 'vbirilov', password: 'pass' },
        {
          requestId: 'req-1',
          sourceIp: '127.0.0.1',
          normalizedLogin: 'vbirilov',
        },
      ),
    ).rejects.toMatchObject({
      reason: AuthFailureReason.InvalidApiClient,
    });
  });

  it('throws invalid_user_credentials reason when user auth fails', async () => {
    mockApiClientsService.findOne.mockReturnValue({
      name: 'domWeb',
      password: 'expected-password',
    });
    mockUsersService.getByAuthUser.mockResolvedValue(null);

    await expect(
      service.signInByAuthUser(
        { name: 'domWeb', password: 'expected-password' },
        { login: 'vbirilov', password: 'pass' },
        {
          requestId: 'req-2',
          sourceIp: '127.0.0.1',
          normalizedLogin: 'vbirilov',
        },
      ),
    ).rejects.toMatchObject({
      reason: AuthFailureReason.InvalidUserCredentials,
    });
  });

  describe('signInByTelegram', () => {
    const originalBotClientName = process.env.BOT_CLIENT_NAME;
    const originalBotClientPassword = process.env.BOT_CLIENT_PASSWORD;
    const telegram = { id: '12345', username: '' };

    beforeEach(() => {
      process.env.BOT_CLIENT_NAME = 'domBot';
      process.env.BOT_CLIENT_PASSWORD = 'expected-password';
      mockApiClientsService.findOne.mockImplementation((name: string) => ({
        name,
        password: 'expected-password',
      }));
      mockJwtService.signAsync.mockResolvedValue('signed-token');
    });

    afterEach(() => {
      process.env.BOT_CLIENT_NAME = originalBotClientName;
      process.env.BOT_CLIENT_PASSWORD = originalBotClientPassword;
    });

    it('rejects a valid non-bot client without touching users', async () => {
      await expect(
        service.signInByTelegram(
          { name: 'domWeb', password: 'expected-password' },
          telegram,
        ),
      ).rejects.toMatchObject({
        reason: AuthFailureReason.InvalidApiClient,
      });
      expect(mockUsersService.getByTelegramId).not.toHaveBeenCalled();
    });

    it('issues a token for the bot client', async () => {
      mockUsersService.getByTelegramId.mockResolvedValue({
        _id: { toString: () => 'user-id' },
        roles: ['user'],
      });

      await expect(
        service.signInByTelegram(
          { name: 'domBot', password: 'expected-password' },
          telegram,
        ),
      ).resolves.toEqual({ auth_token: 'signed-token' });
      expect(mockJwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ authMethod: 'telegram' }),
      );
    });
  });

  it('returns auth token when credentials are valid', async () => {
    mockApiClientsService.findOne.mockReturnValue({
      name: 'domWeb',
      password: 'expected-password',
    });
    mockUsersService.getByAuthUser.mockResolvedValue({
      _id: { toString: () => 'user-id' },
      roles: ['admin'],
    });
    mockJwtService.signAsync.mockResolvedValue('signed-token');

    await expect(
      service.signInByAuthUser(
        { name: 'domWeb', password: 'expected-password' },
        { login: 'vbirilov', password: 'pass' },
        {
          requestId: 'req-3',
          sourceIp: '127.0.0.1',
          normalizedLogin: 'vbirilov',
        },
      ),
    ).resolves.toEqual({
      auth_token: 'signed-token',
    });
  });
  it('refresh keeps a verified old version during a concurrent reset and never promotes legacy JWTs', async () => {
    mockUsersService.getById.mockResolvedValue({
      roles: ['user'],
      webCredentialVersion: 5,
    });
    for (const claims of [
      {},
      { authMethod: 'password' as const, webCredentialVersion: 4 },
      { authMethod: 'telegram' as const },
    ]) {
      await service.refreshToken({ userId: 'account', roles: [], ...claims });
      expect(mockJwtService.signAsync).toHaveBeenLastCalledWith({
        userId: 'account',
        roles: ['user'],
        ...claims,
      });
    }
  });
});
