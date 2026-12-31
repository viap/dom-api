import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection } from 'mongoose';
import http from 'supertest';
import * as ExcelJS from 'exceljs';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { TherapyRequestAnalyticsService } from '@/therapy-requests/therapy-request-analytics.service';
import { apply, plan, ready, receipt } from '@/psychologists/course-migration';
import { snapshot as rawSnapshot } from '@/psychologists/course-migration-snapshot';
import { useLegacyCourseSchema } from '@/psychologists/course-runtime';
import { SessionAdmission } from '@/psychologists/session-admission';
import { PeopleModule } from '@/people/people.module';
import { TestAppModule } from './test-app.module';
import {
  barrier,
  databaseUrl,
  ids,
  manual,
  mongoDescribe,
  seed,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe('course archive over guarded HTTP', () => {
  const { owner, ownerUser, client, request, admin, other } = ids;
  const route = '/therapy-requests/' + request,
    personal = '/psychologists/me/clients';
  const editor = newId(),
    accountant = newId(),
    combined = newId(),
    editorAdmin = newId();
  const marker = 'synthetic-private-' + newId();
  let app: INestApplication, connection: Connection, records: CourseRecords;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(databaseUrl()),
        TestAppModule,
        PeopleModule,
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    connection = app.get(getConnectionToken());
    records = store(connection);
  });
  beforeEach(async () => {
    await seed(records);
    await records.users.insertMany(
      [
        [editor, ['editor']],
        [accountant, ['accountant']],
        [combined, ['editor', 'psychologist']],
        [editorAdmin, ['editor', 'admin']],
      ].map(([id, roles]) => ({ _id: oid(id as string), roles })),
    );
    await records.profiles.insertOne({
      _id: oid(newId()),
      user: oid(combined),
      clients: [],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await connection.dropDatabase();
    await app.close();
  });
  function call(
    method: 'get' | 'post' | 'put' | 'delete',
    url: string,
    user = ownerUser,
    body?: object,
  ) {
    const req = http(app.getHttpServer())
      [method](url)
      .set(
        'Authorization',
        'Bearer ' + app.get(JwtService).sign({ userId: user }),
      );
    return body ? req.send(body) : req;
  }
  describe('bot admin website requests', () => {
    const botClient = 'synthetic-telegram-client';
    const previousClient = process.env.BOT_CLIENT_NAME;
    const source = newId();
    const list = '/therapy-requests';
    const botAuth = (userId: string, clientName = botClient) =>
      'Bearer ' +
      app.get(JwtService).sign({ authMethod: 'telegram', userId, clientName });
    const botGet = (url: string, userId = admin) =>
      http(app.getHttpServer()).get(url).set('Authorization', botAuth(userId));

    beforeEach(async () => {
      process.env.BOT_CLIENT_NAME = botClient;
      const applications = connection.db.collection('applications');
      await applications.replaceOne(
        { _id: oid(source) },
        {
          handoff: {
            requestId: request,
            psychologistId: owner,
            revision: 2,
            state: 'awaiting',
          },
        },
        { upsert: true },
      );
      await records.requests.updateOne(
        { _id: oid(request) },
        {
          $set: {
            sourceApplicationId: oid(source),
            websiteHandoff: { revision: 2, state: 'awaiting' },
            handoffSnapshot: { description: marker },
            descr: marker,
            contacts: [{ network: 'telegram', username: marker }],
          },
        },
      );
    });
    afterEach(async () => {
      await connection.db
        .collection('applications')
        .deleteOne({ _id: oid(source) });
      if (previousClient === undefined) delete process.env.BOT_CLIENT_NAME;
      else process.env.BOT_CLIENT_NAME = previousClient;
    });
    const rows = async (filter: string, user = admin) => {
      const result = await botGet(list + '?' + filter, user).expect(200);
      expect(result.headers['x-total-count']).toBe(String(result.body.length));
      return result.body;
    };
    const linkedRoute = list + '/linked/' + request;
    const selection = { owner, revision: 2 };
    async function accept() {
      const { body } = await botGet(linkedRoute, ownerUser)
        .query(selection)
        .expect(200);
      await http(app.getHttpServer())
        .post(linkedRoute)
        .set('Authorization', botAuth(ownerUser))
        .send({
          ...selection,
          action: 'accept',
          expectedAssignmentRevision: body.assignmentRevision,
          expectedCourseVersion: body.expectedVersion,
          expectedOwner: owner,
          context: 'personal',
        })
        .expect(200, 'true');
    }
    const known = {
      _id: request,
      name: 'Synthetic applicant',
      createdAt: expect.any(String),
      psychologist: { _id: owner },
    };
    const noPrivateState = (detail: object) => {
      for (const field of [
        'handoffSelection',
        'history',
        'archive',
        'resumeTransition',
        'handoffSnapshot',
        'sourceApplicationId',
      ])
        expect(detail).not.toHaveProperty(field);
    };

    describe.each([false, true])('legacy=%s', (legacy) => {
      beforeEach(() => useLegacyCourseSchema(legacy));
      afterEach(() => useLegacyCourseSchema(false));

      it.each([false, true])(
        'opens the same ID before and after acceptance, admin with psychologist role=%s',
        async (dual) => {
          if (dual) {
            await records.users.updateOne(
              { _id: oid(admin) },
              { $set: { roles: ['admin', 'psychologist'] } },
            );
            await records.profiles.insertOne({
              _id: oid(newId()),
              user: oid(admin),
              clients: [],
            });
          }
          expect(await rows('accepted=false')).toEqual([
            {
              ...known,
              assignmentRevision: null,
              assignedAt: null,
              waitingForClientAt: null,
              accepted: false,
              status: 'pending',
              allowedActions: [],
              clientEntryId: null,
              ...(!legacy && {
                therapyRequestId: request,
                psychologistId: owner,
                expectedVersion: expect.any(String),
                management: {
                  handoffRevision: 2,
                  actions: ['transfer', 'edit', 'close', 'delete'],
                },
              }),
            },
          ]);
          expect(await rows('accepted=true')).toEqual([]);
          const pending = (await botGet(route).expect(200)).body;
          expect(pending).toMatchObject({
            ...known,
            accepted: false,
            status: 'pending',
            allowedActions: [],
            therapyRequestId: request,
            psychologistId: owner,
            clientEntryId: null,
            expectedVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
            descr: marker,
          });
          noPrivateState(pending);
          if (legacy) expect(pending).not.toHaveProperty('management');
          else
            expect(pending.management).toEqual({
              handoffRevision: 2,
              actions: ['transfer', 'edit', 'close', 'delete'],
            });
          expect(
            (await botGet(list + '/psychologist/' + owner).expect(200)).body,
          ).toEqual([]);
          const personal = (
            await botGet(list + '/psychologist/me', ownerUser).expect(200)
          ).body;
          expect(personal).toMatchObject([
            { _id: request, handoffSelection: selection },
          ]);
          const personalDetail = await botGet(linkedRoute, ownerUser)
            .query(selection)
            .expect(200);
          expect(personalDetail.body.handoffSelection).toEqual(selection);
          await botGet(linkedRoute, ownerUser)
            .query({ owner, revision: 1 })
            .expect(409);
          if (dual) await botGet(linkedRoute).query(selection).expect(409);
          await accept();
          expect(await rows('accepted=false')).toEqual([]);
          const accepted = await rows('accepted=true');
          expect(accepted).toHaveLength(1);
          const entry = legacy ? null : expect.stringMatching(/^[a-f0-9]{24}$/);
          expect(accepted[0]).toEqual({
            ...known,
            assignmentRevision: 0,
            assignedAt: null,
            waitingForClientAt: null,
            status: 'accepted',
            accepted: true,
            clientEntryId: entry,
            allowedActions: legacy ? [] : ['archive'],
            ...(!legacy && { expectedVersion: expect.any(String) }),
          });
          const detail = (await botGet(route).expect(200)).body;
          expect(detail).toMatchObject({
            ...accepted[0],
            therapyRequestId: request,
            psychologistId: owner,
            expectedVersion: legacy
              ? expect.any(String)
              : accepted[0].expectedVersion,
          });
          expect(detail).not.toHaveProperty('handoffSelection');
          if (legacy) {
            noPrivateState(detail);
            expect(await rows('status=archived')).toEqual([]);
            return;
          }
          await call('post', route + '/archive', admin, {
            expectedVersion: detail.expectedVersion,
            comment: marker,
          }).expect(200);
          expect(await rows('accepted=true')).toEqual([]);
          expect(await rows('accepted=false')).toEqual([]);
          const archived = await rows('status=archived');
          expect(archived).toEqual([
            {
              ...accepted[0],
              status: 'archived',
              allowedActions: ['restore'],
              expectedVersion: expect.any(String),
            },
          ]);
          const card = (await botGet(route).expect(200)).body;
          expect(card).toMatchObject({
            ...archived[0],
            history: [{ comment: marker }],
            archive: { comment: marker },
          });
          await call('post', route + '/restore', admin, {
            expectedVersion: card.expectedVersion,
          }).expect(200);
          expect(await rows('accepted=true')).toMatchObject([{ _id: request }]);
        },
      );

      it.each([
        ['missing', false],
        ['missing', true],
        ['revision', false],
        ['revision', true],
        ['requestId', true],
        ['reservation', true],
        ['malformed reservation', true],
      ] as const)(
        'keeps a %s application link readable, accepted=%s',
        async (problem, accepted) => {
          if (accepted) await accept();
          const applications = connection.db.collection('applications');
          if (problem === 'missing')
            await applications.deleteOne({ _id: oid(source) });
          else if (problem === 'revision')
            await applications.updateOne(
              { _id: oid(source) },
              { $inc: { 'handoff.revision': 1 } },
            );
          else
            await applications.updateOne(
              { _id: oid(source) },
              {
                $set:
                  problem === 'requestId'
                    ? { 'handoff.requestId': newId() }
                    : {
                        reservation:
                          problem === 'reservation'
                            ? { kind: 'redirect' }
                            : 'invalid',
                      },
              },
            );
          for (const dual of [false, true]) {
            if (dual) {
              await records.users.updateOne(
                { _id: oid(admin) },
                { $set: { roles: ['admin', 'psychologist'] } },
              );
              await records.profiles.insertOne({
                _id: oid(newId()),
                user: oid(admin),
                clients: [],
              });
            }
            const result = await rows('accepted=' + accepted);
            expect(result).toMatchObject([
              { ...known, accepted, status: accepted ? 'accepted' : 'pending' },
            ]);
            expect(result[0]).not.toHaveProperty('caseCode');
            expect(result[0].allowedActions).toEqual([]);
            expect(result[0]).not.toHaveProperty('expectedVersion');
            expect(JSON.stringify(result)).not.toContain(marker);
            const card = (await botGet(route).expect(200)).body;
            expect(card).toMatchObject({
              ...known,
              status: result[0].status,
              accepted,
              clientEntryId: result[0].clientEntryId,
              caseCode: 'REQUEST_LINK_INVALID',
              allowedActions: [],
              descr: marker,
            });
            noPrivateState(card);
            expect(card).not.toHaveProperty('expectedVersion');
          }
          await records.requests.deleteOne({ _id: oid(request) });
          await botGet(route).expect(404);
        },
      );

      it('keeps populated ordinary details out of the list and available on the card', async () => {
        await connection.db
          .collection('applications')
          .deleteOne({ _id: oid(source) });
        await records.requests.updateOne(
          { _id: oid(request) },
          {
            $unset: { sourceApplicationId: '', websiteHandoff: '' },
            $set: { analyticsReviewRequired: false },
          },
        );
        const [row] = await rows('accepted=false');
        expect(row).toMatchObject(known);
        expect(row.psychologist).toEqual({ _id: owner });
        expect(row).not.toHaveProperty('user');
        expect(JSON.stringify(row)).not.toContain(marker);
        const card = (await botGet(route).expect(200)).body;
        expect(card).toMatchObject({
          ...known,
          user: { _id: client, name: 'Synthetic client' },
          psychologist: {
            _id: owner,
            user: { _id: ownerUser, name: 'Synthetic owner' },
          },
          analyticsReviewRequired: false,
          therapyRequestId: request,
          psychologistId: owner,
          clientEntryId: null,
          status: 'pending',
          allowedActions: legacy ? [] : ['archive'],
          expectedVersion: expect.any(String),
        });
        if (legacy) noPrivateState(card);
      });

      it('keeps ordinary rows and missing names consistent with the card', async () => {
        const id = newId();
        await records.requests.insertOne({
          _id: oid(id),
          name: 17,
          createdAt: new Date(),
        });
        const result = await rows('accepted=false');
        expect(result).toHaveLength(2);
        const ordinary = result.find((row) => row._id === id);
        expect(ordinary).toMatchObject({
          name: 'Без имени',
          accepted: false,
          status: 'pending',
        });
        const card = (await botGet(list + '/' + id).expect(200)).body;
        expect(card).toMatchObject({
          _id: id,
          name: '',
          accepted: false,
          status: 'pending',
          psychologistId: null,
          clientEntryId: null,
          therapyRequestId: id,
          allowedActions: legacy ? [] : ['archive'],
          expectedVersion: legacy
            ? expect.any(String)
            : ordinary.expectedVersion,
        });
        expect((await records.requests.findOne({ _id: oid(id) })).name).toBe(
          17,
        );
      });

      it('classifies only stored true as accepted and excludes archived rows', async () => {
        await records.requests.updateOne(
          { _id: oid(request) },
          {
            $unset: { accepted: '', psychologist: '', name: '' },
            $set: { 'websiteHandoff.state': 'revoked' },
          },
        );
        const invalid = ['true', 1, [true], null].map((accepted, index) => ({
          _id: oid(newId()),
          name: index,
          accepted,
          sourceApplicationId: oid(newId()),
        }));
        await records.requests.insertMany([
          ...invalid,
          { _id: oid(newId()), status: 'archived', accepted: false },
        ]);
        const result = await rows('accepted=false');
        expect(result.map((row) => row._id).sort()).toEqual(
          [request, ...invalid.map((r) => String(r._id))].sort(),
        );
        expect(await rows('accepted=true')).toEqual([]);
        for (const row of result) {
          expect(row).toMatchObject({
            accepted: false,
            status: 'pending',
            psychologist: null,
            name: 'Без имени',
          });
          expect(
            (await botGet(list + '/' + row._id).expect(200)).body,
          ).toMatchObject(row);
        }
        expect((await botGet(route).expect(200)).body).toMatchObject({
          psychologistId: null,
          clientEntryId: null,
        });
        expect(
          await records.requests.findOne({ _id: oid(request) }),
        ).not.toHaveProperty('name');
      });
    });
    describe.each([false, true])('accepted pair linked=%s', (linked) => {
      it.each(['OWNER_USER_MISSING', 'CLIENT_USER_MISSING'])(
        'keeps the row read-only for %s',
        async (code) => {
          await accept();
          if (!linked) {
            await connection.db
              .collection('applications')
              .deleteOne({ _id: oid(source) });
            await records.requests.updateOne(
              { _id: oid(request) },
              { $unset: { sourceApplicationId: '', websiteHandoff: '' } },
            );
          }
          const profile = await records.profiles.findOne({ _id: oid(owner) });
          const user =
            code === 'OWNER_USER_MISSING'
              ? profile.user
              : profile.clients[0].user;
          expect(
            (await records.users.deleteOne({ _id: oid(String(user)) }))
              .deletedCount,
          ).toBe(1);
          const result = await rows('accepted=true');
          expect(result).toHaveLength(1);
          const card = (await botGet(route).expect(200)).body;
          expect(card).toMatchObject({
            _id: request,
            accepted: true,
            caseCode: linked ? 'REQUEST_LINK_INVALID' : code,
            allowedActions: [],
          });
          expect(card).not.toHaveProperty('expectedVersion');
          expect(result[0]).toMatchObject({
            _id: request,
            accepted: true,
            allowedActions: [],
          });
          if (linked) expect(result[0]).not.toHaveProperty('caseCode');
          else expect(result[0].caseCode).toBe(code);
          expect(result[0]).not.toHaveProperty('expectedVersion');
        },
      );
    });
    it.each([
      'OWNER_USER_MISSING',
      'CLIENT_USER_MISSING',
      'ENTRY_ID_NOT_UNIQUE',
      'ENTRY_ID_INVALID',
      'REVERSE_MISMATCH',
    ])(
      'matches the card diagnosis %s even with a broken reverse link',
      async (code) => {
        await accept();
        await connection.db
          .collection('applications')
          .deleteOne({ _id: oid(source) });
        await records.requests.updateOne(
          { _id: oid(request) },
          {
            $unset: { sourceApplicationId: '', websiteHandoff: '' },
            $set: { clientEntryId: newId() },
          },
        );
        const profile = await records.profiles.findOne({ _id: oid(owner) });
        const entry = profile.clients[0];
        if (code === 'OWNER_USER_MISSING' || code === 'ENTRY_ID_NOT_UNIQUE')
          await records.profiles.insertOne({
            _id: oid(newId()),
            user: oid(other),
            clients: [manual({ clientEntryId: entry.clientEntryId })],
          });
        if (code === 'OWNER_USER_MISSING' || code === 'CLIENT_USER_MISSING')
          await records.users.deleteOne({
            _id:
              code === 'OWNER_USER_MISSING'
                ? oid(ownerUser)
                : oid(String(entry.user)),
          });
        if (code === 'ENTRY_ID_INVALID')
          await records.profiles.updateOne(
            { _id: oid(owner) },
            { $unset: { 'clients.0.clientEntryId': '' } },
          );
        const card = (await botGet(route).expect(200)).body;
        expect(card).toMatchObject({
          _id: request,
          caseCode: code,
          allowedActions: [],
        });
        const result = await rows('accepted=true');
        expect(result).toMatchObject([
          { _id: request, caseCode: card.caseCode, allowedActions: [] },
        ]);
        expect(result[0]).not.toHaveProperty('expectedVersion');
      },
    );
    it('withholds commands for invalid ordinary requests without hiding them', async () => {
      const missingProfile = newId(),
        missingUser = newId();
      await records.profiles.insertOne({
        _id: oid(missingUser),
        user: oid(newId()),
        clients: [],
      });
      const cases = [
        { fields: { accepted: 1 }, code: 'REQUEST_STATE_INVALID' },
        { fields: { clientEntryId: 'invalid' }, code: 'PENDING_HAS_LINK' },
        {
          fields: { psychologist: oid(missingProfile) },
          code: 'OWNER_MISSING',
        },
        { fields: { psychologist: oid(missingUser) }, code: 'OWNER_MISSING' },
      ].map((value) => ({ ...value, id: newId() }));
      await records.requests.insertMany(
        cases.map(({ fields, id }) => ({ _id: oid(id), ...fields })),
      );
      const result = await rows('accepted=false');
      for (const { id, code } of cases) {
        const row = result.find((item) => item._id === id);
        expect(row).toMatchObject({
          accepted: false,
          status: 'pending',
          allowedActions: [],
          caseCode: code,
        });
        expect(row).not.toHaveProperty('expectedVersion');
        const card = (await botGet(list + '/' + id).expect(200)).body;
        expect(card).toMatchObject({
          _id: id,
          accepted: false,
          status: 'pending',
          allowedActions: [],
          caseCode: code,
        });
        expect(card.psychologist?._id).toBe(row.psychologist?._id);
        expect(card).not.toHaveProperty('expectedVersion');
      }
    });
    it('denies a non-author editor, foreign psychologist or former admin', async () => {
      expect(await rows('accepted=false', editor)).toEqual([]);
      await botGet(route, editor).expect(403);
      await records.profiles.insertOne({
        _id: oid(newId()),
        user: oid(other),
        clients: [],
      });
      await botGet(route, other).expect(403);
      await botGet(list, other).expect(403);
      await botGet(linkedRoute, other).query(selection).expect(409);
      await connection.db
        .collection('applications')
        .deleteOne({ _id: oid(source) });
      await call('get', route, admin).expect(404);
      expect((await call('get', list, admin).expect(200)).body).toEqual([]);
      const api = http(app.getHttpServer());
      for (const clientName of ['', 'other-client']) {
        const token = botAuth(admin, clientName);
        await api.get(route).set('Authorization', token).expect(404);
        await api.get(list).set('Authorization', token).expect(200, []);
      }
      const token = botAuth(admin);
      const visible = await api
        .get(list + '?accepted=false')
        .set('Authorization', token)
        .expect(200);
      expect(visible.body).toMatchObject([{ _id: request }]);
      await records.users.updateOne(
        { _id: oid(admin) },
        { $set: { roles: ['editor'] } },
      );
      await api.get(route).set('Authorization', token).expect(403);
      await records.users.updateOne(
        { _id: oid(admin) },
        { $set: { roles: ['user'] } },
      );
      await api.get(route).set('Authorization', token).expect(403);
    });
  });
  async function version(url = route, user = ownerUser) {
    return (await call('get', url, user).expect(200)).body
      .expectedVersion as string;
  }
  async function pair() {
    await call('post', route + '/accept').expect(201, 'true');
    return (await records.requests.findOne({ _id: oid(request) }))
      .clientEntryId as string;
  }
  async function addManual() {
    const card = manual();
    await records.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: card } },
    );
    return card.clientEntryId;
  }
  it.each([
    ['submitter', '/users/' + client],
    ['empty profile owner', '/users/' + ownerUser],
    ['pending assignment', '/psychologists/' + owner],
  ])('keeps runtime ready after admin deletes %s', async (kind, path) => {
    const db = connection.db,
      key = 'synthetic-readiness-http-key';
    await Promise.allSettled(
      Object.values(connection.models).map((model) => model.init()),
    );
    const live = await rawSnapshot(db, key);
    const m = await plan(db, key, {
      database: db.databaseName,
      deployment: 'synthetic',
      release: 'A',
      backup: 'synthetic-backup',
      profileUuid: live.catalog.psychologists.split(':')[0],
    });
    await apply(db, key, m);
    const proof = receipt(m);
    await ready(db, key, proof);
    await call('delete', path, admin).expect(200);
    expect(
      await (kind === 'pending assignment'
        ? records.profiles
        : records.users
      ).findOne({ _id: oid(path.split('/').pop()) }),
    ).toBeNull();
    await expect(ready(db, key, proof)).resolves.toHaveProperty('ready', true);
    await call('post', route + '/accept', admin).expect(409);
    const neighbor = newId();
    await records.requests.insertOne({ _id: oid(neighbor), accepted: false });
    const url = '/therapy-requests/' + neighbor;
    await call('post', url + '/archive', admin, {
      expectedVersion: await version(url, admin),
    }).expect(200);
    await ready(db, key, proof);
  });
  it('returns the durable session when exact marker cleanup fails', async () => {
    const entry = await addManual();
    const sibling = { id: newId(), owner, client, entryId: entry };
    await records.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { sessionAdmissions: sibling } },
    );
    const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    jest
      .spyOn(SessionAdmission.prototype, 'release')
      .mockRejectedValueOnce(Error('synthetic cleanup failure'));
    const saved = await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: entry,
    }).expect(201);
    const id = saved.body._id;
    expect(await records.sessions.countDocuments({ _id: oid(id) })).toBe(1);
    const profile = await records.profiles.findOne({ _id: oid(owner) });
    expect(profile.sessionAdmissions).toEqual([
      sibling,
      { id, owner, client, entryId: entry },
    ]);
    expect(warn).toHaveBeenCalledWith(
      { code: 'SESSION_MARKER_RELEASE_UNCONFIRMED', sessionId: id },
      'TherapySessionsService',
    );
    await call('delete', personal + '/' + entry).expect(409);
    await call('delete', '/psychologists/' + owner, admin).expect(409);
  });
  const sessionBody = {
    psychologist: owner,
    client,
    duration: 60,
    price: { currency: 'gel', value: 100 },
    commission: { currency: 'gel', value: 25 },
    dateTime: Date.UTC(2025, 1, 2),
  };
  it('reads the complete pair history without changing either course or stored records', async () => {
    const active = await addManual();
    const archived = manual({ status: 'archived' });
    const otherOwner = newId();
    const otherClient = newId();
    await records.users.insertOne({ _id: oid(otherClient), roles: ['user'] });
    await records.profiles.insertOne({
      _id: oid(otherOwner),
      user: oid(other),
      clients: [manual()],
    });
    await records.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: archived } },
    );
    const session = (offset: number, link: object) => ({
      ...sessionBody,
      _id: oid(newId()),
      psychologist: oid(owner),
      client: oid(client),
      dateTime: sessionBody.dateTime + offset,
      descr: marker,
      ...link,
    });
    const old = Array.from({ length: 7 }, (_, index) =>
      session(index, {
        therapyRequest: oid(request),
        ...(index === 0 && {
          psychologist: owner.toUpperCase(),
          client: client.toUpperCase(),
        }),
      }),
    );
    const activeSession = session(7, { clientEntryId: active });
    const archivedSession = session(8, {
      clientEntryId: archived.clientEntryId,
    });
    const otherPsychologistSession = session(9, {
      psychologist: oid(otherOwner),
    });
    const expected = [...old, activeSession, archivedSession].reverse();
    await records.sessions.insertMany([
      ...expected,
      otherPsychologistSession,
      session(10, { client: oid(otherClient) }),
    ]);
    const snapshot = () =>
      Promise.all(
        [
          records.sessions,
          records.profiles,
          records.requests,
          records.users,
        ].map((collection) =>
          collection.find({}, { raw: true }).sort({ _id: 1 }).toArray(),
        ),
      );
    const before = await snapshot();
    const path = '/therapy-sessions/psychologist/me/client/' + client;
    const history = (await call('get', path + '?view=history').expect(200))
      .body;
    expect(history).toEqual(
      expected.map(({ _id, dateTime }) => ({ _id: String(_id), dateTime })),
    );
    const previousView = (await call('get', path).expect(200)).body;
    expect(previousView).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: String(activeSession._id),
          descr: marker,
        }),
      ]),
    );
    for (const [entry, status, only] of [
      [active, 'active', activeSession],
      [archived.clientEntryId, 'archived', archivedSession],
    ] as const) {
      const detail = (await call('get', personal + '/' + entry).expect(200))
        .body;
      expect(detail).toMatchObject({
        status,
        personSessionCount: 9,
        sessions: [{ _id: String(only._id), duration: 60 }],
        personHours: 8,
        allowedActions: [status === 'active' ? 'archive' : 'restore'],
      });
    }
    for (const { _id } of expected) {
      const response = await call('get', '/therapy-sessions/' + _id).expect(
        200,
      );
      expect(response.body).toMatchObject({
        _id: String(_id),
        psychologist: { _id: owner },
        client: { _id: client },
      });
    }
    await call('get', '/therapy-sessions/' + old[0]._id, other).expect(403);
    await call(
      'get',
      '/therapy-sessions/' + otherPsychologistSession._id,
    ).expect(403);
    await call(
      'get',
      '/therapy-sessions/psychologist/' +
        owner +
        '/client/' +
        client +
        '?view=history',
      other,
    ).expect(403);
    expect(
      (await call('get', path + '?view=history', other).expect(200)).body,
    ).toEqual([
      {
        _id: String(otherPsychologistSession._id),
        dateTime: otherPsychologistSession.dateTime,
      },
    ]);
    expect(await snapshot()).toEqual(before);
  });

  it('normalizes stored session dates consistently in history and detail', async () => {
    const { dateTime, ...undatedSession } = {
      ...sessionBody,
      psychologist: oid(owner),
      client: oid(client),
    };
    const modern = { _id: oid(newId()), dateTime };
    const legacy = { _id: oid(newId()), dateTime: new Date(dateTime - 1000) };
    const epoch = { _id: oid(newId()), dateTime: 0 };
    const empty = { _id: oid(newId()), dateTime: null };
    const missing = { _id: oid(newId()) };
    await records.sessions.insertMany(
      [missing, empty, epoch, legacy, modern].map((row) => ({
        ...undatedSession,
        ...row,
      })),
    );
    const readStoredSessions = () =>
      records.sessions.find({}, { raw: true }).sort({ _id: 1 }).toArray();
    const before = await readStoredSessions();
    const expected = [
      { _id: String(modern._id), dateTime },
      { _id: String(legacy._id), dateTime: dateTime - 1000 },
      { _id: String(epoch._id), dateTime: 0 },
      { _id: String(empty._id), dateTime: null },
      { _id: String(missing._id), dateTime: null },
    ];
    const pairPath = '/therapy-sessions/psychologist/me/client/' + client;
    const list = await call('get', pairPath + '?view=history').expect(200);
    expect(list.body).toEqual(expected);

    for (const row of expected) {
      const path = '/therapy-sessions/' + row._id + '?view=history';
      const { status, body } = await call('get', path);
      expect({ status, body }).toMatchObject({
        status: 200,
        body: {
          ...row,
          psychologist: { _id: owner },
          client: { _id: client },
        },
      });
    }
    const existingDetail = await call(
      'get',
      '/therapy-sessions/' + missing._id,
    ).expect(200);
    expect(existingDetail.body.dateTime).toEqual(expect.any(Number));
    await call(
      'get',
      '/therapy-sessions/' + legacy._id + '?view=history',
      other,
    ).expect(403);
    expect(await readStoredSessions()).toEqual(before);
  });

  it('preserves frozen-cohort KPI, session money and decoded workbook through offline migration', async () => {
    jest.useFakeTimers({
      now: new Date('2025-03-15T12:00:00Z'),
      doNotFake: [
        'performance',
        'hrtime',
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    const createdAt = new Date('2025-02-01T12:00:00Z');
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { accepted: true, createdAt } },
    );
    await records.profiles.updateOne(
      { _id: oid(owner) },
      {
        $push: { clients: { user: oid(client), therapyRequest: oid(request) } },
      },
    );
    await records.sessions.insertOne({
      ...sessionBody,
      client: oid(client),
      psychologist: oid(owner),
      therapyRequest: oid(request),
      createdAt,
      dateTime: new Date(sessionBody.dateTime),
    });
    const zero = oid(newId()),
      pending = oid(newId());
    await records.requests.insertMany([
      {
        _id: zero,
        psychologist: oid(owner),
        user: oid(other),
        createdAt,
        accepted: true,
      },
      { _id: pending, psychologist: oid(owner), createdAt, accepted: false },
    ]);
    await records.profiles.updateOne(
      { _id: oid(owner) },
      {
        $push: {
          clients: {
            user: oid(other),
            therapyRequest: zero,
            clientEntryId: newId(),
          },
        },
      },
    );
    async function read() {
      const values = await Promise.all(
        ['summary', 'requests', 'lifecycle', 'requests/' + request].map(
          async (url) =>
            (
              await call(
                'get',
                '/therapy-request-analytics/' + url + '?month=2025-02',
                url.startsWith('requests/') ? admin : accountant,
              ).expect(200)
            ).body,
        ),
      );
      const book = new ExcelJS.Workbook();
      const exported = await call(
        'get',
        '/therapy-request-analytics/export?month=2025-02',
        accountant,
      )
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res
            .on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            .on('end', () => done(null, Buffer.concat(chunks)))
            .on('error', done);
        })
        .expect(200);
      await book.xlsx.load(exported.body);
      return {
        values,
        sessions: await records.sessions.find().toArray(),
        sheets: book.worksheets.map((sheet) => {
          const cells = [];
          sheet.eachRow((row) =>
            row.eachCell((cell) =>
              cells.push([cell.address, cell.type, cell.value, cell.numFmt]),
            ),
          );
          return [sheet.name, sheet.rowCount, sheet.columnCount, cells];
        }),
      };
    }
    const key = 'synthetic-local-test',
      db = connection.db;
    const before = await read();
    expect(before.values[2].requestRowsTotal).toBe(2);
    expect(before.values[2].noSessionRequestCount).toBe(1);
    expect(await records.requests.countDocuments({ accepted: false })).toBe(1);
    const s = await rawSnapshot(db, key);
    const m = await plan(db, key, {
      database: db.databaseName,
      profileUuid: s.catalog.psychologists.split(':')[0],
      deployment: 'test',
      release: 'test',
      backup: 'test',
    });
    expect(await apply(db, key, m)).toEqual({ entryIds: 1, reverseLinks: 2 });
    expect(await read()).toEqual(before);
  });
  it('returns one receipt across both cards, retains both archive comments and rejects earlier-cycle confirmations', async () => {
    const card = personal + '/' + (await pair()),
      v = await version();
    expect(await version(card)).toBe(v);
    const first = await call('post', card + '/archive', ownerUser, {
      expectedVersion: v,
      comment: '  ' + marker + '  ',
    }).expect(200);
    const retry = await call('post', route + '/archive', admin, {
      expectedVersion: v,
      comment: 'ignored',
    }).expect(200);
    expect(retry.body).toEqual(first.body);
    let detail = (await call('get', route).expect(200)).body;
    expect(detail.history).toEqual([
      {
        action: 'archive',
        by: ownerUser,
        at: first.body.transitionedAt,
        comment: marker,
      },
    ]);
    await call('post', route + '/restore', admin, {
      expectedVersion: detail.expectedVersion,
    }).expect(200);
    await call('post', card + '/archive', ownerUser, {
      expectedVersion: v,
    }).expect(409);
    await call('post', route + '/archive', admin, {
      expectedVersion: await version(),
      comment: 'second',
    }).expect(200);
    detail = (await call('get', card).expect(200)).body;
    expect(detail.history.map((e) => [e.action, e.comment])).toEqual([
      ['archive', marker],
      ['restore', undefined],
      ['archive', 'second'],
    ]);
  });
  it.each([
    ['missing', {}],
    ['wrong version', { expectedVersion: 'bad' }],
    ['excess', { expectedVersion: 'a'.repeat(64), comment: 'x'.repeat(501) }],
    ['server fields', { expectedVersion: 'a'.repeat(64), by: 'me' }],
  ])('rejects invalid archive input %s', async (_, body) => {
    await call('post', route + '/archive', ownerUser, body as object).expect(
      400,
    );
    expect(
      await records.requests.findOne({ _id: oid(request) }),
    ).not.toHaveProperty('history');
  });
  it.each(['', '  ', 'a'.repeat(500)])(
    'validates trimmed comment of length %#',
    async (comment) => {
      await records.requests.updateOne(
        { _id: oid(request) },
        { $unset: { psychologist: '' } },
      );
      const expectedVersion = await version(route, editor);
      await call('post', route + '/archive', editor, {
        expectedVersion,
        comment,
      }).expect(200);
      expect(
        (await call('get', route, editor)).body.history[0].comment,
      ).toEqual(comment.trim() || undefined);
      expect(
        (
          await call(
            'get',
            '/therapy-requests?status=archived&accepted=false',
            editor,
          )
        ).body,
      ).toHaveLength(1);
      expect(
        (await call('get', '/therapy-requests?accepted=false', editor)).body,
      ).toHaveLength(0);
      await call('post', route + '/restore', editor, {
        expectedVersion: await version(route, editor),
      }).expect(200);
      expect(
        (await call('get', '/therapy-requests?accepted=false', editor)).body,
      ).toHaveLength(1);
    },
  );
  it('checks archive, restore and comment rights independently for individual and combined roles', async () => {
    const card = personal + '/' + (await pair());
    await records.users.updateOne(
      { _id: oid(ownerUser) },
      { $set: { roles: ['psychologist', 'editor'] } },
    );
    await call('post', route + '/archive', ownerUser, {
      expectedVersion: await version(),
      comment: marker,
    }).expect(200);
    const v = await version(route, admin);
    for (const actor of [editor, combined]) {
      const detail = (await call('get', route, actor).expect(200)).body;
      expect(detail.allowedActions).toEqual([]);
      expect(JSON.stringify(detail)).not.toContain(marker);
      await call('post', route + '/restore', actor, {
        expectedVersion: v,
      }).expect(403);
    }
    for (const actor of [other, accountant, client]) {
      await call('get', route, actor).expect(403);
      await call('post', route + '/restore', actor, {
        expectedVersion: v,
      }).expect(403);
    }
    for (const actor of [admin, editor, accountant, client])
      await call('post', card + '/restore', actor, {
        expectedVersion: v,
      }).expect(403);
    expect(
      JSON.stringify((await call('get', route, editorAdmin).expect(200)).body),
    ).toContain(marker);
    await call('post', route + '/restore', editorAdmin, {
      expectedVersion: v,
    }).expect(200);
    for (const actor of [editor, combined, accountant, other, client])
      await call('post', route + '/archive', actor, {
        expectedVersion: await version(),
      }).expect(403);
    await call('post', card + '/archive', ownerUser, {
      expectedVersion: await version(),
      comment: marker,
    }).expect(200);
  });
  it('protects manual history and keeps it visible after attaching, including in authorized request detail', async () => {
    const id = await addManual(),
      card = personal + '/' + id;
    const expectedVersion = await version(card);
    await call('post', card + '/archive', ownerUser, {
      expectedVersion,
      comment: marker,
    }).expect(200);
    await call('get', card, admin).expect(403);
    const archived = await call('get', personal + '?status=archived').expect(
      200,
    );
    expect(archived.body).toHaveLength(1);
    expect(JSON.stringify(archived.body)).not.toContain(marker);
    for (const [method, url, actor, body] of [
      ['get', '/psychologists', admin],
      ['get', '/psychologists/me', ownerUser],
      ['get', '/psychologists/' + owner, ownerUser],
      ['post', '/psychologists', admin, { userId: ownerUser }],
      ['put', '/psychologists/' + owner, admin, { isInTheClub: true }],
      ['get', '/therapy-requests', editor],
    ] as const) {
      const res = await call(method, url, actor, body);
      expect(res.status).toBeLessThan(300);
      expect(JSON.stringify(res.body)).not.toContain(marker);
    }
    await call('post', card + '/restore', ownerUser, {
      expectedVersion: await version(card),
    }).expect(200);
    const choice = (await call('post', route + '/accept').expect(409)).body;
    await call('post', route + '/accept', ownerUser, {
      mode: 'attach',
      expectedVersion: choice.expectedVersion,
      clientEntryId: id,
    }).expect(201);
    expect((await call('get', route, admin)).body.history[0].comment).toBe(
      marker,
    );
    await call('post', card + '/archive', ownerUser, {
      expectedVersion,
    }).expect(409);
  });
  it('rejects old mutations and a backdated session, keeps historical corrections and accurate course totals', async () => {
    const id = await pair(),
      card = personal + '/' + id;
    const session = (
      await call('post', '/therapy-sessions/me', ownerUser, {
        ...sessionBody,
        clientEntryId: id,
      }).expect(201)
    ).body;
    expect(session).toMatchObject({
      clientEntryId: id,
      therapyRequest: request,
    });
    const legacy = (
      await records.sessions.insertOne({
        ...sessionBody,
        client: oid(client),
        psychologist: oid(owner),
        therapyRequest: oid(request),
      })
    ).insertedId;
    await records.sessions.insertOne({
      ...sessionBody,
      client: oid(client),
      psychologist: oid(owner),
    });
    await call('post', route + '/archive', admin, {
      expectedVersion: await version(),
      comment: marker,
    }).expect(200);
    for (const [method, url, actor, body] of [
      ['post', route + '/accept', ownerUser],
      ['post', route + '/reject', ownerUser],
      ['put', route, admin, { name: 'changed' }],
      ['delete', route, admin],
      ['put', card, ownerUser, { descr: 'changed' }],
      ['delete', card, ownerUser],
      ['post', '/therapy-sessions/me', ownerUser, sessionBody],
      [
        'post',
        '/therapy-sessions',
        admin,
        { ...sessionBody, therapyRequest: request },
      ],
      ['put', '/therapy-sessions/' + legacy, admin, { therapyRequest: null }],
      [
        'put',
        '/therapy-sessions/' + session._id,
        admin,
        { therapyRequest: null },
      ],
    ] as const)
      await call(method, url, actor, body).expect(409);
    await call('put', route, admin, { status: 'active' }).expect(400);
    const fixed = (
      await call('put', '/therapy-sessions/' + session._id, admin, {
        descr: 'correction',
      }).expect(200)
    ).body;
    expect(fixed.dateTime).toBe(sessionBody.dateTime);
    const detail = (await call('get', card)).body;
    expect(detail.personHours).toBe(3);
    expect(detail.sessions.map((s) => s._id).sort()).toEqual(
      [session._id, String(legacy)].sort(),
    );
    await call('post', route + '/restore', admin, {
      expectedVersion: await version(),
    }).expect(200);
    const cleared = (
      await call('put', '/therapy-sessions/' + legacy, admin, {
        therapyRequest: null,
      }).expect(200)
    ).body;
    expect(cleared.therapyRequest).toBeNull();
    expect(cleared.dateTime).toBe(sessionBody.dateTime);
    await call('post', '/therapy-sessions', admin, {
      ...sessionBody,
      therapyRequest: request,
    }).expect(201);
  });
  it('allows exact active admission alongside an archived card and denies omitted or inconsistent IDs', async () => {
    const first = await pair();
    await call('post', route + '/archive', admin, {
      expectedVersion: await version(),
    }).expect(200);
    const second = await addManual();
    await call('post', '/therapy-sessions/me', ownerUser, sessionBody).expect(
      409,
    );
    await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: second,
      therapyRequest: request,
    }).expect(409);
    await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: first,
    }).expect(409);
    const ok = (
      await call('post', '/therapy-sessions/me', ownerUser, {
        ...sessionBody,
        clientEntryId: second,
      }).expect(201)
    ).body;
    expect(ok.clientEntryId).toBe(second);
  });
  it('preserves cohort, financial history, workbook cells and both historical and current comment privacy', async () => {
    const prior = await addManual(),
      priorCard = personal + '/' + prior;
    await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: prior,
      duration: 570,
      price: { currency: 'gel', value: 400 },
      commission: { currency: 'gel', value: 200 },
    }).expect(201);
    await call('post', priorCard + '/archive', ownerUser, {
      expectedVersion: await version(priorCard),
    }).expect(200);
    const id = await pair(),
      card = personal + '/' + id;
    await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: id,
    }).expect(201);
    const zero = newId(),
      secondProfile = oid(newId()),
      zeroEntry = manual({ therapyRequest: oid(zero) });
    await records.profiles.insertOne({
      _id: secondProfile,
      user: oid(other),
      clients: [zeroEntry],
    });
    await records.requests.insertMany([
      {
        _id: oid(zero),
        accepted: true,
        clientEntryId: zeroEntry.clientEntryId,
        psychologist: secondProfile,
        name: 'Zero visits',
        createdAt: new Date(),
      },
      {
        _id: oid(newId()),
        accepted: false,
        status: 'archived',
        name: 'Closed',
        createdAt: new Date(),
      },
      {
        _id: oid(newId()),
        accepted: false,
        acceptancePending: true,
        name: 'Unfinished',
        createdAt: new Date(),
      },
    ]);
    const analytics = app.get(TherapyRequestAnalyticsService);
    const messages: unknown[][] = [];
    for (const name of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
      jest.spyOn(Logger.prototype, name).mockImplementation((...args) => {
        messages.push(args);
      });
    async function snapshot() {
      const data = {};
      for (const url of ['filters', 'summary', 'requests', 'lifecycle'])
        data[url] = (
          await call(
            'get',
            '/therapy-request-analytics/' + url,
            accountant,
          ).expect(200)
        ).body;
      const stats = (
        await call(
          'get',
          '/therapy-sessions/statistic/from/1/to/' + Date.now(),
          accountant,
        ).expect(200)
      ).body;
      const mine = (
        await call(
          'get',
          '/therapy-sessions/statistic/psychologist/me/from/1/to/' + Date.now(),
          ownerUser,
        ).expect(200)
      ).body;
      // Populated profiles may expose safe status, but never an archive comment.
      expect(JSON.stringify([data, stats, mine])).not.toContain(marker);
      const buffer = await analytics.exportXlsx({});
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer);
      const sheets = wb.worksheets.map((s) => [s.name, s.getSheetValues()]);
      const financial = stats.map((s) => [
        s.price,
        s.commission,
        s.countAll,
        s.countForPeriod,
      ]);
      const stored = await records.sessions.find({}).toArray();
      expect(JSON.stringify(sheets)).not.toContain(marker);
      return {
        data,
        financial,
        stored,
        sheets,
        hours: (await call('get', card)).body.personHours,
      };
    }
    const publicId = oid(newId());
    await connection.db.collection('people').insertOne({
      _id: publicId,
      fullName: 'Synthetic specialist',
      userId: oid(ownerUser),
      isPublished: true,
    });
    const before = await snapshot();
    expect(before.hours).toBe(10.5);
    expect((await call('get', card)).body.sessions).toHaveLength(1);
    expect((await call('get', priorCard)).body.personHours).toBe(10.5);
    expect(
      before.stored.map((s) => s.commission.value).sort((a, b) => a - b),
    ).toEqual([25, 200]);
    expect(before.data['lifecycle'].requestRowsTotal).toBe(2);
    await call('post', card + '/archive', ownerUser, {
      expectedVersion: await version(card),
      comment: marker,
    }).expect(200);
    expect((await call('get', personal)).body).toHaveLength(0);
    const publicPerson = await http(app.getHttpServer())
      .get('/people/' + publicId)
      .expect(200);
    expect(publicPerson.body.fullName).toBe('Synthetic specialist');
    expect(JSON.stringify(publicPerson.body)).not.toContain(marker);
    const denied = await call('post', route + '/restore', editor, {
      expectedVersion: await version(),
    }).expect(403);
    expect(JSON.stringify(denied.body)).not.toContain(marker);
    const invalid = await call('post', route + '/archive', admin, {
      expectedVersion: 'invalid',
      comment: marker,
    }).expect(400);
    expect(JSON.stringify(invalid.body)).not.toContain(marker);
    expect(await snapshot()).toEqual(before);
    await call('post', route + '/restore', admin, {
      expectedVersion: await version(),
    }).expect(200);
    expect((await call('get', personal)).body).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
    expect(JSON.stringify(messages)).not.toContain(marker);
    await call('get', '/therapy-request-analytics/export', accountant).expect(
      200,
    );
  });
  it.each(['accept', 'reject', 'transfer', 'update', 'delete'])(
    'rechecks a pending archive against a concurrent %s before its database write',
    async (writer) => {
      const v = await version();
      const arrived = barrier(),
        resume = barrier(),
        original = CourseRecords.prototype.checkPending;
      jest
        .spyOn(CourseRecords.prototype, 'checkPending')
        .mockImplementationOnce(async function (row) {
          await original.call(this, row);
          arrived.release();
          await resume.wait;
        });
      const attempt = call('post', route + '/archive', admin, {
        expectedVersion: v,
      }).then((res) => res);
      await arrived.wait;
      try {
        if (writer === 'accept' || writer === 'reject')
          await call('post', route + '/' + writer, admin).expect(201);
        else if (writer === 'delete')
          await call('delete', route, admin).expect(200);
        else if (writer === 'transfer') {
          const next = oid(newId());
          await records.profiles.insertOne({
            _id: next,
            user: oid(other),
            clients: [],
          });
          await call('put', route, admin, {
            psychologist: String(next),
          }).expect(200);
          await call('put', route, admin, { psychologist: owner }).expect(200);
        } else await call('put', route, admin, { name: 'changed' }).expect(200);
      } finally {
        resume.release();
      }
      const refused = await attempt;
      expect(refused.status).toBe(writer === 'delete' ? 404 : 409);
      const row = await records.requests.findOne({ _id: oid(request) });
      if (row) expect(row.history).toBeUndefined();
    },
  );
  it('preserves the first archive if the old pending writers arrive afterwards', async () => {
    await call('post', route + '/archive', admin, {
      expectedVersion: await version(),
    }).expect(200);
    for (const [method, path, body] of [
      ['post', route + '/accept'],
      ['post', route + '/reject'],
      ['put', route, { psychologist: owner }],
      ['put', route, { name: 'changed' }],
      ['delete', route],
    ] as const)
      await call(method, path, admin, body).expect(409);
    const row = await records.requests.findOne({ _id: oid(request) });
    expect(row).toMatchObject({
      status: 'archived',
      accepted: false,
      psychologist: oid(owner),
    });
    expect(row.history).toHaveLength(1);
  });
  it('reports missing targets, raw link corruption and forbidden lifecycle input without a partial transition', async () => {
    const v = await version();
    await call('post', '/therapy-requests/' + newId() + '/archive', admin, {
      expectedVersion: v,
    }).expect(404);
    await call('post', route + '/restore', admin, {
      expectedVersion: v,
      comment: marker,
    }).expect(400);
    await pair();
    const correct = await version();
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { clientEntryId: newId() } },
    );
    const res = await call('post', route + '/archive', admin, {
      expectedVersion: correct,
    }).expect(409);
    expect(res.body.code).toBe('REVERSE_MISMATCH');
    expect((await call('get', route, admin)).body.allowedActions).toEqual([]);
    expect(
      await records.requests.findOne({ _id: oid(request) }),
    ).not.toHaveProperty('history');
  });
  it.each([
    ['admin', 'psychologist'],
    ['editor', 'psychologist'],
    ['accountant', 'psychologist'],
  ])(
    'allows a combined %s role to use its independent personal manual right',
    async (...roles) => {
      const id = await addManual(),
        card = personal + '/' + id;
      await records.users.updateOne(
        { _id: oid(ownerUser) },
        { $set: { roles } },
      );
      await call('post', card + '/archive', ownerUser, {
        expectedVersion: await version(card),
        comment: marker,
      }).expect(200);
      expect((await call('get', card)).body.archive.comment).toBe(marker);
      await call('post', card + '/restore', ownerUser, {
        expectedVersion: await version(card),
      }).expect(200);
    },
  );
  it('keeps a paired account, owner and receipt intact through ordinary edits', async () => {
    await pair();
    const before = await version();
    await call('post', route + '/archive', admin, {
      expectedVersion: before,
    }).expect(200);
    const expectedVersion = await version();
    const first = (
      await call('post', route + '/restore', admin, { expectedVersion }).expect(
        200,
      )
    ).body;
    await call('put', route, admin, { descr: 'corrected' }).expect(200);
    expect(
      (
        await call('post', route + '/restore', admin, {
          expectedVersion,
        }).expect(200)
      ).body,
    ).toEqual(first);
    for (const user of [client, ownerUser])
      await call('delete', '/users/' + user, admin).expect(409);
    await call('delete', '/psychologists/' + owner, admin).expect(409);
  });
  it('addresses a prepared historical mixed-case ID through the personal route and persists its normalized session ID', async () => {
    const id = newId();
    await records.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: manual({ clientEntryId: id.toUpperCase() }) } },
    );
    const card = personal + '/' + id;
    const session = await call('post', '/therapy-sessions/me', ownerUser, {
      ...sessionBody,
      clientEntryId: id,
    }).expect(201);
    expect(session.body.clientEntryId).toBe(id);
    await call('post', card + '/archive', ownerUser, {
      expectedVersion: await version(card),
    }).expect(200);
    expect((await call('get', card)).body.status).toBe('archived');
  });
  it('keeps general, personal, accepted-filter and client counts equal to their authorized arrays at each transition', async () => {
    await pair();
    for (const state of ['open', 'archived', 'restored']) {
      if (state !== 'open')
        await call(
          'post',
          route + (state === 'archived' ? '/archive' : '/restore'),
          ownerUser,
          { expectedVersion: await version() },
        ).expect(200);
      for (const [url, actor] of [
        ['/therapy-requests?accepted=true', admin],
        ['/therapy-requests/psychologist/me?accepted=true', ownerUser],
        [personal + '?', ownerUser],
      ]) {
        for (const archived of [false, true]) {
          const list = await call(
            'get',
            url + (archived ? '&status=archived' : ''),
            actor,
          ).expect(200);
          expect(list.body).toHaveLength(
            (state === 'archived') === archived ? 1 : 0,
          );
          expect(list.headers['x-total-count']).toBe(String(list.body.length));
        }
      }
    }
  });
});
