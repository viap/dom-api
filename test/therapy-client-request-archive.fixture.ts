import { Connection, createConnection, mongo } from 'mongoose';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';

export const mongoDescribe = process.env.MONGO_TEST_URL
  ? describe
  : describe.skip;
export function databaseUrl() {
  const url = new URL(process.env.MONGO_TEST_URL);
  if (
    url.protocol !== 'mongodb:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    !/^\/[a-z0-9_]+_test$/.test(url.pathname)
  ) {
    throw new Error(
      'Expected a dedicated local MongoDB URL with a database ending in _test',
    );
  }
  url.pathname += '_' + newId();
  return url.toString();
}
export const ids = {
  owner: newId(),
  ownerUser: newId(),
  admin: newId(),
  other: newId(),
  client: newId(),
  request: newId(),
};
export async function seed(records: CourseRecords, existing = true) {
  const { owner, ownerUser, admin, other, client, request } = ids;
  for (const c of [
    records.requests,
    records.profiles,
    records.users,
    records.sessions,
  ])
    await c.deleteMany({});
  await records.users.insertMany([
    { _id: oid(ownerUser), name: 'Synthetic owner', roles: ['psychologist'] },
    { _id: oid(admin), name: 'Synthetic admin', roles: ['admin'] },
    { _id: oid(other), name: 'Synthetic other', roles: ['psychologist'] },
    { _id: oid(client), name: 'Synthetic client', roles: ['user'] },
  ]);
  await records.profiles.insertOne({
    _id: oid(owner),
    user: oid(ownerUser),
    clients: [],
  });
  await records.requests.insertOne({
    _id: oid(request),
    psychologist: oid(owner),
    ...(existing ? { user: oid(client) } : {}),
    accepted: false,
    name: 'Synthetic applicant',
    contacts: [],
    createdAt: new Date(),
  });
}
export const manual = (extra = {}) => ({
  user: oid(ids.client),
  clientEntryId: newId(),
  descr: 'private fixture text',
  ...extra,
});
export const connect = async (url: string) => createConnection(url).asPromise();
export const store = (c: Connection) => new CourseRecords(c.db);

// Observe one driver acknowledgement. Other connections are independent and
// keep running; the tested write really reached standalone MongoDB.
export function afterWrite(
  collection: mongo.Collection,
  matches: (update: any) => boolean,
  action: () => Promise<void>,
) {
  const original = collection.updateOne.bind(collection);
  const spy = jest
    .spyOn(collection, 'updateOne')
    .mockImplementation(async (...args) => {
      const result = await original(...args);
      if (
        matches(args[1]) &&
        result.acknowledged &&
        (result.modifiedCount || result.upsertedCount)
      ) {
        spy.mockRestore();
        await action();
      }
      return result;
    });
  return spy;
}
export function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
