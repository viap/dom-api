import { Connection } from 'mongoose';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { CourseOpening } from '@/psychologists/course-opening';
import { newId, oid } from '@/psychologists/course-records';
import { User, userSchema } from '@/users/schemas/user.schema';
import { UsersService } from '@/users/users.service';
import {
  afterWrite,
  barrier,
  connect,
  databaseUrl,
  ids,
  mongoDescribe,
  seed,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe('manual course/account deletion', () => {
  let a: Connection, b: Connection;
  const { owner, ownerUser, client } = ids;
  beforeAll(async () => {
    const url = databaseUrl();
    a = await connect(url);
    b = await connect(url);
  });
  beforeEach(async () => seed(store(a)));
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await a.dropDatabase();
    await Promise.all([a.close(), b.close()]);
  });
  const users = () =>
    new UsersService(b.models.User ?? b.model(User.name, userSchema, 'users'));
  const open = () => new CourseOpening(store(a), owner, client);
  it.each([client, ownerUser])(
    'deletion wins before manual reservation for account %s',
    async (id) => {
      expect(await users().remove(id)).toBeTruthy();
      await expect(open().addManual('', true)).rejects.toThrow();
      expect((await open().profile()).clients).toHaveLength(0);
    },
  );
  it.each(['intent', 'owner bump', 'client bump', 'publication'])(
    'protects both accounts at durable %s and resumes without duplicate',
    async (step) => {
      const o = open(),
        hold = barrier(),
        resume = barrier();
      const trigger = async () => {
        hold.release();
        await resume.wait;
        throw Error('interrupted');
      };
      if (step === 'intent' || step === 'publication')
        afterWrite(
          o.records.profiles,
          (u) =>
            step === 'intent' ? !!u.$set?.[o.lockPath] : !!u.$push?.clients,
          trigger,
        );
      else {
        let n = 0;
        afterWrite(
          o.records.users,
          (u) =>
            !!u.$inc?.courseUseVersion &&
            ++n === (step === 'owner bump' ? 1 : 2),
          trigger,
        );
      }
      const pending = o.addManual('', true);
      await hold.wait;
      try {
        for (const id of [client, ownerUser])
          await expect(users().remove(id)).rejects.toMatchObject({
            response: { code: 'COURSE_PROTECTED' },
          });
      } finally {
        resume.release();
      }
      await expect(pending).rejects.toThrow('interrupted');
      await new CourseOpening(store(b), owner, client).addManual('', true);
      const p = await o.profile();
      expect(p.clients).toHaveLength(1);
      expect(p.courseLocks?.[client]).toBeUndefined();
      expect(p.manualIntents?.[client]).toBeUndefined();
      expect(await o.records.users.countDocuments()).toBe(4);
    },
  );
  it.each(['claim', 'owner bump', 'client bump', 'publication'])(
    'resumes the new-account form after %s with one account and one card',
    async (step) => {
      const rec = store(a),
        accountService = new UsersService(
          a.models.User ?? a.model(User.name, userSchema, 'users'),
        );
      const service = new PsychologistsService(
        { db: a } as never,
        accountService,
      );
      jest
        .spyOn(service, 'getById')
        .mockImplementation(async () => ({} as never));
      jest.spyOn(service as any, 'records').mockReturnValue(rec);
      const command = { name: 'Synthetic new account', operationId: newId() };
      const stop = async () => {
        const profile = await rec.profiles.findOne({ _id: oid(owner) });
        const intent = Object.values(profile.manualIntents ?? {})[0] as any;
        const id = intent?.client ?? String(profile.clients[0].user);
        await expect(users().remove(ownerUser)).rejects.toThrow();
        if (await rec.users.findOne({ _id: oid(id) }))
          await expect(users().remove(id)).rejects.toThrow();
        if (intent) {
          const foreign = new CourseOpening(store(b), owner, id);
          await foreign.release(intent.operation);
          expect((await foreign.profile()).manualIntents[id].operation).toBe(
            intent.operation,
          );
        }
        throw Error('interrupted new form');
      };
      if (step === 'claim' || step === 'publication')
        afterWrite(
          rec.profiles,
          (u) =>
            step === 'claim'
              ? !!Object.keys(u.$set ?? {}).find((k) =>
                  k.startsWith('manualIntents.'),
                )
              : !!u.$push?.clients,
          stop,
        );
      else {
        let n = 0;
        afterWrite(
          rec.users,
          (u) =>
            !!u.$inc?.courseUseVersion &&
            ++n === (step === 'owner bump' ? 1 : 2),
          stop,
        );
      }
      await expect(service.addNewClient(owner, command)).rejects.toThrow(
        'interrupted new form',
      );
      await expect(service.addNewClient(owner, command)).resolves.toBe(true);
      const p = await rec.profiles.findOne({ _id: oid(owner) });
      expect(p.clients).toHaveLength(1);
      expect(await rec.users.countDocuments()).toBe(5);
      expect(p.manualIntents).toEqual({});
      expect(p.courseLocks).toEqual({});
      expect(await rec.users.findOne({ _id: p.clients[0].user })).toBeTruthy();
    },
  );
  it('a delete paused after all reference checks loses its version CAS', async () => {
    const service = users(),
      model = b.models.User,
      hold = barrier(),
      resume = barrier();
    const original = model.findOneAndDelete.bind(model);
    jest.spyOn(model, 'findOneAndDelete').mockImplementationOnce((async (
      ...args
    ) => {
      hold.release();
      await resume.wait;
      return original(...args);
    }) as any);
    const deletion = service.remove(client);
    await hold.wait;
    try {
      await open().addManual('', true);
    } finally {
      resume.release();
    }
    await expect(deletion).rejects.toMatchObject({
      response: { code: 'COURSE_PROTECTED' },
    });
    expect(await store(a).users.findOne({ _id: oid(client) })).toBeTruthy();
  });
  it('protects one account participating in two profiles and deduplicates owner=client', async () => {
    const rec = store(a),
      other = oid(newId());
    await rec.profiles.insertOne({
      _id: other,
      user: oid(client),
      clients: [],
    });
    await Promise.all([
      open().addManual('', true),
      new CourseOpening(store(b), String(other), client).addManual('', true),
    ]);
    expect(
      (await rec.users.findOne({ _id: oid(client) })).courseUseVersion,
    ).toBe(2);
    expect(
      await rec.profiles.countDocuments({ 'clients.user': oid(client) }),
    ).toBe(2);
    await expect(users().remove(client)).rejects.toThrow();
  });
});
