import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as manualExtractors from '@/media/media-manual-references';
import { createPageSchema } from '@/pages/schemas/joi.create-page.schema';
import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection, Types } from 'mongoose';
import request from 'supertest';
import { AuthGuard } from '@/auth/auth.guard';
import { AuthModule } from '@/auth/auth.module';
import { SanitizationMiddleware } from '@/common/middleware/sanitization.middleware';
import { MediaModule } from '@/media/media.module';
import { MediaKind } from '@/media/enums/media-kind.enum';
import { Role } from '@/roles/enums/roles.enum';
import { Media } from '@/media/schemas/media.schema';
import { MediaUsages } from '@/media/types/media-usage.interface';
import {
  pageBlocksSchema,
  pageRootBlocksSchema,
} from '@/pages/schemas/joi.page-block.schema';
import { RolesGuard } from '@/roles/roles.guard';
import { User } from '@/users/schemas/user.schema';
import { Page } from '@/pages/schemas/page.schema';
import { DomainEvent } from '@/events/schemas/domain-event.schema';
import { UsersModule } from '@/users/users.module';
import {
  databaseUrl,
  mongoDescribe,
} from './therapy-client-request-archive.fixture';

mongoDescribe('GET /media/admin/:id/usages', () => {
  let app: INestApplication;
  let db: Connection;
  const previousCwd = process.cwd();
  let sandbox: string;
  const envKeys = [
    'JWT_SECRET',
    'WEB_CLIENT_NAME',
    'MEDIA_USAGE_WEB_ORIGINS',
    'MEDIA_USAGE_API_BASE_URLS',
    'MEDIA_READ_FALLBACK_DIR',
  ];
  const previousEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  const tokens = new Map<string, string>();
  const oid = () => new Types.ObjectId();
  const domainId = oid();
  const createMedia = async () => {
    const media = await db
      .model<Media>(Media.name)
      .create({ kind: MediaKind.Image, url: 'https://example.org/test' });
    return String(media._id);
  };
  const get = (id: string, role = 'editor') =>
    request(app.getHttpServer())
      .get('/media/admin/' + id + '/usages')
      .set('Authorization', role ? 'Bearer ' + tokens.get(role) : '');
  const read = async (id: string, cursor?: string): Promise<MediaUsages> =>
    (
      await get(id)
        .query(cursor ? { cursor } : {})
        .expect(200)
    ).body;
  const remove = (mediaId: string) =>
    request(app.getHttpServer())
      .delete('/media/' + mediaId)
      .set('Authorization', 'Bearer ' + tokens.get('editor'))
      .expect(204);
  const gallery = (mediaId: string) => ({
    type: 'gallery',
    id: 'gallery',
    items: [{ mediaId }],
  });
  const button = (block: unknown) => ({ type: 'block', label: 'Open', block });
  const page = (blocks: unknown[]) => ({
    title: 'Page',
    slug: String(oid()),
    status: 'draft',
    blocks,
  });

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'dom-media-usages-'));
    process.chdir(sandbox);
    process.env.WEB_CLIENT_NAME = 'media-web';
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    process.env.MEDIA_USAGE_WEB_ORIGINS = 'https://web.example.test';
    process.env.MEDIA_USAGE_API_BASE_URLS = 'https://api.example.test/api';
    delete process.env.MEDIA_READ_FALLBACK_DIR;
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MongooseModule.forRoot(databaseUrl(), { autoIndex: false }),
        AuthModule,
        UsersModule,
        MediaModule,
      ],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use(new SanitizationMiddleware().use);
    await app.init();
    db = app.get(getConnectionToken());
    // Only install the media indexes under test. Unrelated partial indexes
    // for homepages and legacy event statuses cannot initialize on MongoDB 8.
    for (const name of [Page.name, DomainEvent.name, 'Person', 'Partner']) {
      const model = db.model(name);
      for (const [key, options] of model.schema.indexes()) {
        const field = Object.keys(key)[0];
        if (/(^|\.)(mediaId|photoId|logoId)$/.test(field)) {
          expect(options.sparse).toBe(true);
          await model.collection.createIndex({ [field]: 1 }, { sparse: true });
        }
      }
    }
    for (const role of [Role.Admin, Role.Editor, Role.User]) {
      const user = await db
        .model<User>(User.name)
        .create({ name: role, roles: [role] });
      tokens.set(role, app.get(JwtService).sign({ userId: String(user._id) }));
    }
  }, 30000);
  afterAll(async () => {
    await db?.dropDatabase();
    await app?.close();
    process.chdir(previousCwd);
    if (sandbox) await rm(sandbox, { recursive: true, force: true });
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });

  it('indexes all six CTA media paths on the collections that can contain them', async () => {
    for (const name of ['pages', 'events']) {
      const indexes = await db.collection(name).indexes();
      const roots = name === 'pages' ? ['blocks', 'blocks.blocks'] : ['blocks'];
      for (const root of roots) {
        for (const leaf of ['media', 'items']) {
          const field = [root, 'buttons.block', leaf, 'mediaId'].join('.');
          expect(indexes).toContainEqual(
            expect.objectContaining({
              key: { [field]: 1 },
              sparse: true,
            }),
          );
        }
      }
    }
  });

  it('protects unpublished media, distinguishes absence and rejects malformed or unrelated cursors', async () => {
    const id = await createMedia();
    await get(id, '').expect(401);
    await get(id, 'user').expect(403);
    await get(id, 'admin').expect(200, {
      mediaId: id,
      owners: [],
      nextCursor: null,
    });
    for (const missing of ['bad', String(oid())]) {
      expect((await get(missing).expect(404)).body.code).toBe(
        'MEDIA_NOT_FOUND',
      );
    }
    for (const cursor of [
      'bad',
      id + ':bad:' + id,
      id + ':person:bad',
      String(oid()) + ':page:' + id,
    ]) {
      await get(id).query({ cursor }).expect(400);
    }
  });

  it.each(
    ['page', 'event', 'group'].flatMap((where) =>
      ['richText', 'gallery'].map((leaf) => [where, leaf]),
    ),
  )('finds isolated %s CTA -> %s', async (where, leaf) => {
    const mediaId = await createMedia();
    const embedded =
      leaf === 'gallery'
        ? gallery(mediaId)
        : { type: leaf, id: leaf, media: { mediaId } };
    const cta = { id: 'cta', type: 'cta', buttons: [button(embedded)] };
    const blocks = [
      where === 'group'
        ? { id: 'group', type: 'group', isVisible: false, blocks: [cta] }
        : cta,
    ];
    const event = where === 'event';
    const schema = event ? pageBlocksSchema : pageRootBlocksSchema;
    const valid = await schema.validateAsync(blocks);
    const model = db.model<Page | DomainEvent>(
      event ? DomainEvent.name : Page.name,
    );
    const row = new model({
      ...page(valid),
      ...(event
        ? {
            domainId,
            type: 'seminar',
            startAt: '2027-01-01',
            endAt: '2027-01-02',
          }
        : {}),
    });
    await row.save();
    const { owners } = await read(mediaId);
    expect(owners).toHaveLength(1);
    expect(owners[0].id).toBe(String(row._id));
    expect(owners[0].placements).toHaveLength(1);
    const placement = owners[0].placements[0];
    expect(placement.hidden).toBe(where === 'group');
    expect(placement).toHaveProperty('manualCleanup', true);
    expect(placement.segments.map((s) => s.type)).toEqual([
      ...(where === 'group' ? ['group'] : []),
      'cta',
      'button',
      leaf,
      'image',
    ]);

    // Keep the warning tied to actual behavior, including when this is the
    // only reference on the record. The fixture uses an external test URL.
    await remove(mediaId);
    const root = where === 'group' ? 'blocks.blocks' : 'blocks';
    const field = leaf === 'gallery' ? 'items' : 'media';
    const retained = await model.collection.findOne({
      _id: row._id,
      [`${root}.buttons.block.${field}.mediaId`]: mediaId,
    });
    expect(Boolean(retained)).toBe(Boolean(placement.manualCleanup));
  });

  it('skips malformed stored children without losing valid positions or visibility', async () => {
    const mediaId = await createMedia();
    await db.collection('pages').insertOne(
      page([
        null,
        { type: 'group' },
        { type: 'cta' },
        { type: 'gallery', items: {} },
        { type: 'entityCollection', entityType: 'custom' },
        { type: 'html', snippets: [null] },
        { type: 'hero', items: [null, { buttons: 'invalid' }] },
        { type: 'richText', buttons: [null, false] },
        {
          type: 'group',
          isVisible: false,
          blocks: [
            null,
            {
              type: 'gallery',
              items: [null, false, { mediaId }],
            },
          ],
        },
      ]),
    );
    const { owners } = await read(mediaId);
    expect(owners).toHaveLength(1);
    expect(owners[0].placements).toEqual([
      {
        hidden: true,
        segments: [
          { type: 'group', position: 9 },
          { type: 'gallery', position: 2 },
          { type: 'image', position: 3 },
        ],
      },
    ]);
  });

  it('flags only button placements that the existing delete leaves behind', async () => {
    const mediaId = await createMedia();
    const modalGallery = button(gallery(mediaId));
    const modalText = button({
      id: 'text',
      type: 'richText',
      media: { mediaId },
    });
    const custom = {
      id: 'collection',
      type: 'entityCollection',
      entityType: 'custom',
      layout: 'list',
      items: [],
    };
    const modalCustom = button({
      ...custom,
      customItems: [{ title: 'Card', mediaId }],
    });
    const blocks = await pageRootBlocksSchema.validateAsync([
      {
        id: 'intro',
        type: 'richText',
        media: { mediaId },
        buttons: [modalGallery, modalText, modalCustom],
      },
      {
        id: 'hero',
        type: 'hero',
        items: [{ title: 'Hero', buttons: [modalText] }],
      },
      { id: 'cta', type: 'cta', buttons: [modalCustom] },
      { ...custom, customItems: [{ title: 'Gallery', button: modalGallery }] },
      {
        id: 'html',
        type: 'html',
        content: '<p>Caption</p>',
        snippets: [{ id: 'open', type: 'button', button: modalGallery }],
      },
    ]);
    const pages = db.collection('pages');
    const { insertedId } = await pages.insertOne(page(blocks));
    const { owners } = await read(mediaId.toUpperCase());
    expect(owners).toHaveLength(1);
    const flags = owners[0].placements.map((p) => !!p.manualCleanup);
    expect(flags).toEqual([
      false,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);

    // Check the stored fields independently of the preview traversal.
    const paths = [
      '0.media.mediaId',
      '0.buttons.0.block.items.0.mediaId',
      '0.buttons.1.block.media.mediaId',
      '0.buttons.2.block.customItems.0.mediaId',
      '1.items.0.buttons.0.block.media.mediaId',
      '2.buttons.0.block.customItems.0.mediaId',
      '3.customItems.0.button.block.items.0.mediaId',
      '4.snippets.0.button.block.items.0.mediaId',
    ];
    for (const path of paths) expect(blocks).toHaveProperty(path, mediaId);
    await remove(mediaId);
    const saved = await pages.findOne({ _id: insertedId });
    expect(saved).not.toBeNull();
    paths.forEach((path, i) => {
      if (flags[i]) expect(saved.blocks).toHaveProperty(path, mediaId);
      else expect(saved.blocks).not.toHaveProperty(path, mediaId);
    });
  });

  it('groups repeated placements, applies event lifecycle and returns only safe fields without writes', async () => {
    const mediaId = await createMedia();
    const ref = new Types.ObjectId(mediaId);
    const image = { mediaId };
    const rows = {
      pages: { ...page([gallery(mediaId)]), seo: { description: 'private' } },
      events: {
        ...page([{ ...gallery(mediaId), items: [image, image] }]),
        mediaId: ref,
        domainId,
        schedule: { mode: 'recurring' },
        status: 'ongoing',
      },
      people: {
        photoId: ref,
        fullName: 'Name',
        contacts: ['private'],
        isPublished: false,
      },
      partners: {
        logoId: ref,
        title: 'Partner',
        slug: 'partner',
        contacts: ['private'],
        isPublished: true,
      },
    };
    const keys = Object.keys(rows);
    for (const [name, data] of Object.entries(rows))
      await db.collection(name).insertOne(data);
    const snapshot = () =>
      Promise.all(keys.map((name) => db.collection(name).find().toArray()));
    const before = await snapshot();
    const { owners, nextCursor } = await read(mediaId);
    expect(await snapshot()).toEqual(before);
    expect(nextCursor).toBeNull();
    expect(owners.map((o) => [o.kind, o.status])).toEqual([
      ['page', 'draft'],
      ['event', 'active'],
      ['person', 'unpublished'],
      ['partner', 'published'],
    ]);
    expect(owners[1].domainId).toBe(String(domainId));
    expect(owners[1].placements.map((p) => p.segments.at(-1))).toEqual([
      { type: 'cover' },
      { type: 'image', position: 1 },
      { type: 'image', position: 2 },
    ]);
    for (const owner of owners) {
      expect(Object.keys(owner).sort()).toEqual(
        [
          'id',
          'kind',
          'label',
          'status',
          'placements',
          ...(owner.kind === 'person' ? [] : ['slug']),
          ...(owner.kind === 'event' ? ['domainId'] : []),
        ].sort(),
      );
    }
  });

  it('finds authored button paths, visibility and custom media without exposing HTML or following dynamic lists', async () => {
    const mediaId = await createMedia();
    const open = button(gallery(mediaId));
    const hidden = { ...open, isVisible: false };
    await db.collection('pages').insertOne(
      page([
        {
          type: 'hero',
          backgroundMedia: { mediaId },
          items: [
            { title: 'Legacy', isVisible: false, button: open },
            { title: 'Modern', buttons: [hidden, open] },
            { title: 'Shadowed', buttons: [], button: open },
          ],
        },
        { type: 'html', content: 'private', snippets: [{ button: open }] },
        {
          type: 'entityCollection',
          entityType: 'custom',
          customItems: [{ title: 'Item', mediaId, button: open }],
        },
        { type: 'richText', media: { mediaId }, buttons: [open] },
      ]),
    );
    await db.collection('pages').insertOne(
      page([
        { type: 'html', content: mediaId },
        {
          type: 'entityCollection',
          entityType: 'people',
          source: 'dynamic',
          items: [],
        },
      ]),
    );
    const { owners } = await read(mediaId);
    expect(owners).toHaveLength(1);
    expect(JSON.stringify(owners)).not.toContain('private');
    expect(
      owners[0].placements.map((p) => [
        p.hidden,
        p.segments.map((s) => s.type).join('/'),
      ]),
    ).toEqual([
      [false, 'hero/background'],
      [true, 'hero/heroItem/button/gallery/image'],
      [true, 'hero/heroItem/button/gallery/image'],
      [false, 'hero/heroItem/button/gallery/image'],
      [false, 'html/snippet/button/gallery/image'],
      [false, 'entityCollection/customItem'],
      [false, 'entityCollection/customItem/button/gallery/image'],
      [false, 'richText/image'],
      [false, 'richText/button/gallery/image'],
    ]);
  });

  it('looks past shadowed candidates and continues across a type boundary in stable id order', async () => {
    const id = await createMedia();
    const pages = Array.from({ length: 20 }, () => ({
      _id: oid(),
      ...page([gallery(id)]),
    }));
    await db.collection('pages').insertMany([...pages].reverse());
    const shadowed = () =>
      page([
        { type: 'hero', items: [{ button: button(gallery(id)), buttons: [] }] },
      ]);
    await db.collection('pages').insertMany([shadowed(), shadowed()]);
    expect((await read(id)).nextCursor).toBeNull();
    const people = Array.from({ length: 21 }, () => ({
      _id: oid(),
      fullName: 'Name',
      photoId: new Types.ObjectId(id),
    }));
    await db.collection('people').insertMany([...people].reverse());
    const first = await read(id);
    expect(first.nextCursor).toBeTruthy();
    const second = await read(id, first.nextCursor);
    expect(second.nextCursor).toBeTruthy();
    const third = await read(id, second.nextCursor);
    expect(third.nextCursor).toBeNull();
    expect([first, second, third].map((p) => p.owners.length)).toEqual([
      20, 20, 1,
    ]);
    expect(
      [first, second, third].flatMap((p) => p.owners.map((o) => o.id)),
    ).toEqual([...pages, ...people].map((row) => String(row._id)));
  });

  it('fails the request if even the last collection fails', async () => {
    const id = await createMedia();
    const spy = jest
      .spyOn(db.model('Partner'), 'find')
      .mockImplementationOnce(() => {
        throw new Error('offline');
      });
    try {
      await get(id).expect(500);
    } finally {
      spy.mockRestore();
    }
  });

  const uploaded = async () => {
    const _id = oid();
    await db.model(Media.name).create({
      _id,
      kind: MediaKind.Image,
      url: `/media/${_id}/content`,
      storageKey: `synthetic/${_id}.png`,
      isPublished: false,
    });
    return String(_id);
  };
  const html = (id: string) => ({
    type: 'html',
    id: 'html',
    content: `<img src="/media/${id}/content"><img src="/unrelated"><img src="/media/${id}/content">`,
  });
  const manual = async (id: string, cursor?: string, role = 'editor') =>
    (
      await get(id, role)
        .query({ coverage: 'manual-v1', ...(cursor ? { cursor } : {}) })
        .expect(200)
    ).body;

  it('keeps legacy empty owners, validates coverage and protects uploaded unpublished records', async () => {
    const id = await uploaded();
    await db.collection('pages').insertOne(page([html(id)]));
    expect((await read(id)).owners).toEqual([]);
    expect((await manual(id)).owners).toHaveLength(1);
    await get(id, '').query({ coverage: 'manual-v1' }).expect(401);
    await get(id, 'user').query({ coverage: 'manual-v1' }).expect(403);
    expect(
      (await get(id).query({ coverage: 'unknown' }).expect(400)).body.errors,
    ).toHaveProperty('coverage');
    for (const missing of ['bad', String(oid())]) {
      expect(
        (await get(missing).query({ coverage: 'manual-v1' }).expect(404)).body
          .code,
      ).toBe('MEDIA_NOT_FOUND');
    }
    await get(id).query({ coverage: 'manual-v1', cursor: 'bad' }).expect(400);
  });

  it.each([0, 1, 20, 21, 43])(
    'matches the independent fixture oracle for %i owners despite false candidates and type collisions',
    async (count) => {
      const id = await uploaded();
      const expected: string[] = [];
      const sameId = oid();
      for (let i = 0; i < count; i++) {
        const kind = i < 20 ? 'page' : 'event';
        const _id = i === 0 || i === 20 ? sameId : oid();
        const data = {
          _id,
          domainId,
          ...page([gallery(id), html(id)]),
          seo: { canonical: `https://web.example.test/media/${id}/content` },
        };
        await db
          .collection(kind === 'page' ? 'pages' : 'events')
          .insertOne(data);
        expected.push(`${kind}:${_id}`);
        // A candidate in both broad scans is not necessarily a saved reference.
        await db.collection(kind === 'page' ? 'pages' : 'events').insertOne({
          domainId,
          ...page([{ type: 'html', content: `<p>${id}</p>` }]),
          seo: { description: id },
        });
      }
      expected.sort((a, b) => {
        const [ak, ai] = a.split(':');
        const [bk, bi] = b.split(':');
        return ak === bk ? ai.localeCompare(bi) : ak === 'page' ? -1 : 1;
      });
      const actual: string[] = [];
      let cursor: string | undefined;
      let portions = 0;
      do {
        const response = await manual(id, cursor);
        expect(response.coverage).toBe('manual-v1');
        expect(response.domainScope).toBe('activeOnly');
        if (portions++ === 0) expect(response.domains).toEqual([]);
        else expect(response).not.toHaveProperty('domains');
        expect(response.owners.length).toBeLessThanOrEqual(20);
        for (const owner of response.owners) {
          actual.push(`${owner.kind}:${owner.id}`);
          expect(owner.placements).toHaveLength(1);
          expect(owner.manualReferences).toEqual([
            {
              kind: 'htmlImage',
              segments: [{ type: 'html', position: 2 }],
              hidden: false,
              variant: 'content',
              imagePositions: [1, 3],
            },
            {
              kind: 'seo',
              field: 'canonical',
              classification: 'canonical',
              variant: 'content',
            },
          ]);
        }
        cursor = response.nextCursor;
        expect(portions).toBeLessThan(5);
      } while (cursor);
      expect(actual).toEqual(expected);
    },
  );

  it('projects actual working editor scope for uploaded and external media', async () => {
    const userId = app.get(JwtService).verify(tokens.get('admin')).userId;
    const original = app
      .get(JwtService)
      .sign({
        userId,
        authMethod: 'password',
        clientName: 'media-web',
        webCredentialVersion: 0,
      });
    const { body } = await request(app.getHttpServer())
      .post('/auth/admin-role')
      .auth(original, { type: 'bearer' })
      .send({ role: 'editor' })
      .expect(200);
    tokens.set('working', body.auth_token);
    const file = await uploaded();
    expect((await manual(file, undefined, 'working')).domainScope).toBe(
      'activeOnly',
    );
    expect((await manual(file, undefined, 'admin')).domainScope).toBe('all');
    expect(
      (await manual(await createMedia(), undefined, 'working')).domainScope,
    ).toBe('notApplicable');
  });

  it('filters domains in MongoDB by current roles, independently of the 20 owner limit', async () => {
    const id = await uploaded();
    const both = await db
      .model<User>(User.name)
      .create({ name: 'both', roles: [Role.Admin, Role.Editor] });
    tokens.set('both', app.get(JwtService).sign({ userId: String(both._id) }));
    const active = oid();
    const disabled = oid();
    await db.collection('domains').insertMany([
      {
        _id: active,
        title: 'Active',
        slug: 'active',
        isActive: true,
        order: 2,
        seo: { ogImage: `https://web.example.test/media/${id}/content` },
      },
      {
        _id: disabled,
        title: 'Disabled',
        slug: 'disabled',
        isActive: false,
        order: 1,
        seo: { ogImage: `https://web.example.test/media/${id}/content` },
      },
    ]);
    for (const role of ['admin', 'both', 'editor']) {
      const response = await manual(id, undefined, role);
      expect(response.owners).toEqual([]);
      expect(response.domainScope).toBe(
        role === 'editor' ? 'activeOnly' : 'all',
      );
      expect(response.domains.map((d) => d.id)).toEqual(
        role === 'editor'
          ? [String(active)]
          : [String(disabled), String(active)],
      );
      expect(JSON.stringify(response)).not.toContain('https://');
    }
    await db
      .collection('pages')
      .insertMany(Array.from({ length: 21 }, () => page([html(id)])));
    const first = await manual(id);
    expect(first.owners).toHaveLength(20);
    expect(first.domains).toHaveLength(1);
    expect(await manual(id, first.nextCursor)).not.toHaveProperty('domains');
    await db.collection('domains').deleteOne({ _id: active });
    expect((await manual(id)).domains).toEqual([]);
    expect((await manual(id, undefined, 'admin')).domains).toHaveLength(1);
    await db
      .model<User>(User.name)
      .updateOne({ _id: both._id }, { $set: { roles: [Role.Editor] } });
    expect((await manual(id, undefined, 'both')).domainScope).toBe(
      'activeOnly',
    );
  });

  it('saves SEO through Joi and Mongoose and keeps independent URLs on deletion', async () => {
    const id = await uploaded();
    const url = `https://web.example.test/media/${id}/content`;
    const validated = await createPageSchema.validateAsync({
      ...page([gallery(id), html(id)]),
      seo: {
        ogImage: `/media/${id}/content`,
        canonical: url,
        'twitter:image': url,
      },
    });
    const saved = await db.model<Page>(Page.name).create(validated);
    expect(
      (await manual(id)).owners[0].manualReferences
        .filter((r) => r.kind === 'seo')
        .map((r) => r.classification),
    ).toEqual(['notEmitted', 'canonical', 'meta']);
    await remove(id);
    const retained = await db.model<Page>(Page.name).findById(saved._id).lean();
    expect(retained.seo).toEqual(validated.seo);
    expect(retained.blocks).toContainEqual(expect.objectContaining(html(id)));
    expect(JSON.stringify(retained.blocks)).not.toContain('mediaId');
  });

  it('returns warning-only owners and does not expand domain inheritance after replacing its image', async () => {
    const oldId = await uploaded();
    const nextId = await uploaded();
    const oldUrl = `https://web.example.test/media/${oldId}/content`;
    const domain = await db.collection('domains').insertOne({
      title: 'Only source',
      slug: 'only-source',
      isActive: true,
      order: 0,
      seo: { ogImage: oldUrl },
    });
    await db.collection('pages').insertMany([
      { ...page([]), domainId: domain.insertedId },
      { ...page([]), domainId: domain.insertedId },
      { ...page([]), seo: { canonical: oldUrl } },
    ]);
    await db
      .collection('events')
      .insertOne({ ...page([]), domainId: domain.insertedId });
    const before = await manual(oldId);
    expect(before.owners).toHaveLength(1);
    expect(before.owners[0].placements).toEqual([]);
    expect(before.owners[0].manualReferences).toEqual([
      {
        kind: 'seo',
        field: 'canonical',
        classification: 'canonical',
        variant: 'content',
      },
    ]);
    expect(before.domains).toHaveLength(1);
    await db.collection('domains').updateOne(
      { _id: domain.insertedId },
      {
        $set: {
          'seo.ogImage': `https://web.example.test/media/${nextId}/content`,
        },
      },
    );
    expect((await manual(oldId)).domains).toEqual([]);
    expect((await manual(oldId)).owners).toHaveLength(1);
    expect((await manual(nextId)).domains).toHaveLength(1);
    expect((await manual(nextId)).owners).toEqual([]);
  });

  it('never performs additional domain reads for external files under either role', async () => {
    const id = await createMedia();
    await db.collection('pages').insertOne(page([gallery(id), html(id)]));
    const spy = jest
      .spyOn(db.model('Domain'), 'find')
      .mockImplementation(() => {
        throw new Error('must not read domains');
      });
    try {
      for (const role of ['admin', 'editor']) {
        const response = await manual(id, undefined, role);
        expect(response.domainScope).toBe('notApplicable');
        expect(response.domains).toEqual([]);
        expect(response.owners[0].manualReferences).toEqual([]);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('fails the whole extended request when domain reads fail', async () => {
    const id = await uploaded();
    await db.collection('pages').insertOne(page([html(id)]));
    const spy = jest
      .spyOn(db.model('Domain'), 'find')
      .mockImplementationOnce(() => {
        throw new Error('private source failure');
      });
    try {
      const response = await get(id)
        .query({ coverage: 'manual-v1' })
        .expect(503);
      expect(response.body).not.toHaveProperty('owners');
      expect(JSON.stringify(response.body)).not.toContain(
        'private source failure',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts explicit none and fails invalid or missing address configuration only for uploaded extended reads', async () => {
    const id = await uploaded();
    const external = await createMedia();
    const original = process.env.MEDIA_USAGE_API_BASE_URLS;
    try {
      process.env.MEDIA_USAGE_API_BASE_URLS = 'none';
      expect((await manual(id)).owners).toEqual([]);
      for (const value of [undefined, '', 'not-a-url']) {
        if (value === undefined) delete process.env.MEDIA_USAGE_API_BASE_URLS;
        else process.env.MEDIA_USAGE_API_BASE_URLS = value;
        await get(id).query({ coverage: 'manual-v1' }).expect(503);
        await get(id).expect(200);
        expect((await manual(external)).domainScope).toBe('notApplicable');
      }
    } finally {
      process.env.MEDIA_USAGE_API_BASE_URLS = original;
    }
  });

  it.each(['extractHtmlImageReferences', 'extractSeoReferences'] as const)(
    'does not return partial success after %s fails',
    async (method) => {
      const id = await uploaded();
      await db
        .collection('pages')
        .insertMany([page([gallery(id), html(id)]), page([html(id)])]);
      const original = manualExtractors[method];
      let calls = 0;
      const spy = jest
        .spyOn(manualExtractors, method)
        .mockImplementation((...args: any[]) => {
          if (++calls === 2) throw new Error('private extraction detail');
          return (original as (...input: any[]) => any)(...args);
        });
      try {
        const response = await get(id)
          .query({ coverage: 'manual-v1' })
          .expect(503);
        expect(calls).toBe(2);
        expect(response.body).not.toHaveProperty('owners');
        expect(JSON.stringify(response.body)).not.toContain(
          'private extraction detail',
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('does not return matched owners when a later structured source fails', async () => {
    const id = await uploaded();
    await db.collection('pages').insertOne(page([html(id)]));
    const spy = jest
      .spyOn(db.model('Partner'), 'find')
      .mockImplementationOnce(() => {
        throw new Error('private structured detail');
      });
    try {
      const response = await get(id)
        .query({ coverage: 'manual-v1' })
        .expect(503);
      expect(response.body).not.toHaveProperty('owners');
      expect(JSON.stringify(response.body)).not.toContain(
        'private structured detail',
      );
    } finally {
      spy.mockRestore();
    }
  });
  it('paginates manual-only owners past long false chains without depending on structured candidates', async () => {
    const id = await uploaded();
    await db.collection('pages').insertMany(
      Array.from({ length: 45 }, () => ({
        ...page([{ type: 'html', content: `<p>${id}</p>` }]),
        seo: { description: id },
      })),
    );
    const rows = Array.from({ length: 45 }, (_, index) => ({
      _id: oid(),
      ...page(index % 2 ? [] : [html(id)]),
      seo:
        index % 2
          ? { canonical: `https://web.example.test/media/${id}/content` }
          : {},
    }));
    await db.collection('pages').insertMany([...rows].reverse());
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const response = await manual(id, cursor);
      for (const owner of response.owners) {
        seen.push(owner.id);
        expect(owner.placements).toEqual([]);
        const index = rows.findIndex((row) => String(row._id) === owner.id);
        expect(owner.manualReferences).toEqual(
          index % 2
            ? [
                {
                  kind: 'seo',
                  field: 'canonical',
                  classification: 'canonical',
                  variant: 'content',
                },
              ]
            : [
                {
                  kind: 'htmlImage',
                  segments: [{ type: 'html', position: 1 }],
                  hidden: false,
                  variant: 'content',
                  imagePositions: [1, 3],
                },
              ],
        );
      }
      cursor = response.nextCursor;
      expect(seen.length).toBeLessThanOrEqual(45);
    } while (cursor);
    expect(seen).toEqual(rows.map((row) => String(row._id)));
  });
  it.each([
    ...[
      'direct',
      'button',
      'custom',
      'snippet',
      'heroButtons',
      'heroLegacy',
      'groupDirect',
      'groupButton',
      'groupCustom',
      'groupSnippet',
    ].map((route) => ['page', route]),
    ...[
      'direct',
      'button',
      'custom',
      'snippet',
      'heroButtons',
      'heroLegacy',
    ].map((route) => ['event', route]),
  ])(
    'queries the actual MongoDB %s HTML candidate path %s',
    async (kind, route) => {
      const id = await uploaded();
      const leaf = html(id);
      const embedded = button(leaf);
      const grouped = route.startsWith('group');
      const baseRoute = grouped
        ? route.slice(5).replace(/^./, (c) => c.toLowerCase())
        : route;
      const blocks = {
        direct: leaf,
        button: { type: 'cta', buttons: [embedded] },
        custom: {
          type: 'entityCollection',
          entityType: 'custom',
          customItems: [{ button: embedded }],
        },
        snippet: {
          type: 'html',
          content: '<p>Outer</p>',
          snippets: [{ button: embedded }],
        },
        heroButtons: { type: 'hero', items: [{ buttons: [embedded] }] },
        heroLegacy: { type: 'hero', items: [{ button: embedded }] },
      };
      const paths = {
        direct: ['html'],
        button: ['cta', 'button', 'html'],
        custom: ['entityCollection', 'customItem', 'button', 'html'],
        snippet: ['html', 'snippet', 'button', 'html'],
        heroButtons: ['hero', 'heroItem', 'button', 'html'],
        heroLegacy: ['hero', 'heroItem', 'button', 'html'],
      };
      const block = blocks[baseRoute];
      const row = {
        domainId,
        ...page([
          grouped
            ? { type: 'group', isVisible: false, blocks: [block] }
            : block,
        ]),
      };
      await db.collection(kind === 'page' ? 'pages' : 'events').insertOne(row);
      const response = await manual(id);
      expect(response.owners).toHaveLength(1);
      const owner = response.owners[0];
      expect(owner.kind).toBe(kind);
      expect(owner.placements).toEqual([]);
      expect(owner.manualReferences).toHaveLength(1);
      expect(owner.manualReferences[0]).toEqual(
        expect.objectContaining({
          kind: 'htmlImage',
          hidden: grouped,
          variant: 'content',
          imagePositions: [1, 3],
        }),
      );
      expect(
        owner.manualReferences[0].segments.map((segment) => segment.type),
      ).toEqual([...(grouped ? ['group'] : []), ...paths[baseRoute]]);
    },
  );
});
