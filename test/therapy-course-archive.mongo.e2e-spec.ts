import {
  createStats,
  processSessions,
} from '../scripts/backfill_therapy_request_analytics';
import { Connection } from 'mongoose';
import { CourseArchive, CourseAddress } from '@/psychologists/course-archive';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { CourseOpening } from '@/psychologists/course-opening';
import { RequestAcceptance } from '@/therapy-requests/request-acceptance';
import { Role } from '@/roles/enums/roles.enum';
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
import { TherapySessionsService } from '@/therapy-sessions/therapy-sessions.service';

mongoDescribe('standalone course transition interleavings', () => {
  const { owner, ownerUser, client, request, other } = ids,
    actor = { userId: ownerUser, roles: [Role.Psychologist], owner },
    address = { requestId: request };
  let c: Connection,
    d: Connection,
    r: CourseRecords,
    second: CourseRecords,
    archive: CourseArchive;
  beforeAll(async () => {
    const url = databaseUrl();
    c = await connect(url);
    d = await connect(url);
    r = store(c);
    second = store(d);
  });
  beforeEach(async () => {
    await seed(r);
    archive = new CourseArchive(r);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await c.dropDatabase();
    await Promise.all([c.close(), d.close()]);
  });
  const version = async (addr: CourseAddress = address) =>
    (await archive.detail(addr, actor)).expectedVersion;
  const requestRow = () => r.requests.findOne({ _id: oid(request) });
  const profile = () => r.profiles.findOne({ _id: oid(owner) });
  const accept = () => new RequestAcceptance(r).accept(request, owner);
  async function archivedPair() {
    await accept();
    await archive.transition(address, actor, 'archive', {
      expectedVersion: await version(),
    });
    return (await requestRow()).clientEntryId;
  }
  it.each(['reservation', 'transition', 'release'])(
    'resumes the same restoration after the %s acknowledgement',
    async (boundary) => {
      const id = await archivedPair(),
        expectedVersion = await version();
      const stop = async () => {
        throw new Error('process interrupted');
      };
      if (boundary === 'transition')
        afterWrite(r.requests, (u) => u.$set?.status === 'accepted', stop);
      else
        afterWrite(
          r.profiles,
          (u) =>
            Object.keys(
              u[boundary === 'release' ? '$unset' : '$set'] ?? {},
            ).includes('courseLocks.' + client),
          stop,
        );
      await expect(
        archive.transition(address, actor, 'restore', { expectedVersion }),
      ).rejects.toThrow('process interrupted');
      expect((await requestRow()).status).toBe(
        boundary === 'reservation' ? 'archived' : 'accepted',
      );
      const fresh = new CourseArchive(second);
      if (boundary !== 'release')
        expect((await fresh.detail(address, actor)).resumeTransition).toEqual({
          action: 'restore',
          expectedVersion,
        });
      const resumed = await fresh.transition(
        { owner, entryId: id },
        actor,
        'restore',
        { expectedVersion },
      );
      expect(resumed).toMatchObject({
        clientEntryId: id,
        therapyRequestId: request,
        status: 'accepted',
      });
      expect((await profile()).courseLocks ?? {}).toEqual({});
      expect((await requestRow()).history.map((h) => h.action)).toEqual([
        'archive',
        'restore',
      ]);
      expect(await r.users.countDocuments()).toBe(4);
      expect((await profile()).clients).toHaveLength(1);
    },
  );
  it('protects both entry points while acceptance awaits finalization', async () => {
    afterWrite(
      r.profiles,
      (u) => !!u.$push?.clients,
      async () => {
        throw new Error('pause');
      },
    );
    await expect(accept()).rejects.toThrow('pause');
    const row = await requestRow();
    for (const addr of [address, { owner, entryId: row.clientEntryId }])
      await expect(
        archive.transition(addr, actor, 'archive', {
          expectedVersion: 'a'.repeat(64),
        }),
      ).rejects.toMatchObject({ response: { code: 'ACCEPTANCE_PENDING' } });
    expect((await requestRow()).accepted).toBe(false);
  });
  it.each(['manual', 'accept', 'restore'])(
    'blocks competing %s while a linked restoration owns the reservation',
    async (kind) => {
      await archivedPair();
      const target = manual({ status: 'archived' }),
        next = newId();
      await r.profiles.updateOne(
        { _id: oid(owner) },
        { $push: { clients: target } },
      );
      await r.requests.insertOne({
        _id: oid(next),
        user: oid(client),
        psychologist: oid(owner),
        accepted: false,
      });
      const otherAddress = { owner, entryId: target.clientEntryId },
        otherVersion = await version(otherAddress);
      const claimed = barrier(),
        resume = barrier();
      afterWrite(
        r.profiles,
        (u) => !!u.$set?.['courseLocks.' + client],
        async () => {
          claimed.release();
          await resume.wait;
        },
      );
      const won = archive.transition(address, actor, 'restore', {
        expectedVersion: await version(),
      });
      await claimed.wait;
      try {
        const attempt = () =>
          kind === 'manual'
            ? new CourseOpening(second, owner, client).addManual(
                'manual',
                false,
              )
            : kind === 'accept'
            ? new RequestAcceptance(second).accept(next, owner)
            : new CourseArchive(second).transition(
                otherAddress,
                actor,
                'restore',
                { expectedVersion: otherVersion },
              );
        await expect(attempt()).rejects.toMatchObject({
          response: { code: 'OPENING_BUSY' },
        });
      } finally {
        resume.release();
      }
      await won;
      await expect(
        new CourseArchive(second).transition(otherAddress, actor, 'restore', {
          expectedVersion: otherVersion,
        }),
      ).rejects.toMatchObject({ response: { code: 'ACTIVE_COURSE' } });
      expect((await profile()).clients[1].status).toBe('archived');
    },
  );
  it.each(['manual', 'accept', 'restore'])(
    'refuses restoration if %s opened another course first',
    async (kind) => {
      await archivedPair();
      const expectedVersion = await version();
      if (kind === 'manual')
        await new CourseOpening(second, owner, client).addManual('new', false);
      if (kind === 'accept') {
        const next = newId();
        await second.requests.insertOne({
          _id: oid(next),
          user: oid(client),
          psychologist: oid(owner),
          accepted: false,
        });
        await new RequestAcceptance(second).accept(next, owner);
      }
      if (kind === 'restore') {
        const card = manual({ status: 'archived' });
        await r.profiles.updateOne(
          { _id: oid(owner) },
          { $push: { clients: card } },
        );
        const addr = { owner, entryId: card.clientEntryId };
        await new CourseArchive(second).transition(addr, actor, 'restore', {
          expectedVersion: await version(addr),
        });
      }
      await expect(
        archive.transition(address, actor, 'restore', { expectedVersion }),
      ).rejects.toMatchObject({
        response: {
          code: 'ACTIVE_COURSE',
          activeClientEntryId: expect.any(String),
        },
      });
      expect((await requestRow()).status).toBe('archived');
      expect((await profile()).courseLocks ?? {}).toEqual({});
    },
  );
  it('ignores another psychologist and another account with the same name', async () => {
    await archivedPair();
    const id = newId();
    await r.users.insertOne({ _id: oid(id), name: 'Synthetic client' });
    await r.profiles.insertOne({
      _id: oid(newId()),
      user: oid(other),
      clients: [manual()],
    });
    await new CourseOpening(second, owner, id).addManual(
      'other account',
      false,
    );
    await archive.transition(address, actor, 'restore', {
      expectedVersion: await version(),
    });
    expect((await requestRow()).accepted).toBe(true);
  });
  it('returns the first receipt when duplicate confirmations overlap at the commit', async () => {
    await accept();
    const expectedVersion = await version(),
      id = (await requestRow()).clientEntryId;
    const written = barrier(),
      resume = barrier();
    afterWrite(
      r.requests,
      (u) => u.$set?.status === 'archived',
      async () => {
        written.release();
        await resume.wait;
      },
    );
    const first = archive.transition(address, actor, 'archive', {
      expectedVersion,
      comment: 'first',
    });
    await written.wait;
    let retry;
    try {
      retry = await new CourseArchive(second).transition(
        { owner, entryId: id },
        actor,
        'archive',
        { expectedVersion, comment: 'other' },
      );
    } finally {
      resume.release();
    }
    expect(await first).toEqual(retry);
    expect((await requestRow()).history).toMatchObject([{ comment: 'first' }]);
  });
  it('rejects damaged links and invalidated assignment tokens before any write', async () => {
    const expectedVersion = await version();
    await r.requests.updateOne(
      { _id: oid(request) },
      { $inc: { courseRevision: 2 } },
    );
    await expect(
      archive.transition(address, actor, 'archive', { expectedVersion }),
    ).rejects.toMatchObject({ response: { code: 'VERSION_STALE' } });
    await r.sessions.insertOne({ therapyRequest: oid(request) });
    await expect(
      archive.transition(address, actor, 'archive', { expectedVersion }),
    ).rejects.toMatchObject({ response: { code: 'PENDING_HAS_LINK' } });
    expect(await requestRow()).not.toHaveProperty('history');
  });
  it('allows an admitted session to finish across archive and rejects the next status check', async () => {
    await accept();
    const id = (await requestRow()).clientEntryId;
    const admitted = barrier(),
      resume = barrier();
    const service = new TherapySessionsService(
      {
        create: async (data) => {
          admitted.release();
          await resume.wait;
          return r.sessions.insertOne(data);
        },
      } as never,
      { db: { db: c.db } } as never,
      { getById: profile } as never,
      { getById: async () => ({ _id: oid(client) }) } as never,
    );
    const payload = {
      client,
      clientEntryId: id,
      psychologist: owner,
      duration: 60,
      price: { currency: 'gel', value: 10 },
    } as never;
    const first = service.createFor(owner, payload);
    await admitted.wait;
    try {
      await archive.transition(address, actor, 'archive', {
        expectedVersion: await version(),
      });
      await expect(service.createFor(owner, payload)).rejects.toMatchObject({
        response: { code: 'COURSE_ARCHIVED' },
      });
    } finally {
      resume.release();
    }
    await first;
    expect(await r.sessions.countDocuments({ clientEntryId: id })).toBe(1);
  });
  it('reruns the analytics backfill without retroactively assigning manual or unbound meetings', async () => {
    const card = manual();
    await r.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: card } },
    );
    const person = {
      psychologist: oid(owner),
      client: oid(client),
      duration: 60,
    };
    await r.sessions.insertMany([
      person,
      { ...person, clientEntryId: card.clientEntryId },
    ]);
    const acceptance = new RequestAcceptance(r);
    let prompt: string;
    try {
      await acceptance.accept(request, owner);
    } catch (error) {
      prompt = error.getResponse().expectedVersion;
    }
    await acceptance.accept(request, owner, {
      mode: 'attach',
      clientEntryId: card.clientEntryId,
      expectedVersion: prompt,
    });
    for (let run = 0; run < 2; run++) {
      const options = { write: true, batchSize: 10 },
        stats = createStats(options);
      await processSessions({
        options,
        stats,
        collections: { therapySessions: r.sessions, psychologists: r.profiles },
      });
      expect(stats.sessions).toMatchObject({
        scanned: 2,
        linkable: 0,
        failed: 0,
        unlinked: 2,
      });
    }
    expect(await r.sessions.countDocuments({ therapyRequest: null })).toBe(2);
  });
  it('archives and restores only the manual entry with several historical sessions', async () => {
    const card = manual();
    await r.profiles.updateOne(
      { _id: oid(owner) },
      { $push: { clients: card } },
    );
    const addr = { owner, entryId: card.clientEntryId };
    await r.sessions.insertMany(
      [60, 90].map((duration) => ({
        duration,
        clientEntryId: card.clientEntryId,
        psychologist: oid(owner),
        client: oid(client),
        commission: { value: 25 },
      })),
    );
    const before = await r.sessions.find({}).toArray();
    await archive.transition(addr, actor, 'archive', {
      expectedVersion: await version(addr),
    });
    expect((await profile()).clients[0].status).toBe('archived');
    await archive.transition(addr, actor, 'restore', {
      expectedVersion: await version(addr),
    });
    expect(await r.sessions.find({}).toArray()).toEqual(before);
    expect(await requestRow()).not.toHaveProperty('status');
  });
});
