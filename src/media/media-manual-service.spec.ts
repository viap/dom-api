import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { mongo, Types } from 'mongoose';
import { withRequestCancellation } from '@/common/utils/with-request-cancellation';
import { Role } from '@/roles/enums/roles.enum';
import { MediaService } from './media.service';
import * as extraction from './media-manual-references';
import * as sanitizer from './media-html-sanitizer';
import * as placements from './media-placements';
const id = '507f1f77bcf86cd799439011';
const context = { userId: '507f1f77bcf86cd799439012', roles: [Role.Admin] };
function query(value: unknown) {
  const chain = {
    select: jest.fn(),
    sort: jest.fn(),
    limit: jest.fn(),
    setOptions: jest.fn(),
    lean: jest.fn(),
    exec: jest.fn().mockResolvedValue(value),
  };
  for (const key of ['select', 'sort', 'limit', 'setOptions', 'lean'])
    chain[key].mockReturnValue(chain);
  return chain;
}
describe('manual usage service orchestration', () => {
  const original = {
    web: process.env.MEDIA_USAGE_WEB_ORIGINS,
    api: process.env.MEDIA_USAGE_API_BASE_URLS,
  };
  let media: { findById: jest.Mock };
  let page: { find: jest.Mock };
  let event: { find: jest.Mock };
  let person: { find: jest.Mock };
  let partner: { find: jest.Mock };
  let domain: { find: jest.Mock };
  let service: MediaService;
  const doc = {
    _id: new Types.ObjectId('507f1f77bcf86cd799439020'),
    title: 'Page',
    status: 'draft',
    blocks: [{ type: 'html', content: `<img src="/media/${id}/content">` }],
    seo: { canonical: `/media/${id}/content` },
  };
  beforeEach(() => {
    process.env.MEDIA_USAGE_WEB_ORIGINS = 'https://web.example.test';
    process.env.MEDIA_USAGE_API_BASE_URLS = 'none';
    media = {
      findById: jest.fn().mockReturnValue(
        query({
          _id: new Types.ObjectId(id),
          url: `/media/${id}/content`,
          storageKey: 'safe.png',
        }),
      ),
    };
    page = { find: jest.fn().mockReturnValue(query([])) };
    event = { find: jest.fn().mockReturnValue(query([])) };
    person = { find: jest.fn().mockReturnValue(query([])) };
    partner = { find: jest.fn().mockReturnValue(query([])) };
    domain = { find: jest.fn().mockReturnValue(query([])) };
    service = new MediaService(
      media as never,
      page as never,
      event as never,
      person as never,
      partner as never,
      domain as never,
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of [
      ['MEDIA_USAGE_WEB_ORIGINS', original.web],
      ['MEDIA_USAGE_API_BASE_URLS', original.api],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it.each([
    undefined,
    { userId: context.userId, roles: [] },
    { roles: [Role.Admin] },
  ])('rejects missing trusted context before reading', async (ctx) => {
    await expect(
      service.findAdminUsages(id, undefined, 'manual-v1', ctx as never),
    ).rejects.toMatchObject({ status: 403 });
    expect(media.findById).not.toHaveBeenCalled();
  });
  it('rejects an already cancelled request before reading', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      service.findAdminUsages(
        id,
        undefined,
        'manual-v1',
        context,
        abort.signal,
      ),
    ).rejects.toBe(abort.signal.reason);
    expect(media.findById).not.toHaveBeenCalled();
  });
  it('passes the same live cancellation signal and shrinking deadline to database reads', async () => {
    const abort = new AbortController();
    const pending = service.findAdminUsages(
      id,
      undefined,
      'manual-v1',
      context,
      abort.signal,
    );
    const chain = media.findById.mock.results[0].value;
    const options = chain.setOptions.mock.calls[0][0];
    expect(options.maxTimeMS).toBeLessThanOrEqual(25000);
    abort.abort();
    expect(options.signal.aborted).toBe(true);
    await expect(pending).rejects.toBe(abort.signal.reason);
  });
  it('silently handles a disconnect even if the driver rejects with its own error', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const request = new EventEmitter();
    const response = new EventEmitter();
    const read = query(null);
    read.exec.mockImplementation(() => {
      response.emit('close');
      return Promise.reject(new Error('driver interrupted'));
    });
    media.findById.mockReturnValue(read);
    await expect(
      withRequestCancellation(request as never, response as never, (signal) =>
        service.findAdminUsages(id, undefined, 'manual-v1', context, signal),
      ),
    ).resolves.toBeUndefined();
    expect(request.listenerCount('aborted')).toBe(0);
    expect(response.listenerCount('close')).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });
  it('keeps a server deadline as a 503 without logging a driver cancellation', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.useFakeTimers();
    try {
      const read = query(null);
      read.exec.mockImplementation(() => {
        jest.advanceTimersByTime(25_000);
        return Promise.reject(new Error('driver interrupted'));
      });
      media.findById.mockReturnValue(read);
      await expect(
        service.findAdminUsages(id, undefined, 'manual-v1', context),
      ).rejects.toMatchObject({ status: 503 });
      expect(log).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
  it('logs a database failure category and code without the command, user or content', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const read = query(null);
    const failure = new mongo.MongoServerError({
      code: 91,
      errmsg: 'private https://web.example.test/?token=secret',
    });
    read.exec.mockRejectedValue(failure);
    media.findById.mockReturnValue(read);
    await expect(
      service.findAdminUsages(id, undefined, 'manual-v1', context),
    ).rejects.toMatchObject({ status: 503 });
    expect(log.mock.calls).toEqual([
      [
        {
          event: 'media_usage_check_failed',
          stage: 'media',
          errorType: 'MongoServerError',
          code: 91,
        },
      ],
    ]);
  });
  it('returns typed 404 and validates before querying', async () => {
    await expect(
      service.findAdminUsages('bad', undefined, 'manual-v1', context),
    ).rejects.toMatchObject({ response: { code: 'MEDIA_NOT_FOUND' } });
    expect(media.findById).not.toHaveBeenCalled();
  });
  it('returns only active domain scope for editor and all for combined roles', async () => {
    await expect(
      service.findAdminUsages(id, undefined, 'manual-v1', {
        ...context,
        roles: [Role.Editor],
      }),
    ).resolves.toMatchObject({ domainScope: 'activeOnly', domains: [] });
    expect(domain.find).toHaveBeenCalledWith({ isActive: true });
    await expect(
      service.findAdminUsages(id, undefined, 'manual-v1', {
        ...context,
        roles: [Role.Editor, Role.Admin],
      }),
    ).resolves.toMatchObject({ domainScope: 'all' });
    expect(domain.find).toHaveBeenLastCalledWith({});
  });
  it('does no manual work for external files even with invalid configuration', async () => {
    delete process.env.MEDIA_USAGE_WEB_ORIGINS;
    media.findById.mockReturnValue(
      query({
        _id: new Types.ObjectId(id),
        url: 'https://external.example.test/file',
      }),
    );
    const spy = jest.spyOn(extraction, 'extractSeoReferences');
    await expect(
      service.findAdminUsages(id, undefined, 'manual-v1', context),
    ).resolves.toMatchObject({
      domainScope: 'notApplicable',
      domains: [],
      owners: [],
    });
    expect(domain.find).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    expect(page.find).toHaveBeenCalledTimes(1);
  });
  it.each(['html', 'seo', 'structured', 'domain', 'read'])(
    'fails closed without content disclosure for %s after matching sources',
    async (source) => {
      page.find
        .mockReturnValueOnce(query([doc]))
        .mockReturnValueOnce(query([doc]))
        .mockReturnValueOnce(query([doc]))
        .mockReturnValueOnce(query([doc]));
      domain.find.mockReturnValue(
        query([
          {
            _id: new Types.ObjectId(),
            title: 'Domain',
            slug: 'domain',
            isActive: true,
            seo: { ogImage: `https://web.example.test/media/${id}/content` },
          },
        ]),
      );
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const secret = 'private HTML SEO URL';
      if (source === 'html')
        jest
          .spyOn(sanitizer, 'sanitizeHtmlBlockContent')
          .mockImplementation(() => {
            throw new Error(secret);
          });
      if (source === 'seo')
        jest
          .spyOn(extraction, 'extractSeoReferences')
          .mockImplementationOnce(() => [
            {
              kind: 'seo',
              field: 'ogImage',
              classification: 'ogImage',
              variant: 'content',
            },
          ])
          .mockImplementation(() => {
            throw new Error(secret);
          });
      if (source === 'structured')
        jest.spyOn(placements, 'blockPlacements').mockImplementation(() => {
          throw new Error(secret);
        });
      if (source === 'domain')
        domain.find.mockImplementation(() => {
          throw new Error(secret);
        });
      if (source === 'read')
        event.find.mockImplementation(() => {
          throw new Error(secret);
        });
      try {
        await service.findAdminUsages(id, undefined, 'manual-v1', context);
        throw new Error('expected failure');
      } catch (error) {
        expect(error.getStatus()).toBe(503);
        expect(JSON.stringify(error.getResponse())).not.toContain(secret);
      }
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith({
        event: 'media_usage_check_failed',
        stage: source === 'read' ? 'event' : source,
        errorType: 'Error',
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    },
  );
});
