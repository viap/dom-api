import { Connection } from 'mongoose';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { CourseOpening } from '@/psychologists/course-opening';
import { RequestAcceptance } from '@/therapy-requests/request-acceptance';
import {
  afterWrite,
  barrier,
  connect,
  databaseUrl,
  ids,
  manual,
  mongoDescribe,
  seed,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe('MongoDB course writes and recovery', () => {
  let c: Connection, records: CourseRecords, url: string;
  const { owner, client, request } = ids;
  beforeAll(async () => {
    url = databaseUrl();
    c = await connect(url);
    records = store(c);
  });
  beforeEach(async () => {
    await seed(records, false);
  });
  afterAll(async () => {
    if (c) {
      await c.dropDatabase();
      await c.close();
    }
  });
  const req = () => records.requests.findOne({ _id: oid(request) });
  const profile = () => records.profiles.findOne({ _id: oid(owner) });
  const crash = async () => {
    throw new Error('simulated disconnect');
  };

  it.each([
    'intent',
    'lock',
    'reverse',
    'owner',
    'user',
    'entry',
    'accepted',
    'response',
  ])('recovers after acknowledged %s on a new connection', async (step) => {
    const boundary = {
      intent: [records.requests, (u) => !!u.$set?.acceptance],
      lock: [
        records.profiles,
        (u) =>
          Object.keys(u.$set ?? {}).some((k) => k.startsWith('courseLocks.')),
      ],
      reverse: [records.requests, (u) => !!u.$set?.clientEntryId],
      owner: [records.users, (u) => !!u.$inc?.courseUseVersion],
      user: [records.users, (u) => !!u.$setOnInsert],
      entry: [records.profiles, (u) => !!u.$push?.clients],
      accepted: [records.requests, (u) => u.$set?.accepted === true],
      response: [records.profiles, (u) => !!u.$unset],
    } as const;
    const [collection, condition] = boundary[step];
    afterWrite(collection, condition, crash);
    await expect(
      new RequestAcceptance(records).accept(request, owner),
    ).rejects.toThrow('simulated disconnect');
    const persisted = await req();
    expect(persisted.accepted).toBe(['response', 'accepted'].includes(step));
    expect(persisted.acceptance).toMatchObject({
      owner,
      entryId: expect.stringMatching(/^[a-f0-9]{24}$/),
      newUser: true,
    });
    const next = await connect(url);
    try {
      const resumed = new RequestAcceptance(store(next));
      await expect(resumed.accept(request, owner)).resolves.toBe(true);
      await expect(resumed.accept(request, owner)).resolves.toBe(true);
    } finally {
      await next.close();
    }
    expect(await records.users.countDocuments()).toBe(5);
    expect((await profile()).clients).toEqual([
      {
        user: oid(persisted.acceptance.userId),
        clientEntryId: persisted.acceptance.entryId,
        therapyRequest: oid(request),
        descr: '',
      },
    ]);
    expect(await req()).toMatchObject({
      accepted: true,
      acceptancePending: false,
      acceptance: persisted.acceptance,
    });
    expect(Object.keys((await profile()).courseLocks)).toHaveLength(0);
  });

  it('resumes a pre-existing linked intent even if its manual login no longer matches', async () => {
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { user: oid(client) } },
    );
    afterWrite(records.requests, (u) => !!u.$set?.acceptance, crash);
    const api = new RequestAcceptance(records);
    await expect(api.accept(request, owner)).rejects.toThrow(
      'simulated disconnect',
    );
    const { acceptance } = await req();
    expect(acceptance).toMatchObject({ userId: client, newUser: false });
    // Model the saved decision of the old form, which trusted equal logins.
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { contacts: [{ network: 'telegram', username: 'old_name' }] } },
    );
    await records.users.updateOne(
      { _id: oid(client) },
      { $set: { contacts: [{ network: 'telegram', username: 'new_name' }] } },
    );
    await api.accept(request, owner);
    await api.accept(request, owner);
    expect(await req()).toMatchObject({
      accepted: true,
      acceptancePending: false,
      acceptance,
    });
    expect((await profile()).clients).toEqual([
      expect.objectContaining({
        user: oid(client),
        clientEntryId: acceptance.entryId,
        therapyRequest: oid(request),
      }),
    ]);
    expect(await records.users.countDocuments()).toBe(4);
  });

  it('persists false for a legacy request with no accepted field and refuses a malformed saved intent', async () => {
    await records.requests.updateOne(
      { _id: oid(request) },
      { $unset: { accepted: '' }, $set: { acceptance: false } },
    );
    const api = new RequestAcceptance(records);
    await expect(api.accept(request, owner)).rejects.toMatchObject({
      response: { code: 'ACCEPTANCE_INVALID' },
    });
    await records.requests.updateOne(
      { _id: oid(request) },
      { $unset: { acceptance: '' } },
    );
    afterWrite(records.requests, (u) => !!u.$set?.acceptance, crash);
    await expect(api.accept(request, owner)).rejects.toThrow(
      'simulated disconnect',
    );
    expect(await req()).toMatchObject({
      accepted: false,
      acceptancePending: true,
    });
    await expect(api.accept(request, owner)).resolves.toBe(true);
  });

  it('fences a delayed manual add and prevents release by the wrong operation', async () => {
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { user: oid(client) } },
    );
    const checked = barrier(),
      proceed = barrier();
    const manualRecords = store(c);
    const original = manualRecords.profiles.updateOne.bind(
      manualRecords.profiles,
    );
    jest
      .spyOn(manualRecords.profiles, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        checked.release();
        await proceed.wait;
        return original(...args);
      });
    const add = new CourseOpening(manualRecords, owner, client).addManual(
      '',
      false,
    );
    await checked.wait;
    try {
      await expect(
        new RequestAcceptance(records).accept(request, owner),
      ).resolves.toBe(true);
    } finally {
      proceed.release();
    }
    await expect(add).rejects.toMatchObject({
      response: { code: 'OPENING_BUSY' },
    });
    const opening = new CourseOpening(records, owner, client);
    const version = opening.generation(await profile());
    const op = newId();
    expect(await opening.reserve(version, op)).toBe(true);
    await opening.release(newId());
    expect(opening.lock(await profile())).toBe(op);
    await opening.release(op);
    expect((await profile()).clients).toHaveLength(1);
  });

  it('two request intents select the same manual entry; only the lock winner can publish a reverse link', async () => {
    const card = manual(),
      second = newId();
    for (const id of [request, second]) {
      await records.requests.updateOne(
        { _id: oid(id) },
        {
          $set: {
            user: oid(client),
            psychologist: oid(owner),
            accepted: false,
            name: 'Synthetic',
            contacts: [],
          },
        },
        { upsert: true },
      );
    }
    await records.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: card } },
    );
    const otherRecords = store(c);
    const first = new RequestAcceptance(records),
      competing = new RequestAcceptance(otherRecords);
    const choose = async (api: RequestAcceptance, id: string) => {
      try {
        await api.accept(id, owner);
      } catch (error) {
        if (error.response?.code !== 'CHOICE_REQUIRED') throw error;
        return {
          mode: 'attach' as const,
          clientEntryId: card.clientEntryId,
          expectedVersion: error.response.expectedVersion,
        };
      }
      throw new Error('expected choice');
    };
    const a = await choose(first, request),
      b = await choose(competing, second);
    const checked = barrier(),
      proceed = barrier();
    const original = otherRecords.requests.updateOne.bind(
      otherRecords.requests,
    );
    jest
      .spyOn(otherRecords.requests, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        checked.release();
        await proceed.wait;
        return original(...args);
      });
    const later = competing.accept(second, owner, b);
    await checked.wait;
    try {
      await expect(first.accept(request, owner, a)).resolves.toBe(true);
    } finally {
      proceed.release();
    }
    await expect(later).rejects.toMatchObject({
      response: { code: 'CHOICE_STALE' },
    });
    expect(
      await records.requests.findOne({ _id: oid(second) }),
    ).not.toHaveProperty('acceptance');
    expect((await profile()).clients).toEqual([
      { ...card, therapyRequest: oid(request), revision: 1 },
    ]);
    expect(
      await records.requests.countDocuments({
        clientEntryId: card.clientEntryId,
      }),
    ).toBe(1);
  });

  it('manual admission wins after acceptance planning; stale intent leaves no user, card or lock behind', async () => {
    await records.requests.updateOne(
      { _id: oid(request) },
      { $set: { user: oid(client) } },
    );
    const otherRecords = store(c),
      ready = barrier(),
      proceed = barrier();
    const original = records.requests.updateOne.bind(records.requests);
    jest
      .spyOn(records.requests, 'updateOne')
      .mockImplementationOnce(async (...args) => {
        ready.release();
        await proceed.wait;
        return original(...args);
      });
    const accept = new RequestAcceptance(records).accept(request, owner);
    await ready.wait;
    try {
      await new CourseOpening(otherRecords, owner, client).addManual(
        'first',
        true,
      );
    } finally {
      proceed.release();
    }
    await expect(accept).rejects.toMatchObject({
      response: { code: 'CHOICE_STALE' },
    });
    expect(await req()).not.toHaveProperty('acceptance');
    expect((await profile()).clients).toHaveLength(1);
    expect(await records.users.countDocuments()).toBe(4);
    await expect(
      new RequestAcceptance(records).accept(request, owner),
    ).rejects.toMatchObject({ response: { code: 'CHOICE_REQUIRED' } });
  });
});
