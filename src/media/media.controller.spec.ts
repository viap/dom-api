import { EventEmitter } from 'events';
import 'reflect-metadata';
import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { IS_PUBLIC_KEY } from '@/auth/decorators/public.decorator';
import { ROLES_KEY } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { MediaController } from './media.controller';
import { MediaService } from './media.service';

describe('MediaController', () => {
  let controller: MediaController;
  const mediaService = {
    findAll: jest.fn(),
    findAdminUsages: jest.fn(),
    findManyByIds: jest.fn(),
    findAllAdmin: jest.fn(),
    findAllAdminFolders: jest.fn(),
    findOne: jest.fn(),
    getContent: jest.fn(),
    getThumbnail: jest.fn(),
    create: jest.fn(),
    upload: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new MediaController(mediaService as unknown as MediaService);
  });

  it('preserves the legacy call without extra options', () => {
    controller.findAdminUsages('507f1f77bcf86cd799439011', {});
    expect(mediaService.findAdminUsages).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011',
      undefined,
    );
  });
  it('passes trusted context and disconnect cancellation and removes listeners', async () => {
    const request = new EventEmitter();
    const response = new EventEmitter();
    const context = { userId: '507f1f77bcf86cd799439012', roles: [Role.Admin] };
    let signal: AbortSignal;
    let finish: (value: unknown) => void;
    mediaService.findAdminUsages.mockImplementation(
      (_id, _cursor, _coverage, _context, captured) => {
        signal = captured;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const pending = controller.findAdminUsages(
      '507f1f77bcf86cd799439011',
      { coverage: 'manual-v1' },
      context,
      request as never,
      response as never,
    );
    expect(mediaService.findAdminUsages).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011',
      undefined,
      'manual-v1',
      context,
      signal,
    );
    response.emit('close');
    expect(signal.aborted).toBe(true);
    finish(undefined);
    await pending;
    expect(request.listenerCount('aborted')).toBe(0);
    expect(response.listenerCount('close')).toBe(0);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('should mark public reads as public', () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, MediaController.prototype.findAll),
    ).toBe(true);
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, MediaController.prototype.getContent),
    ).toBe(true);
    expect(
      Reflect.getMetadata(
        IS_PUBLIC_KEY,
        MediaController.prototype.getThumbnail,
      ),
    ).toBe(true);
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, MediaController.prototype.findOne),
    ).toBe(true);
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, MediaController.prototype.findMany),
    ).toBe(true);
  });

  it('should restrict admin routes to admin and editor', () => {
    expect(
      Reflect.getMetadata(
        IS_PUBLIC_KEY,
        MediaController.prototype.findAdminUsages,
      ),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.findAdminUsages),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.findAllAdmin),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        MediaController.prototype.findAllAdminFolders,
      ),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.create),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.upload),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.update),
    ).toEqual([Role.Admin, Role.Editor]);
    expect(
      Reflect.getMetadata(ROLES_KEY, MediaController.prototype.remove),
    ).toEqual([Role.Admin, Role.Editor]);
  });

  it('should reject upload without a file', () => {
    expect(() => controller.upload(undefined, {})).toThrow(BadRequestException);
  });

  it('should list media folders for admin flows', async () => {
    mediaService.findAllAdminFolders.mockResolvedValue(['events', 'team']);

    await expect(controller.findAllAdminFolders()).resolves.toEqual([
      'events',
      'team',
    ]);
    expect(mediaService.findAllAdminFolders).toHaveBeenCalled();
  });

  it('should stream media content through the response object', async () => {
    mediaService.getContent.mockResolvedValue({
      path: '/tmp/media.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb()),
    };

    await controller.getContent('507f1f77bcf86cd799439011', response as never);

    expect(mediaService.getContent).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011',
    );
    expect(response.type).toHaveBeenCalledWith('image/png');
    expect(response.sendFile).toHaveBeenCalledWith(
      '/tmp/media.png',
      expect.any(Function),
    );
  });

  it('should stream media thumbnail through the response object', async () => {
    mediaService.getThumbnail.mockResolvedValue({
      path: '/tmp/media-thumb.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb()),
    };

    await controller.getThumbnail(
      '507f1f77bcf86cd799439011',
      response as never,
    );

    expect(mediaService.getThumbnail).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439011',
    );
    expect(response.type).toHaveBeenCalledWith('image/png');
    expect(response.sendFile).toHaveBeenCalledWith(
      '/tmp/media-thumb.png',
      expect.any(Function),
    );
  });

  it('should map ENOENT while streaming content to 404', async () => {
    mediaService.getContent.mockResolvedValue({
      path: '/tmp/missing.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb({ code: 'ENOENT' })),
    };

    await expect(
      controller.getContent('507f1f77bcf86cd799439011', response as never),
    ).rejects.toThrow(NotFoundException);
  });

  it('should map unknown streaming content error to 500', async () => {
    mediaService.getContent.mockResolvedValue({
      path: '/tmp/missing.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb({ code: 'EIO' })),
    };

    await expect(
      controller.getContent('507f1f77bcf86cd799439011', response as never),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('should map ENOENT while streaming thumbnail to 404', async () => {
    mediaService.getThumbnail.mockResolvedValue({
      path: '/tmp/missing-thumb.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb({ code: 'ENOENT' })),
    };

    await expect(
      controller.getThumbnail('507f1f77bcf86cd799439011', response as never),
    ).rejects.toThrow(NotFoundException);
  });

  it('should map unknown streaming thumbnail error to 500', async () => {
    mediaService.getThumbnail.mockResolvedValue({
      path: '/tmp/missing-thumb.png',
      mimeType: 'image/png',
    });
    const response = {
      type: jest.fn(),
      sendFile: jest.fn((_path, cb) => cb({ code: 'EIO' })),
    };

    await expect(
      controller.getThumbnail('507f1f77bcf86cd799439011', response as never),
    ).rejects.toThrow(InternalServerErrorException);
  });
});
