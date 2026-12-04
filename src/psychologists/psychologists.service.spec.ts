import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { CourseOpening } from './course-opening';
import { PsychologistsService } from './psychologists.service';
import { Psychologist } from './schemas/psychologist.schema';
import { UsersService } from '../users/users.service';
import { SocialNetworks } from '../common/enums/social-networks.enum';

describe('PsychologistService', () => {
  let service: PsychologistsService;
  let mockUsersService: {
    getById: jest.Mock;
    create: jest.Mock;
    update: jest.Mock;
    getByTelegramUserName: jest.Mock;
  };

  beforeEach(async () => {
    const mockPsychologistModel = {
      db: {
        db: {
          collection: jest.fn(() => ({
            findOne: jest.fn().mockResolvedValue(null),
          })),
        },
      },
      find: jest.fn(),
      findById: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      findByIdAndUpdate: jest.fn(),
      findByIdAndDelete: jest.fn(),
    };

    mockUsersService = {
      getById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      getByTelegramUserName: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PsychologistsService,
        {
          provide: getModelToken(Psychologist.name),
          useValue: mockPsychologistModel,
        },
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
      ],
    }).compile();

    service = module.get<PsychologistsService>(PsychologistsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('getAll excludes clients and keeps only active psychologists', async () => {
    const model = (service as any).psychologistModel;
    const query = {
      select: jest.fn().mockReturnThis(),
      populate: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([
        { _id: 'p1', user: { name: 'A' } },
        { _id: 'p3', user: null },
      ]),
    };
    model.find.mockReturnValue(query);

    const result = await service.getAll();

    expect(query.select).toHaveBeenCalledWith(
      'user currency sessionDurations education isInTheClub __v',
    );
    expect(query.populate).toHaveBeenCalledWith({
      path: 'user',
      select: 'name',
      match: { roles: 'psychologist' },
    });
    expect(result.map((item) => item._id)).toEqual(['p1']);
  });

  it('getDirectoryEntry excludes clients and rejects invalid ids', async () => {
    const model = (service as any).psychologistModel;
    const query = {
      select: jest.fn().mockReturnThis(),
      populate: jest.fn().mockReturnThis(),
      exec: jest
        .fn()
        .mockResolvedValueOnce({ _id: 'p1', user: { name: 'A' } })
        .mockResolvedValueOnce({ _id: 'p2', user: null }),
    };
    model.findById.mockReturnValue(query);

    await expect(service.getDirectoryEntry('not-an-id')).resolves.toBeNull();
    await expect(
      service.getDirectoryEntry('507f1f77bcf86cd799439011'),
    ).resolves.toEqual({ _id: 'p1', user: { name: 'A' } });
    await expect(
      service.getDirectoryEntry('507f1f77bcf86cd799439012'),
    ).resolves.toBeNull();

    expect(query.select).toHaveBeenCalledWith(
      'user currency sessionDurations education isInTheClub __v',
    );
    expect(query.populate).toHaveBeenCalledWith({
      path: 'user',
      select: 'name',
      match: { roles: 'psychologist' },
    });
  });

  const owner = '507f1f77bcf86cd799439011';
  const userId = '507f1f77bcf86cd799439012';
  let open: jest.SpyInstance;
  beforeEach(() => {
    open = jest
      .spyOn(CourseOpening.prototype, 'addManual')
      .mockImplementation(async (_descr, _existing, command) => {
        await command?.provision?.();
        return true;
      });
  });
  afterEach(() => jest.restoreAllMocks());

  it('addNewClient should create a user when contacts are missing', async () => {
    const psychologist = {
      clients: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const createdUser = { _id: userId };
    jest.spyOn(service, 'getById').mockResolvedValue(psychologist as any);
    mockUsersService.getByTelegramUserName.mockResolvedValue(null);
    mockUsersService.create.mockResolvedValue(createdUser);

    const result = await service.addNewClient(owner, {
      name: 'No Contacts Client',
      descr: 'descr',
    });

    expect(result).toBe(true);
    expect(mockUsersService.getByTelegramUserName).not.toHaveBeenCalled();
    expect(mockUsersService.create).toHaveBeenCalledWith(
      {
        name: 'No Contacts Client',
        contacts: undefined,
      },
      expect.objectContaining({
        id: expect.any(String),
        key: expect.any(String),
      }),
    );
    expect(open).toHaveBeenCalledWith('descr', false, expect.any(Object));
  });

  it('addNewClient should use existing user by telegram username when telegram contact is provided', async () => {
    const psychologist = {
      clients: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const existedUser = { _id: userId, descr: 'existing descr' };
    const contacts = [
      { network: SocialNetworks.Telegram, username: 'telegram_user' },
    ];
    jest.spyOn(service, 'getById').mockResolvedValue(psychologist as any);
    mockUsersService.getByTelegramUserName.mockResolvedValue(existedUser);

    const result = await service.addNewClient(owner, {
      name: 'Telegram Client',
      contacts: contacts as any,
    });

    expect(result).toBe(true);
    expect(mockUsersService.getByTelegramUserName).toHaveBeenCalledWith(
      'telegram_user',
    );
    expect(mockUsersService.create).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith(
      'existing descr',
      false,
      expect.any(Object),
    );
  });

  it('addNewClient never copies a Telegram id into the new user', async () => {
    const psychologist = {
      clients: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(service, 'getById').mockResolvedValue(psychologist as any);
    mockUsersService.getByTelegramUserName.mockResolvedValue(null);
    mockUsersService.create.mockResolvedValue({ _id: userId });

    await service.addNewClient(owner, {
      name: 'Client',
      contacts: [
        {
          network: SocialNetworks.Telegram,
          id: '123456789',
          username: 'someone',
          hidden: false,
        },
      ],
    });

    expect(mockUsersService.create).toHaveBeenCalledWith(
      {
        name: 'Client',
        contacts: [
          {
            network: SocialNetworks.Telegram,
            username: 'someone',
            hidden: false,
          },
        ],
      },
      expect.objectContaining({
        id: expect.any(String),
        key: expect.any(String),
      }),
    );
  });

  it('addNewClient should create a user when contacts is an empty array', async () => {
    const psychologist = {
      clients: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const createdUser = { _id: userId };
    jest.spyOn(service, 'getById').mockResolvedValue(psychologist as any);
    mockUsersService.getByTelegramUserName.mockResolvedValue(null);
    mockUsersService.create.mockResolvedValue(createdUser);

    const result = await service.addNewClient(owner, {
      name: 'Empty Contacts Client',
      contacts: [],
    });

    expect(result).toBe(true);
    expect(mockUsersService.getByTelegramUserName).not.toHaveBeenCalled();
    expect(mockUsersService.create).toHaveBeenCalledWith(
      {
        name: 'Empty Contacts Client',
        contacts: undefined,
      },
      expect.objectContaining({
        id: expect.any(String),
        key: expect.any(String),
      }),
    );
    expect(open).toHaveBeenCalledWith('', false, expect.any(Object));
  });

  it('rejects an invalid client ID before mutation', async () => {
    await expect(service.deleteClient(owner, 'invalid')).rejects.toThrow(
      'Invalid user id',
    );
  });
  it('uses idempotent manual admission for add-client by ID', async () => {
    mockUsersService.getById.mockResolvedValue({ _id: userId });
    await expect(service.addClientFromUser(owner, userId)).resolves.toBe(true);
    expect(open).toHaveBeenCalledWith('', true);
  });
});
