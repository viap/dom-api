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
});
