import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { TherapySessionsService } from './therapy-sessions.service';

describe('TherapySessionsService course admission and correction', () => {
  const owner = newId(),
    user = newId(),
    request = newId(),
    entryId = newId(),
    session = newId();
  const entry = {
    user: oid(user),
    clientEntryId: entryId,
    therapyRequest: oid(request),
  };
  const payload = {
    client: user,
    psychologist: owner,
    duration: 60,
    price: { value: 100, currency: 'gel' },
  };
  let service: TherapySessionsService;
  const profiles = { getById: jest.fn() },
    clients = { getById: jest.fn() };
  const sessions = { create: jest.fn(), findById: jest.fn() },
    raw = { findOne: jest.fn(), updateOne: jest.fn() };
  beforeEach(() => {
    jest.resetAllMocks();
    profiles.getById.mockResolvedValue({ clients: [entry] });
    clients.getById.mockResolvedValue({ _id: oid(user) });
    raw.findOne.mockResolvedValue({ _id: oid(request) });
    raw.updateOne.mockResolvedValue({ matchedCount: 1 });
    sessions.findById.mockReturnValue({
      populate: () => ({ exec: async () => ({ _id: session }) }),
    });
    const requestModel = { db: { db: { collection: () => raw } } };
    service = new TherapySessionsService(
      sessions as never,
      requestModel as never,
      profiles as never,
      clients as never,
    );
    jest.spyOn(CourseRecords.prototype, 'pendingFor').mockResolvedValue(null);
    jest
      .spyOn(CourseRecords.prototype, 'entries')
      .mockResolvedValue([{ owner: oid(owner), entry }]);
    jest
      .spyOn(CourseRecords.prototype, 'checkEntry')
      .mockResolvedValue({ state: 'pair', archived: false });
  });
  afterEach(() => jest.restoreAllMocks());
  it('refuses an explicit request outside the roster', async () => {
    await expect(
      service.createFor(owner, {
        ...payload,
        therapyRequest: newId(),
      } as never),
    ).rejects.toMatchObject({ response: { code: 'COURSE_MISMATCH' } });
    expect(sessions.create).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'persists both proven links with explicit request %s',
    async (explicit) => {
      await service.createFor(owner, {
        ...payload,
        ...(explicit ? { therapyRequest: request } : {}),
      } as never);
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          therapyRequest: request,
          clientEntryId: entryId,
        }),
      );
    },
  );
  it('rejects an old ambiguous form before writing', async () => {
    profiles.getById.mockResolvedValue({
      clients: [entry, { ...entry, clientEntryId: newId() }],
    });
    await expect(
      service.createFor(owner, payload as never),
    ).rejects.toMatchObject({ response: { code: 'ENTRY_AMBIGUOUS' } });
    expect(sessions.create).not.toHaveBeenCalled();
  });
  it('refuses reassignment of an unbound historical session', async () => {
    raw.findOne.mockResolvedValue({
      _id: oid(session),
      psychologist: oid(owner),
      client: oid(user),
    });
    await expect(
      service.update(session, { therapyRequest: request }),
    ).rejects.toMatchObject({ response: { code: 'SESSION_RELINK' } });
    expect(raw.updateOne).not.toHaveBeenCalled();
  });
  it('preserves the date when clearing a historical link on an open course', async () => {
    raw.findOne.mockResolvedValue({
      _id: oid(session),
      psychologist: oid(owner),
      client: oid(user),
      therapyRequest: oid(request),
      dateTime: 42,
    });
    await service.update(session, { therapyRequest: null });
    const [filter, change] = raw.updateOne.mock.calls[0];
    expect(filter.therapyRequest).toEqual(oid(request));
    expect(change.$set.therapyRequest).toBeNull();
    expect(change.$set).not.toHaveProperty('dateTime');
  });
  it('keeps explicit course and request links consistent', async () => {
    raw.findOne.mockResolvedValue({
      _id: oid(session),
      clientEntryId: entryId,
      therapyRequest: oid(request),
    });
    await expect(
      service.update(session, { therapyRequest: null }),
    ).rejects.toMatchObject({ response: { code: 'SESSION_RELINK' } });
  });
});
