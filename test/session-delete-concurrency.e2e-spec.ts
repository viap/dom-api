import { Connection } from 'mongoose';
import { SessionAdmission } from '@/psychologists/session-admission';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import {
  Psychologist,
  psychologistSchema,
} from '@/psychologists/schemas/psychologist.schema';
import { CourseArchive } from '@/psychologists/course-archive';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { Role } from '@/roles/enums/roles.enum';
import { TherapySessionsService } from '@/therapy-sessions/therapy-sessions.service';
import {
  barrier,
  connect,
  databaseUrl,
  ids,
  manual,
  mongoDescribe,
  seed,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe(
  'manual session admission and physical deletion on standalone MongoDB',
  () => {
    const { owner, client, ownerUser } = ids;
    let a: Connection,
      b: Connection,
      r: CourseRecords,
      second: CourseRecords,
      card: ReturnType<typeof manual>,
      profiles: PsychologistsService;
    const profile = () => r.profiles.findOne({ _id: oid(owner) });
    const session = (insert: (data: any) => Promise<unknown>) =>
      new TherapySessionsService(
        {
          create: async ([data], opts) => {
            expect(opts).toMatchObject({ w: 'majority', j: true });
            return [await insert(data)];
          },
        } as never,
        { db: { db: a.db } } as never,
        { getById: profile } as never,
        { getById: async () => ({ _id: oid(client) }) } as never,
      );
    const create = (s: TherapySessionsService) =>
      s.createFor(owner, {
        client,
        clientEntryId: card.clientEntryId,
        duration: 50,
      } as never);
    const remove = (mode: string) =>
      mode === 'profile'
        ? profiles.delete(owner)
        : mode === 'entry'
        ? profiles.mutateEntry(owner, card.clientEntryId)
        : profiles.deleteClient(owner, client);
    beforeAll(async () => {
      const url = databaseUrl();
      a = await connect(url);
      b = await connect(url);
    });
    beforeEach(async () => {
      r = store(a);
      second = store(b);
      await seed(r);
      card = manual({ clientEntryId: newId().toUpperCase() });
      await r.profiles.updateOne(
        { _id: oid(owner) },
        { $push: { clients: card } },
      );
      const model =
        b.models.Psychologist ??
        b.model(Psychologist.name, psychologistSchema, 'psychologists');
      profiles = new PsychologistsService(model, {
        getById: async () => null,
      } as never);
      jest.spyOn(profiles as any, 'records').mockReturnValue(second);
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
      await a.dropDatabase();
      await Promise.all([a.close(), b.close()]);
    });
    it.each(['entry', 'legacy', 'profile'])(
      'delete-first via %s prevents registration and insert',
      async (mode) => {
        expect(await remove(mode)).toBe(true);
        await expect(
          create(session((data) => r.sessions.insertOne(data))),
        ).rejects.toThrow();
        expect(await r.sessions.countDocuments()).toBe(0);
      },
    );
    it.each(['entry', 'legacy', 'profile'])(
      'admission-first blocks %s during insert and after release',
      async (mode) => {
        const pause = barrier(),
          go = barrier();
        const started = create(
          session(async (data) => {
            pause.release();
            await go.wait;
            return r.sessions.insertOne(data);
          }),
        );
        await pause.wait;
        try {
          expect((await profile()).sessionAdmissions).toHaveLength(1);
          const visible = await b.models.Psychologist.findById(
            oid(owner),
          ).lean();
          expect(visible).not.toHaveProperty('sessionAdmissions');
          expect(visible).not.toHaveProperty('deletionGeneration');
          await expect(remove(mode)).rejects.toThrow();
        } finally {
          go.release();
        }
        await started;
        expect((await profile()).sessionAdmissions).toEqual([]);
        await expect(remove(mode)).rejects.toThrow();
        expect(await r.sessions.countDocuments()).toBe(1);
      },
    );
    it.each(['entry', 'legacy', 'profile'])(
      'generation rejects %s ABA after the saved-session read',
      async (mode) => {
        const at = barrier(),
          go = barrier(),
          original = second.sessions.findOne.bind(second.sessions);
        jest.spyOn(second.sessions, 'findOne').mockImplementationOnce((async (
          ...args
        ) => {
          const before = await original(...args);
          at.release();
          await go.wait;
          return before;
        }) as any);
        const deleting = remove(mode);
        await at.wait;
        try {
          await create(session((data) => r.sessions.insertOne(data)));
        } finally {
          go.release();
        }
        await expect(deleting).rejects.toThrow();
        expect((await profile()).clients).toHaveLength(1);
      },
    );
    it.each([true, false])(
      'unknown insert acknowledgement retains protection, confirmed insert %s',
      async (landed) => {
        const s = session(async (data) => {
          if (landed) await r.sessions.insertOne(data);
          throw Error('unknown insert');
        });
        await expect(create(s)).rejects.toThrow('unknown insert');
        const p = await profile();
        expect(p.sessionAdmissions).toHaveLength(landed ? 0 : 1);
        await expect(remove('profile')).rejects.toThrow();
      },
    );
    it('release is scoped to an exact marker and independent admissions coexist', async () => {
      const one = new SessionAdmission(r, owner, client),
        two = new SessionAdmission(second, owner, client);
      await Promise.all([
        one.register(card.clientEntryId),
        two.register(card.clientEntryId),
      ]);
      const foreign = new SessionAdmission(r, owner, client);
      Object.assign(foreign, {
        marker: {
          ...(await profile()).sessionAdmissions[0],
          id: foreign.id.toHexString(),
        },
      });
      await foreign.release();
      expect((await profile()).sessionAdmissions).toHaveLength(2);
      await one.release();
      expect((await profile()).sessionAdmissions.map((m) => m.id)).toEqual([
        String(two.id),
      ]);
      await expect(remove('profile')).rejects.toThrow();
      await two.release();
      expect(await remove('entry')).toBe(true);
    });
    it('final admission cancelled by archive releases only its own pin', async () => {
      const actor = { owner, userId: ownerUser, roles: [Role.Psychologist] },
        address = { owner, entryId: card.clientEntryId },
        arc = new CourseArchive(second);
      const expectedVersion = (await arc.detail(address, actor))
        .expectedVersion;
      const register = SessionAdmission.prototype.register;
      jest
        .spyOn(SessionAdmission.prototype, 'register')
        .mockImplementationOnce(async function (id) {
          await register.call(this, id);
          await arc.transition(address, actor, 'archive', { expectedVersion });
        });
      await expect(
        create(session((d) => r.sessions.insertOne(d))),
      ).rejects.toMatchObject({ response: { code: 'COURSE_ARCHIVED' } });
      expect((await profile()).sessionAdmissions).toEqual([]);
      expect(await r.sessions.countDocuments()).toBe(0);
    });
    it('keeps manual admission across archive without invalidating the archive version', async () => {
      const addr = { owner, entryId: card.clientEntryId },
        actor = { owner, userId: ownerUser, roles: [Role.Psychologist] },
        arc = new CourseArchive(second);
      const expectedVersion = (await arc.detail(addr, actor)).expectedVersion;
      await create(
        session(async (d) => {
          await arc.transition(addr, actor, 'archive', { expectedVersion });
          return r.sessions.insertOne(d);
        }),
      );
      await expect(
        create(session((d) => r.sessions.insertOne(d))),
      ).rejects.toMatchObject({ response: { code: 'COURSE_ARCHIVED' } });
      expect(await r.sessions.countDocuments()).toBe(1);
    });
    it.each(['entry', 'profile'])(
      'qualifying mixed BSON legacy references protect %s',
      async (mode) => {
        await r.sessions.insertOne({
          psychologist: owner.toUpperCase(),
          client: client.toUpperCase(),
        });
        await expect(remove(mode)).rejects.toThrow();
      },
    );
  },
);
