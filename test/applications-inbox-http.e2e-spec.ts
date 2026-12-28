import { RegistrationConnection } from '@/events/registration-connection';
import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import {
  inboxFixture,
  InboxFixture,
  intake,
  web,
  bot,
} from './applications-inbox.fixture';

// Only these BSON-generated IDs and server dates are normalized; field presence,
// scalar types, payload and contact shape remain part of the full JSON snapshot.
function normalize(body: any) {
  const value = JSON.parse(JSON.stringify(body));
  const id = (object: any, key: string) => {
    if (object?.[key] !== undefined) {
      expect(typeof object[key]).toBe('string');
      expect(object[key]).toMatch(/^[a-f0-9]{24}$/);
      object[key] = '<ObjectId>';
    }
  };
  const date = (object: any, key: string) => {
    if (object?.[key] !== undefined) {
      expect(typeof object[key]).toBe('string');
      expect(new Date(object[key]).toISOString()).toBe(object[key]);
      object[key] = '<ISO date>';
    }
  };
  for (const key of ['_id', 'domainId']) id(value, key);
  id(value.source, 'entityId');
  for (const key of ['eventId', 'programId', 'personId'])
    id(value.payload, key);
  for (const contact of value.applicant.contacts) id(contact, '_id');
  id(value.applicant.preferredContact, 'identityId');
  date(value.applicant.preferredContact, 'verifiedAt');
  date(value, 'createdAt');
  date(value, 'updatedAt');
  return value;
}

