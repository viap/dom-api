import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Connection } from 'mongoose';
import http from 'supertest';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { CourseOpening } from '@/psychologists/course-opening';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { RequestAcceptance } from '@/therapy-requests/request-acceptance';
import { TestAppModule } from './test-app.module';
import {
  afterWrite,
  barrier,
  databaseUrl,
  ids,
  manual,
  mongoDescribe,
  seed,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe(
  'course acceptance over HTTP with project guards and MongoDB',
  () => {
    let app: INestApplication, records: CourseRecords, connection: Connection;
    const { owner, ownerUser, admin, other, client, request } = ids;
    const path = '/therapy-requests/' + request;
    beforeAll(async () => {
      const module = await Test.createTestingModule({
        imports: [MongooseModule.forRoot(databaseUrl()), TestAppModule],
      }).compile();
      app = module.createNestApplication();
      await app.listen(0, '127.0.0.1');
      connection = app.get(getConnectionToken());
      records = store(connection);
    });
    beforeEach(async () => {
      await seed(records);
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
      if (connection) await connection.dropDatabase();
      if (app) await app.close();
    });
    function call(
      method: 'get' | 'post' | 'put' | 'delete',
      route: string,
      actor = ownerUser,
      body?: object,
    ) {
      const token = app.get(JwtService).sign({ userId: actor });
      const req = http(app.getHttpServer())
        [method](route)
        .set('Authorization', 'Bearer ' + token);
      return body ? req.send(body) : req;
    }
    const accept = (body?: object, actor = ownerUser) =>
      call('post', path + '/accept', actor, body);
    const profile = () => records.profiles.findOne({ _id: oid(owner) });
    const requestRow = () => records.requests.findOne({ _id: oid(request) });
    async function addCards(...cards: ReturnType<typeof manual>[]) {
      await records.profiles.updateOne(
        { _id: oid(owner) },
        { $push: { clients: { $each: cards } } },
      );
    }

    it('refuses a session when unfinished acceptance writes its inferred request during roster lookup', async () => {
      const psychologists = app.get(PsychologistsService);
      const readProfile = psychologists.getById.bind(psychologists);
      const reading = barrier();
      const resumeRead = barrier();
      jest
        .spyOn(psychologists, 'getById')
        .mockImplementationOnce(async (...args) => {
          reading.release();
          await resumeRead.wait;
          return readProfile(...args);
        });
      const session = call('post', '/therapy-sessions/me', ownerUser, {
        client,
        psychologist: owner,
        duration: 60,
        price: { value: 100, currency: 'gel' },
      }).then((result) => result);
      await reading.wait;
      try {
        afterWrite(
          records.profiles,
          (update) => !!update.$push?.clients,
          async () => {
            throw new Error('stopped after writing the entry');
          },
        );
        await expect(
          new RequestAcceptance(records).accept(request, owner),
        ).rejects.toThrow('stopped after writing the entry');
      } finally {
        resumeRead.release();
      }
      const response = await session;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ACCEPTANCE_PENDING');
      expect(await records.sessions.countDocuments()).toBe(0);
    });

    it('bodyless legacy acceptance returns true and subsequent reads retain the same populated IDs', async () => {
      await accept(undefined, other).expect(403);
      await accept({ mode: 'attach' }).expect(400);
      await accept().expect(201, 'true');
      await accept().expect(201, 'true');
      const row = await requestRow();
      const clients = await call('get', '/psychologists/me/clients').expect(
        200,
      );
      expect(clients.body).toHaveLength(1);
      expect(clients.body[0]).toMatchObject({
        clientEntryId: row.clientEntryId,
        user: { _id: client },
        therapyRequest: { _id: request },
      });
      expect((await profile()).clients[0].therapyRequest).toEqual(oid(request));
    });

    describe('ordinary requests with Telegram contacts', () => {
      const colleague = newId();
      const login = { network: 'telegram', username: 'synthetic_client' };
      const confirmed = { ...login, id: '101' };
      const renamed = { ...confirmed, username: 'renamed_client' };
      const different = { ...login, id: '202' };
      const phone = { network: 'phone', username: 'other', id: '202' };
      const colleagueProfile = () =>
        records.profiles.findOne({ _id: oid(colleague) });
      const card = (entry: string, actor: string) =>
        call('get', '/psychologists/me/clients/' + entry, actor).expect(200);

      beforeEach(async () => {
        await records.users.updateOne(
          { _id: oid(client) },
          { $set: { telegramId: '101', contacts: [login] } },
        );
        await records.profiles.insertOne({
          _id: oid(colleague),
          user: oid(other),
          clients: [],
        });
        await records.requests.updateOne(
          { _id: oid(request) },
          { $set: { contacts: [confirmed] } },
        );
        await accept().expect(201, 'true');
        const first = await requestRow();
        expect(first.acceptance.userId).toBe(client);
        await records.sessions.insertOne({
          psychologist: oid(owner),
          client: oid(client),
          clientEntryId: first.clientEntryId,
          therapyRequest: oid(request),
          duration: 60,
          dateTime: Date.UTC(2025, 0, 1),
        });
      });

      async function submit(
        psychologist: string,
        contacts: object[],
        user?: string,
        stored = false,
      ) {
        const data = {
          name: 'Synthetic applicant',
          descr: 'Synthetic',
          contacts,
        };
        if (stored) {
          const row = await records.requests.insertOne({
            ...data,
            psychologist: oid(psychologist),
            user: oid(user),
            createdAt: new Date('2025-01-01'),
            accepted: false,
          });
          return String(row.insertedId);
        }
        const result = await call('post', '/therapy-requests', admin, {
          ...data,
          psychologist,
          user,
        }).expect(201);
        return result.body._id as string;
      }

      it.each([
        {
          label: 'old staff link, different login',
          user: admin,
          contacts: [login],
        },
        {
          label: 'old staff link, same login',
          user: admin,
          contacts: [login],
          staffMatch: true,
        },
        {
          label: 'no matches',
          contacts: [{ ...login, username: 'unused_login' }],
        },
        { label: 'contact only', contacts: [login] },
        { label: 'multiple matches', contacts: [login], staffMatch: true },
        { label: 'ID without link', contacts: [confirmed] },
        {
          label: 'no permanent ID',
          user: admin,
          contacts: [confirmed],
          staffMatch: true,
        },
        {
          label: 'empty ID',
          user: admin,
          contacts: [{ ...login, id: '' }],
          staffMatch: true,
        },
        { label: 'wrong ID', user: client, contacts: [different] },
        {
          label: 'conflicting IDs',
          user: client,
          contacts: [confirmed, different],
        },
        {
          label: 'reversed conflicting IDs',
          user: client,
          contacts: [different, confirmed],
        },
        {
          label: 'ID only on another network',
          user: client,
          contacts: [login, { ...phone, id: '101' }],
        },
      ])(
        'isolates $label and reuses only its own saved IDs',
        async ({ user, contacts, staffMatch }) => {
          await records.users.updateOne(
            { _id: oid(admin) },
            {
              $set: {
                contacts: [
                  staffMatch ? login : { ...login, username: 'staff' },
                ],
              },
            },
          );
          const cards = [manual(), manual({ user: oid(admin) })];
          await records.profiles.updateOne(
            { _id: oid(colleague) },
            { $set: { clients: cards } },
          );
          const id = await submit(colleague, contacts, user, user === admin);
          const read = () => records.requests.findOne({ _id: oid(id) });
          const before = await read();
          const first = await requestRow();
          const original = await profile();
          const previousUsers = await records.users.distinct('_id');
          const route = '/therapy-requests/' + id + '/accept';
          await call('post', route, other).expect(201, 'true');
          const saved = await read();
          const retained = { ...before };
          for (const field of [
            'assignedAt',
            'reminders',
            'waitingForClientAt',
          ]) {
            delete retained[field];
            expect(saved).not.toHaveProperty(field);
          }
          expect(saved).toMatchObject({
            ...retained,
            updatedAt: expect.any(Date),
            accepted: true,
            acceptancePending: false,
            acceptance: { newUser: true, entryId: saved.clientEntryId },
          });
          const fresh = oid(saved.acceptance.userId);
          expect(previousUsers).not.toContainEqual(fresh);
          const created = await records.users.findOne({ _id: fresh });
          expect(created).toMatchObject({ name: before.name });
          expect(created).not.toHaveProperty('telegramId');
          const entries = [
            ...cards,
            expect.objectContaining({
              user: fresh,
              clientEntryId: saved.clientEntryId,
              therapyRequest: oid(id),
            }),
          ];
          expect((await colleagueProfile()).clients).toEqual(entries);
          expect(await records.users.countDocuments()).toBe(5);
          await call('post', route, other).expect(201, 'true');
          expect(await read()).toEqual(saved);
          expect((await colleagueProfile()).clients).toEqual(entries);
          expect(await records.users.countDocuments()).toBe(5);
          expect(await profile()).toEqual(original);
          expect(await requestRow()).toEqual(first);
        },
      );

      const verified = [
        { label: 'same login', contacts: [confirmed] },
        { label: 'new login', contacts: [renamed] },
        { label: 'login first', contacts: [login, renamed] },
        { label: 'ID first', contacts: [renamed, login] },
        { label: 'repeated ID', contacts: [renamed, confirmed] },
        { label: 'unrelated ID', contacts: [phone, renamed] },
        { label: 'no Telegram', contacts: [phone] },
      ];

      describe.each([true, false])('stored request=%s', (stored) => {
        it.each(verified)(
          'keeps the same user with another psychologist: $label',
          async ({ contacts }) => {
            const id = await submit(colleague, contacts, client, stored);
            await call(
              'post',
              '/therapy-requests/' + id + '/accept',
              other,
            ).expect(201, 'true');
            const saved = await records.requests.findOne({ _id: oid(id) });
            expect(saved.acceptance).toMatchObject({
              userId: client,
              newUser: false,
            });
            expect((await colleagueProfile()).clients).toEqual([
              expect.objectContaining({
                user: oid(client),
                clientEntryId: saved.clientEntryId,
                therapyRequest: oid(id),
              }),
            ]);
            expect(await records.users.countDocuments()).toBe(4);
            expect((await card(saved.clientEntryId, other)).body).toMatchObject(
              {
                personHours: 0,
                sessions: [],
              },
            );
            await call('post', '/therapy-sessions/me', other, {
              psychologist: colleague,
              client,
              clientEntryId: saved.clientEntryId,
              therapyRequest: id,
              duration: 90,
              price: { value: 100, currency: 'gel' },
            }).expect(201);
            expect((await card(saved.clientEntryId, other)).body).toMatchObject(
              {
                personHours: 1.5,
                sessions: [{ duration: 90 }],
              },
            );
            expect(
              (await card((await requestRow()).clientEntryId, ownerUser)).body,
            ).toMatchObject({
              personHours: 1,
              sessions: [{ duration: 60 }],
            });
          },
        );

        it.each(verified)(
          'keeps ACTIVE_COURSE with the same psychologist: $label',
          async ({ contacts }) => {
            const id = await submit(owner, contacts, client, stored);
            const snapshot = () =>
              Promise.all([
                profile(),
                requestRow(),
                records.requests.findOne({ _id: oid(id) }),
                records.users.countDocuments(),
              ]);
            const before = await snapshot();
            const response = await call(
              'post',
              '/therapy-requests/' + id + '/accept',
            ).expect(409);
            expect(response.body.code).toBe('ACTIVE_COURSE');
            expect(await snapshot()).toEqual(before);
          },
        );
      });

      it('opens a new entry for the confirmed client after archiving the first course', async () => {
        const first = await requestRow();
        const { expectedVersion } = (await call('get', path).expect(200)).body;
        await call('post', path + '/archive', ownerUser, {
          expectedVersion,
        }).expect(200);
        const id = await submit(owner, [renamed], client);
        await call('post', '/therapy-requests/' + id + '/accept').expect(
          201,
          'true',
        );
        const saved = await records.requests.findOne({ _id: oid(id) });
        expect(saved.clientEntryId).not.toBe(first.clientEntryId);
        expect(saved.acceptance).toMatchObject({
          newUser: false,
          userId: client,
        });
        expect((await card(first.clientEntryId, ownerUser)).body).toMatchObject(
          {
            status: 'archived',
            sessions: [{ duration: 60 }],
            personHours: 1,
          },
        );
        expect((await card(saved.clientEntryId, ownerUser)).body).toMatchObject(
          {
            status: 'active',
            sessions: [],
            personHours: 1,
          },
        );
      });

      it('still offers a manual entry for a confirmed ID after a rename', async () => {
        const entry = manual();
        await records.profiles.updateOne(
          { _id: oid(colleague) },
          { $push: { clients: entry } },
        );
        const id = await submit(colleague, [renamed], client);
        const response = await call(
          'post',
          '/therapy-requests/' + id + '/accept',
          other,
        ).expect(409);
        expect(response.body).toMatchObject({
          code: 'CHOICE_REQUIRED',
          clientEntryIds: [entry.clientEntryId],
          modes: ['attach', 'separate'],
        });
      });
    });

    it('distinguishes a missing accepted flag in the bot admin and personal queues', async () => {
      const legacy = newId();
      const data = {
        name: 'Synthetic applicant',
        contacts: [{ network: 'telegram', username: 'same_login' }],
        createdAt: new Date(),
      };
      await records.requests.replaceOne(
        { _id: oid(request) },
        { ...data, accepted: false },
      );
      await records.requests.insertOne({ _id: oid(legacy), ...data });
      const previous = process.env.BOT_CLIENT_NAME;
      const clientName = 'synthetic-telegram-client';
      process.env.BOT_CLIENT_NAME = clientName;
      try {
        const token = app
          .get(JwtService)
          .sign({ authMethod: 'telegram', userId: admin, clientName });
        const queue = await http(app.getHttpServer())
          .get('/therapy-requests?accepted=false')
          .set('Authorization', 'Bearer ' + token)
          .expect(200);
        expect(queue.body.map((row) => row._id).sort()).toEqual(
          [request, legacy].sort(),
        );
      } finally {
        if (previous === undefined) delete process.env.BOT_CLIENT_NAME;
        else process.env.BOT_CLIENT_NAME = previous;
      }
      for (const id of [request, legacy])
        await call('put', '/therapy-requests/' + id, admin, {
          psychologist: owner,
        }).expect(200);
      const personal = await call(
        'get',
        '/therapy-requests/psychologist/me?accepted=false',
      ).expect(200);
      expect(personal.body.map((row) => row._id)).toEqual([request]);
      for (const id of [personal.body[0]._id, legacy]) {
        const route = '/therapy-requests/' + id;
        expect((await call('get', route).expect(200)).body._id).toBe(id);
        await call('post', route + '/accept').expect(201, 'true');
      }
      const entries = (await profile()).clients;
      expect(entries.map((entry) => String(entry.therapyRequest))).toEqual([
        request,
        legacy,
      ]);
      expect(new Set(entries.map((entry) => String(entry.user))).size).toBe(2);
      expect(new Set(entries.map((entry) => entry.clientEntryId)).size).toBe(2);
      expect(await records.users.countDocuments()).toBe(6);
    });

    it.each(['attach', 'separate'])(
      'preserves history and commits exactly the selected %s decision',
      async (mode) => {
        const first = manual(),
          second = manual({ history: [{ action: 'restore', serial: 1 }] });
        const foreign = manual();
        await records.profiles.insertOne({
          _id: oid(newId()),
          user: oid(other),
          clients: [foreign],
        });
        await addCards(first, second);
        const session = {
          client: oid(client),
          psychologist: oid(owner),
          clientEntryId: second.clientEntryId,
          commission: { value: 25 },
        };
        const past = (await records.sessions.insertOne(session)).insertedId;
        const prompt = await accept().expect(409);
        expect(prompt.body).toMatchObject({
          code: 'CHOICE_REQUIRED',
          clientEntryIds: [first.clientEntryId, second.clientEntryId],
        });
        expect(await requestRow()).not.toHaveProperty('acceptance');
        const choice = {
          mode,
          expectedVersion: prompt.body.expectedVersion,
          ...(mode === 'attach' ? { clientEntryId: second.clientEntryId } : {}),
        };
        await accept({
          ...choice,
          mode: 'separate',
          clientEntryId: second.clientEntryId,
        }).expect(400);
        const wrong =
          mode === 'attach'
            ? { ...choice, clientEntryId: first.clientEntryId }
            : { ...choice, mode: 'attach', clientEntryId: first.clientEntryId };
        const held = barrier(),
          proceed = barrier();
        const original = CourseOpening.prototype.reserve;
        jest
          .spyOn(CourseOpening.prototype, 'reserve')
          .mockImplementationOnce(async function (version, id) {
            const secured = await original.call(this, version, id);
            held.release();
            await proceed.wait;
            return secured;
          });
        const winner = accept(choice)
          .expect(201, 'true')
          .then((r) => r);
        await held.wait;
        try {
          expect((await accept(wrong).expect(409)).body.code).toBe(
            'CHOICE_CONFLICT',
          );
        } finally {
          proceed.release();
        }
        await winner;
        await accept(choice).expect(201, 'true');
        const entries = (await profile()).clients;
        expect(entries[0]).toEqual(first);
        if (mode === 'attach') {
          expect(entries).toHaveLength(2);
          expect(entries[1]).toEqual({
            ...second,
            therapyRequest: oid(request),
            revision: 1,
          });
        } else {
          expect(entries).toHaveLength(3);
          expect(entries[1]).toEqual(second);
          expect(entries[2].clientEntryId).not.toBe(second.clientEntryId);
        }
        expect(await records.sessions.findOne({ _id: past })).toEqual({
          ...session,
          _id: past,
        });
        expect(
          (await records.profiles.findOne({ user: oid(other) })).clients,
        ).toEqual([foreign]);
        await accept(wrong).expect(409);
      },
    );

    it('rejects stale roster and reassignment away and back', async () => {
      const card = manual();
      await addCards(card);
      const prompt = await accept().expect(409);
      const choice = {
        mode: 'attach',
        clientEntryId: card.clientEntryId,
        expectedVersion: prompt.body.expectedVersion,
      };
      await call('put', '/psychologists/me/edit-client/' + client, ownerUser, {
        descr: 'updated',
      }).expect(200);
      expect((await accept(choice).expect(409)).body.code).toBe('CHOICE_STALE');
      choice.expectedVersion = (
        await accept().expect(409)
      ).body.expectedVersion;
      const second = oid(newId());
      await records.profiles.insertOne({
        _id: second,
        user: oid(other),
        clients: [],
      });
      await call('put', path, admin, { psychologist: String(second) }).expect(
        200,
      );
      await accept(choice).expect(403);
      await call('put', path, admin, { psychologist: owner }).expect(200);
      expect((await accept(choice).expect(409)).body.code).toBe('CHOICE_STALE');
      expect(await requestRow()).not.toHaveProperty('acceptance');
    });

    it('considers the linked request status, conflicts with an active pair and opens after archive', async () => {
      const original = oid(newId()),
        card = manual({ therapyRequest: original });
      await addCards(card);
      await records.requests.insertOne({
        _id: original,
        psychologist: oid(owner),
        user: oid(other),
        accepted: true,
        clientEntryId: card.clientEntryId,
      });
      expect((await accept().expect(409)).body.code).toBe('ACTIVE_COURSE');
      await records.requests.updateOne(
        { _id: original },
        { $set: { status: 'archived' } },
      );
      await accept().expect(201, 'true');
      expect((await profile()).clients[0]).toEqual(card);
      expect((await requestRow()).clientEntryId).not.toBe(card.clientEntryId);
    });

    it('blocks course mutations after the entry write, exposes progress and keeps KPI unchanged until completion', async () => {
      afterWrite(
        records.profiles,
        (u) => !!u.$push?.clients,
        async () => {
          throw new Error('stop after entry');
        },
      );
      await expect(
        new RequestAcceptance(records).accept(request, owner),
      ).rejects.toThrow('stop after entry');
      const row = await requestRow();
      expect(row).toMatchObject({ accepted: false, acceptancePending: true });
      expect(
        (
          await call(
            'get',
            '/therapy-requests/psychologist/me?accepted=false',
          ).expect(200)
        ).body[0],
      ).toMatchObject({ acceptancePending: true });
      expect(
        (await call('get', '/psychologists/me/clients').expect(200)).body[0],
      ).toMatchObject({ acceptancePending: true });
      const session = {
        client,
        psychologist: owner,
        duration: 60,
        price: { value: 100, currency: 'gel' },
      };
      await call('post', '/therapy-sessions/me', ownerUser, session).expect(
        409,
      );
      await call('post', '/therapy-sessions', admin, {
        ...session,
        therapyRequest: request,
      }).expect(409);
      await call('post', path + '/reject').expect(409);
      await call('put', path, admin, { psychologist: owner }).expect(409);
      await call('delete', path, admin).expect(409);
      await call('put', '/psychologists/me/edit-client/' + client, ownerUser, {
        descr: 'changed',
      }).expect(409);
      await call('delete', '/psychologists/me/delete-client/' + client).expect(
        409,
      );
      await call('delete', '/psychologists/' + owner, admin).expect(409);
      await call('delete', '/users/' + client.toUpperCase(), admin).expect(409);
      await call(
        'post',
        '/psychologists/' +
          owner.toUpperCase() +
          '/add-client/' +
          client.toUpperCase(),
        admin,
      ).expect(409);
      await call('post', '/therapy-sessions/me', ownerUser, {
        ...session,
        client: client.toUpperCase(),
      }).expect(409);
      await call(
        'post',
        '/psychologists/' + owner + '/add-client/' + client,
        admin,
      ).expect(409);
      const lifecycle = () =>
        call('get', '/therapy-request-analytics/lifecycle', admin).expect(200);
      expect((await lifecycle()).body.requestRowsTotal).toBe(0);
      await accept().expect(201, 'true');
      expect((await lifecycle()).body.requestRowsTotal).toBe(1);
      expect(await records.sessions.countDocuments()).toBe(0);
    });

    it('routes both manual add endpoints through durable entry admission', async () => {
      await call(
        'post',
        '/psychologists/' + owner + '/add-client/' + client,
        admin,
      ).expect(201, 'true');
      await call(
        'post',
        '/psychologists/' + owner + '/add-client/' + client,
        admin,
      ).expect(201, 'true');
      await call('post', '/psychologists/me/add-new-client', ownerUser, {
        name: 'Synthetic manual',
      }).expect(201, 'true');
      const cards = (await profile()).clients;
      expect(cards).toHaveLength(2);
      expect(new Set(cards.map((c) => c.clientEntryId)).size).toBe(2);
      for (const card of cards) expect(card.clientEntryId).toHaveLength(24);
    });

    it('replays an acknowledged new-account command after the HTTP response was lost', async () => {
      const command = { name: 'Synthetic redelivery', operationId: newId() };
      for (let i = 0; i < 2; i++)
        await call(
          'post',
          '/psychologists/me/add-new-client',
          ownerUser,
          command,
        ).expect(201, 'true');
      await call('post', '/psychologists/me/add-new-client', ownerUser, {
        ...command,
        name: 'Different input',
      }).expect(409);
      expect((await profile()).clients).toHaveLength(1);
      expect(await records.users.countDocuments()).toBe(5);
    });

    it('replays the same in-flight decision from another HTTP call without duplicating the pair', async () => {
      await records.requests.updateOne(
        { _id: oid(request) },
        { $unset: { user: '' } },
      );
      const held = barrier(),
        proceed = barrier();
      const original = CourseOpening.prototype.reserve;
      jest
        .spyOn(CourseOpening.prototype, 'reserve')
        .mockImplementationOnce(async function (version, id) {
          const result = await original.call(this, version, id);
          held.release();
          await proceed.wait;
          return result;
        });
      const first = accept()
        .expect(201, 'true')
        .then((r) => r);
      await held.wait;
      try {
        await accept().expect(201, 'true');
      } finally {
        proceed.release();
      }
      await first;
      expect(await records.users.countDocuments()).toBe(5);
      expect((await profile()).clients).toHaveLength(1);
    });

    it('legacy edit and delete refuse ambiguous user IDs and still permit one manual entry', async () => {
      const a = manual(),
        b = manual();
      await addCards(a, b);
      await call('put', '/psychologists/me/edit-client/' + client, ownerUser, {
        descr: 'new',
      }).expect(409);
      await call('delete', '/psychologists/me/delete-client/' + client).expect(
        409,
      );
      expect((await profile()).clients).toEqual([a, b]);
      await records.profiles.updateOne(
        { _id: oid(owner) },
        { $pull: { clients: { clientEntryId: b.clientEntryId } } },
      );
      await call('put', '/psychologists/me/edit-client/' + client, ownerUser, {
        descr: 'new',
      }).expect(200, 'true');
      await call('delete', '/psychologists/me/delete-client/' + client).expect(
        200,
        'true',
      );
      expect((await profile()).clients).toEqual([]);
    });

    it.each([
      'missing request',
      'duplicate link',
      'wrong owner',
      'wrong reverse',
      'missing user',
      'malformed user',
      'missing profile',
      'pending session',
    ])('rejects %s before creating a dependent record', async (defect) => {
      const initialUsers = await records.users.countDocuments();
      let expected: string;
      const card = manual({ therapyRequest: oid(request) });
      if (defect === 'missing request') {
        await addCards(manual({ therapyRequest: oid(newId()) }));
        expected = 'REQUEST_MISSING';
      } else if (defect === 'missing profile') {
        await records.requests.updateOne(
          { _id: oid(request) },
          { $set: { psychologist: oid(newId()) } },
        );
        expected = 'OWNER_MISSING';
      } else if (defect === 'missing user' || defect === 'malformed user') {
        await records.requests.updateOne(
          { _id: oid(request) },
          {
            $set: { user: defect === 'missing user' ? oid(newId()) : 'broken' },
          },
        );
        expected = 'CLIENT_USER_MISSING';
      } else if (defect === 'pending session') {
        await records.sessions.insertOne({ therapyRequest: oid(request) });
        expected = 'PENDING_HAS_LINK';
      } else {
        await records.requests.updateOne(
          { _id: oid(request) },
          { $set: { accepted: true, clientEntryId: card.clientEntryId } },
        );
        if (defect === 'duplicate link') {
          await addCards(card, manual({ therapyRequest: oid(request) }));
          expected = 'MULTIPLE_REQUEST_LINKS';
        } else if (defect === 'wrong owner') {
          await records.profiles.insertOne({
            _id: oid(newId()),
            user: oid(other),
            clients: [card],
          });
          expected = 'OWNER_MISMATCH';
        } else {
          await addCards(card);
          await records.requests.updateOne(
            { _id: oid(request) },
            { $set: { clientEntryId: newId() } },
          );
          expected = 'REVERSE_MISMATCH';
        }
      }
      const before = await profile(),
        beforeRequest = await requestRow();
      expect((await accept(undefined, admin).expect(409)).body).toMatchObject({
        code: expected,
        targetId: request,
      });
      expect(await profile()).toEqual(before);
      expect(await requestRow()).toEqual(beforeRequest);
      expect(await records.users.countDocuments()).toBe(initialUsers);
    });

    it('protects the saved decision before entry creation and reports how to resume after success before unlock', async () => {
      const card = manual();
      await addCards(card);
      const choice = {
        mode: 'attach',
        clientEntryId: card.clientEntryId,
        expectedVersion: (await accept().expect(409)).body.expectedVersion,
      };
      const stop = async () => {
        throw new Error('lost acknowledgement');
      };
      afterWrite(records.requests, (u) => !!u.$set?.acceptance, stop);
      await expect(
        new RequestAcceptance(records).accept(request, owner, {
          ...choice,
          mode: 'attach',
        }),
      ).rejects.toThrow('lost acknowledgement');
      expect((await profile()).clients).toEqual([card]);
      expect(
        (await call('get', '/psychologists/me/clients').expect(200)).body[0]
          .acceptancePending,
      ).toBe(true);
      await call(
        'put',
        '/therapy-request-analytics/requests/' + request,
        admin,
        { analyticsReviewRequired: false },
      ).expect(409);
      await call('delete', '/psychologists/' + owner, admin).expect(409);
      await call('delete', '/users/' + ownerUser, admin).expect(409);
      await call('delete', '/psychologists/me/delete-client/' + client).expect(
        409,
      );
      afterWrite(records.requests, (u) => u.$set?.accepted === true, stop);
      await expect(
        new RequestAcceptance(records).accept(request, owner),
      ).rejects.toThrow('lost acknowledgement');
      const busy = await call(
        'post',
        '/psychologists/' + owner + '/add-client/' + client,
        admin,
      ).expect(409);
      expect(busy.body).toMatchObject({
        code: 'OPENING_BUSY',
        resumeRequestId: request,
      });
      await accept(choice).expect(201, 'true');
      await call(
        'post',
        '/psychologists/' + owner + '/add-client/' + client,
        admin,
      ).expect(201, 'true');
    });

    it('blocks ambiguous session admission while allowing an explicit independent confirmed course', async () => {
      const original = oid(newId()),
        linked = manual({ therapyRequest: original }),
        plain = manual();
      await addCards(linked, plain);
      await records.requests.insertOne({
        _id: original,
        psychologist: oid(owner),
        user: oid(other),
        accepted: true,
        clientEntryId: linked.clientEntryId,
      });
      const expectedVersion = (await accept().expect(409)).body.expectedVersion;
      afterWrite(
        records.profiles,
        (u) => !!u.$push?.clients,
        async () => {
          throw new Error('interrupted');
        },
      );
      await expect(
        new RequestAcceptance(records).accept(request, owner, {
          mode: 'separate',
          expectedVersion,
        }),
      ).rejects.toThrow('interrupted');
      const session = {
        client,
        psychologist: owner,
        duration: 60,
        price: { value: 90, currency: 'gel' },
      };
      await call('post', '/therapy-sessions/me', ownerUser, session).expect(
        409,
      );
      await call('post', '/therapy-sessions', admin, {
        ...session,
        therapyRequest: String(original),
      }).expect(201);
      expect((await records.sessions.findOne({})).therapyRequest).toEqual(
        original,
      );
      await accept().expect(201, 'true');
      await call('post', '/therapy-sessions/me', ownerUser, session).expect(
        409,
      );
      expect(await records.sessions.countDocuments()).toBe(1);
    });

    it.each(['archive', 'link'])(
      'invalidates the displayed choice if a manual card changes by %s',
      async (change) => {
        const card = manual();
        await addCards(card);
        const expectedVersion = (await accept().expect(409)).body
          .expectedVersion;
        if (change === 'archive') {
          await records.profiles.updateOne(
            { _id: oid(owner) },
            { $set: { 'clients.0.status': 'archived' } },
          );
        } else {
          const previous = oid(newId());
          await records.requests.insertOne({
            _id: previous,
            psychologist: oid(owner),
            accepted: true,
            clientEntryId: card.clientEntryId,
          });
          await records.profiles.updateOne(
            { _id: oid(owner) },
            { $set: { 'clients.0.therapyRequest': previous } },
          );
        }
        expect(
          (
            await accept({
              mode: 'attach',
              clientEntryId: card.clientEntryId,
              expectedVersion,
            }).expect(409)
          ).body.code,
        ).toBe('CHOICE_STALE');
        expect(await requestRow()).not.toHaveProperty('acceptance');
      },
    );
  },
);