describe('A1 applications inbox HTTP contract', () => {
  let f: InboxFixture;
  beforeAll(async () => {
    f = await inboxFixture();
  }, 30000);
  afterAll(async () => {
    await f?.close();
  });
  for (const version of [1, 2, 3]) {
    const forms = [
      'general',
      'partnership',
      'corporate_training',
      'program_enrollment',
      'event_registration',
      'specialist_request',
      ...(version > 1 ? ['supervision'] : []),
    ];
    for (const form of forms)
      for (const path of ['/applications', '/applications/public']) {
        it(`API-05 baseline ${path} V${version} ${form}`, async () => {
          const application = intake(f, form, version);
          const body = path.endsWith('public')
            ? { apiClient: web, application }
            : application;
          const response = await f.http().post(path).send(body).expect(201);
          expect(normalize(response.body)).toMatchSnapshot();
        });
      }
  }
  for (const contact of ['username', 'identity'])
    for (const path of ['/applications', '/applications/public']) {
      it(`API-05 V3 ${contact} ${path}`, async () => {
        const application = intake(f, 'general', 3, contact);
        const body = path.endsWith('public')
          ? {
              apiClient: web,
              application,
              contactSessionToken: f.session.sessionToken,
            }
          : application;
        const response = await f
          .http()
          .post(path)
          .send(body)
          .expect(
            contact === 'identity' && path === '/applications' ? 400 : 201,
          );
        if (response.status === 201)
          expect(normalize(response.body)).toMatchSnapshot();
      });
    }
  it('requires WEB and a genuine remembered session only for identity; BOT cannot impersonate WEB', async () => {
    const application = intake(f, 'general', 3, 'identity');
    await f
      .http()
      .post('/applications/public')
      .send({ apiClient: bot, application })
      .expect(401);
    await f
      .http()
      .post('/applications/public')
      .send({ application })
      .expect(401);
    await f
      .http()
      .post('/applications/public')
      .send({ apiClient: web, application })
      .expect(400);
    await f
      .http()
      .post('/applications/public')
      .send({
        apiClient: web,
        application,
        contactSessionToken: 'x'.repeat(43),
      })
      .expect(400);
    await f
      .http()
      .post('/telegram-contact/link/confirm')
      .send({ apiClient: web })
      .expect(401);
  });
  it('rejects private fields recursively without inserting', async () => {
    const rows = f.peer.collection('applications');
    const before = await rows.countDocuments();
    const base = intake(f);
    for (const privateFields of [
      { lifecycleOperation: {} },
      { purgePristine: true },
      { trash: {} },
      { initialNotification: {} },
      { writeAttempt: {} },
      { intakePending: {} },
      { applicant: { ...base.applicant, lifecycleOperation: {} } },
      { payload: { ...base.payload, trash: {} } },
    ]) {
      await f
        .http()
        .post('/applications')
        .send({ ...base, ...privateFields })
        .expect(400);
      expect(await rows.countDocuments()).toBe(before);
      await f
        .http()
        .post('/applications/public')
        .send({
          apiClient: web,
          application: { ...base, ...privateFields },
        })
        .expect(400);
      expect(await rows.countDocuments()).toBe(before);
    }
  });
  it('API-01 uses current database roles and private no-store', async () => {
    for (const role of ['admin', 'editor']) {
      const res = await f
        .http()
        .get('/applications/capabilities')
        .auth(f.actors[role].token, { type: 'bearer' })
        .expect(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body).toEqual({
        quickStatus: true,
        trashRead: role === 'admin',
        trashWrite: role === 'admin',
        purge: role === 'admin',
        restoreRegistration: role === 'admin',
      });
    }
    await f.http().get('/applications').expect(401);
    await f
      .http()
      .get('/applications/capabilities')
      .auth(f.actors.user.token, { type: 'bearer' })
      .expect(403);
    await f.peer
      .collection('users')
      .updateOne(
        { _id: new Types.ObjectId(f.actors.editor.id) },
        { $set: { roles: ['user'] } },
      );
    try {
      await f
        .http()
        .get('/applications')
        .auth(f.actors.editor.token, { type: 'bearer' })
        .expect(403);
    } finally {
      await f.peer
        .collection('users')
        .updateOne(
          { _id: new Types.ObjectId(f.actors.editor.id) },
          { $set: { roles: ['editor'] } },
        );
    }
  });
  it('reads legacy rows, excludes trash and intakePending before paging/count/detail/summary', async () => {
    const domainId = new Types.ObjectId();
    await f.connection.collection('domains').insertOne({
      _id: domainId,
      code: String(domainId),
      slug: String(domainId),
      isActive: true,
    });
    const base = {
      domainId,
      formType: 'general',
      status: 'new',
      applicant: { name: 'Synthetic', contacts: [] },
      payload: { message: 'Synthetic' },
      notes: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const rows = Array.from({ length: 24 }, (_, i) => ({
      ...base,
      _id: new Types.ObjectId(),
      ...(i > 21
        ? {
            intakePending: {
              startedAt: new Date(),
              generation: 0,
              key: randomUUID(),
            },
          }
        : i > 19
        ? { trash: { at: new Date(), actorId: f.actors.admin.id } }
        : {}),
    }));
    const before = (
      await f
        .http()
        .get('/applications/inbox-count')
        .auth(f.actors.admin.token, { type: 'bearer' })
    ).body.count;
    await f.peer.collection('applications').insertMany(rows);
    const res = await f
      .http()
      .get('/applications')
      .query({ domainId: String(domainId) })
      .auth(f.actors.admin.token, { type: 'bearer' })
      .expect(200);
    expect(res.body.map((row) => row._id)).toEqual(
      rows
        .slice(0, 20)
        .reverse()
        .map((row) => String(row._id)),
    );
    expect(res.body[0].statusControl.options).toHaveLength(5);
    expect(res.body[0]).not.toHaveProperty('writeAttempt');
    expect(
      (
        await f
          .http()
          .get('/applications/inbox-count')
          .auth(f.actors.admin.token, { type: 'bearer' })
      ).body.count,
    ).toBe(before + 20);
    for (const row of rows.slice(20))
      for (const suffix of ['', '/handoff-summary']) {
        await f
          .http()
          .get('/applications/' + row._id + suffix)
          .auth(f.actors.admin.token, { type: 'bearer' })
          .expect(404);
      }
    await f.peer.collection('applications').deleteMany({ domainId });
  });
  it('API-04 requires exactly four fields for quick status; legacy formats remain valid', async () => {
    const created = (
      await f.http().post('/applications').send(intake(f)).expect(201)
    ).body;
    const command = {
      mode: 'quick_status',
      status: 'archived',
      operationId: randomUUID(),
      expectedVersion: 'opaque',
    };
    for (const input of [
      { ...command, expectedVersion: undefined },
      { ...command, note: 'mixed' },
      { ...command, mode: 'wrong' },
      { status: 'archived', expectedVersion: 'opaque' },
    ]) {
      await f
        .http()
        .patch('/applications/' + created._id)
        .auth(f.actors.admin.token, { type: 'bearer' })
        .send(input)
        .expect(400);
    }
    await f
      .http()
      .patch('/applications/' + created._id)
      .auth(f.actors.editor.token, { type: 'bearer' })
      .send({ status: 'in_review' })
      .expect(200);
  });

  it.each(
    ['general', 'event_registration'].flatMap((formType) =>
      ['pending', 'created', 'failed', 'unavailable'].map((state) => ({
        formType,
        state,
      })),
    ),
  )(
    'API-05 keeps the same $formType public JSON with persisted initialization state $state',
    async ({ formType, state }) => {
      const model = f.module.get(RegistrationConnection).applications;
      const original = model.prototype.validate;
      const intercept = jest
        .spyOn(model.prototype, 'validate')
        .mockImplementation(function (this: any, ...args: any[]) {
          this.set({
            creationProtocolVersion: 1,
            initialNotification: {
              state,
              recipients: ['private-recipient'],
              key: 'private-key',
            },
            writeAttempt: { key: 'private-marker' },
          });
          return original.apply(this, args);
        });
      try {
        for (const path of ['/applications', '/applications/public']) {
          const application = intake(f, formType);
          const response = await f
            .http()
            .post(path)
            .send(
              path.endsWith('public')
                ? { apiClient: web, application }
                : application,
            )
            .expect(201);
          const stored = await f.peer
            .collection('applications')
            .findOne({ _id: new Types.ObjectId(response.body._id) });
          expect(stored.initialNotification.state).toBe(state);
          expect(response.body).not.toHaveProperty('creationProtocolVersion');
          expect(response.body).not.toHaveProperty('initialNotification');
          expect(response.body).not.toHaveProperty('writeAttempt');
          expect(JSON.stringify(response.body)).not.toContain('private-');
          expect(normalize(response.body)).toEqual({
            _id: '<ObjectId>',
            domainId: '<ObjectId>',
            formType,
            ...(formType === 'event_registration'
              ? { source: { entityType: 'event', entityId: '<ObjectId>' } }
              : {}),
            schemaVersion: 3,
            status: 'new',
            notes: [],
            __v: 0,
            createdAt: '<ISO date>',
            updatedAt: '<ISO date>',
            payload: {
              message: 'Synthetic message',
              ...(formType === 'event_registration'
                ? { eventId: '<ObjectId>' }
                : {}),
            },
            applicant: {
              name: 'Synthetic applicant',
              contacts: [
                {
                  _id: '<ObjectId>',
                  network: 'phone',
                  username: '+995555010101',
                  hidden: false,
                },
              ],
              preferredContact: {
                type: 'phone',
                phoneE164: '+995555010101',
                whatsappAvailable: false,
              },
            },
          });
          await f.peer
            .collection('applications')
            .deleteOne({ _id: stored._id });
        }
      } finally {
        intercept.mockRestore();
      }
    },
  );
});
