import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recover, RecoveryProof } from '@/psychologists/course-recovery';
import * as images from '@/psychologists/course-migration-snapshot';
import { Connection, createConnection, mongo } from 'mongoose';
import {
  apply,
  plan,
  preservation,
  ready,
  receipt,
} from '@/psychologists/course-migration';
import { decodeRaw, snapshot } from '@/psychologists/course-migration-snapshot';
import { classify } from '@/psychologists/prepare-client-entries';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import {
  connect,
  databaseUrl,
  mongoDescribe,
} from './therapy-client-request-archive.fixture';

mongoDescribe('offline course cutover on standalone MongoDB', () => {
  let c: Connection, other: Connection;
  const key = 'synthetic-key-for-migration-tests';
  const owner = oid(newId()),
    user = oid(newId()),
    request = oid(newId()),
    session = oid(newId());
  let target: {
    database: string;
    deployment: string;
    profileUuid: string;
    release: string;
    backup: string;
  };
  beforeEach(async () => {
    const url = databaseUrl();
    c = await connect(url);
    other = await createConnection(url, { monitorCommands: true }).asPromise();
    for (const n of [
      'users',
      'psychologists',
      'therapysessions',
      'therapyrequests',
      'unrelated',
    ])
      await c.db.createCollection(n);
    await c.db.collection('users').insertOne({ _id: user });
    await c.db.collection('psychologists').insertOne({
      _id: owner,
      user,
      clients: [
        {
          user,
          therapyRequest: request.toHexString().toUpperCase(),
          descr: 'private synthetic',
        },
      ],
    });
    await c.db
      .collection('therapyrequests')
      .insertOne({ _id: request, psychologist: owner, accepted: true });
    await c.db.collection('therapysessions').insertOne({
      _id: session,
      client: user,
      price: new mongo.Double(45),
      at: new Date(10),
      fee: mongo.Decimal128.fromString('12.00'),
      bin: new mongo.Binary(Buffer.from('fixture')),
    });
    const s = await snapshot(c.db, key);
    target = {
      database: c.db.databaseName,
      deployment: 'synthetic',
      profileUuid: s.catalog.psychologists.split(':')[0],
      release: 'test',
      backup: 'restored-test',
    };
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await other?.close();
    await c?.dropDatabase();
    await c?.close();
  });
  const manifest = () => plan(c.db, key, target);
  it('proves raw preservation, missing-only changes and a zero-write repeat', async () => {
    const m = await manifest();
    await expect(ready(c.db, key, receipt(m))).rejects.toThrow('READINESS');
    expect(await apply(c.db, key, m)).toEqual({ entryIds: 1, reverseLinks: 1 });
    const post = await snapshot(c.db, key);
    const commands: string[] = [];
    other.getClient().on('commandStarted', (e) => commands.push(e.commandName));
    expect(await apply(other.db, key, m)).toEqual({
      entryIds: 0,
      reverseLinks: 0,
    });
    expect(commands).toContain('find');
    expect(
      commands.filter(
        (name) =>
          ![
            'find',
            'getMore',
            'listCollections',
            'listIndexes',
            'killCursors',
          ].includes(name),
      ),
    ).toEqual([]);
    expect(await snapshot(c.db, key)).toEqual(post);
    const p = await c.db.collection('psychologists').findOne({ _id: owner });
    expect(p.courseVersions).toBeUndefined();
    expect(p.clients[0].therapyRequest).toBe(
      request.toHexString().toUpperCase(),
    );
    expect(await ready(c.db, key, receipt(m))).toEqual({
      ready: true,
      historical: 0,
    });
    await c.db.collection('users').insertOne({ _id: oid(newId()) });
    await expect(ready(other.db, key, receipt(m))).resolves.toHaveProperty(
      'ready',
      true,
    );
    await expect(preservation(other.db, key, m, true)).rejects.toThrow(
      'DOCUMENT_SET_DRIFT',
    );
  });
  it.each([
    'null ID',
    'invalid ID',
    'malformed card',
    'null reverse',
    'duplicate ID',
    'wrong owner',
    'invalid revision',
    'dangling user',
  ])('preserves and diagnoses %s', async (kind) => {
    const p = c.db.collection<{ clients: mongo.Document[] }>('psychologists'),
      r = c.db.collection('therapyrequests');
    if (kind === 'null ID' || kind === 'invalid ID')
      await p.updateOne(
        { _id: owner },
        {
          $set: {
            'clients.0.clientEntryId': kind === 'null ID' ? null : 'bad',
          },
        },
      );
    if (kind === 'malformed card')
      await p.updateOne({ _id: owner }, { $push: { clients: null } });
    if (kind === 'null reverse')
      await r.updateOne({ _id: request }, { $set: { clientEntryId: null } });
    if (kind === 'duplicate ID') {
      const id = newId();
      await p.updateOne(
        { _id: owner },
        {
          $set: {
            clients: [
              { user, clientEntryId: id },
              { user, clientEntryId: id.toUpperCase() },
            ],
          },
        },
      );
    }
    if (kind === 'wrong owner')
      await r.updateOne(
        { _id: request },
        { $set: { psychologist: oid(newId()) } },
      );
    if (kind === 'invalid revision')
      await r.updateOne({ _id: request }, { $set: { courseRevision: null } });
    if (kind === 'dangling user')
      await p.updateOne(
        { _id: owner },
        { $set: { 'clients.0.user': oid(newId()) } },
      );
    const before = await snapshot(c.db, key);
    await expect(manifest()).rejects.toThrow('BLOCKING');
    expect((await snapshot(c.db, key)).hashes).toEqual(before.hashes);
  });
  it('binds a historical pending meeting and accepted orphan while preserving healthy pairs', async () => {
    const bad = oid(newId()),
      orphan = oid(newId());
    await c.db.collection('therapyrequests').insertMany([
      { _id: bad, accepted: false, psychologist: owner },
      { _id: orphan, accepted: true, psychologist: owner },
    ]);
    await c.db
      .collection('therapysessions')
      .updateOne({ _id: session }, { $set: { therapyRequest: bad } });
    const m = await manifest();
    expect(m.historical).toHaveLength(2);
    await apply(c.db, key, m);
    expect((await ready(c.db, key, receipt(m))).historical).toBe(2);
    const records = new CourseRecords(other.db);
    await expect(
      records.checkPair(await records.requests.findOne({ _id: orphan })),
    ).rejects.toMatchObject({ response: { code: 'ACCEPTED_WITHOUT_ENTRY' } });
    await expect(
      records.checkPending(await records.requests.findOne({ _id: bad })),
    ).rejects.toMatchObject({ response: { code: 'PENDING_HAS_LINK' } });
    expect(
      await records.checkPair(await records.requests.findOne({ _id: request })),
    ).toHaveProperty('clientEntryId');
    await records.sessions.updateOne(
      { _id: session },
      { $set: { client: oid(newId()) } },
    );
    await expect(ready(c.db, key, receipt(m))).rejects.toThrow(
      'READINESS_FAILED',
    );
    await records.sessions.updateOne(
      { _id: session },
      { $set: { client: user } },
    );
    await c.db
      .collection('therapyrequests')
      .insertOne({ accepted: true, psychologist: owner });
    await expect(ready(c.db, key, receipt(m))).rejects.toThrow(
      'READINESS_FAILED',
    );
  });
  it('retains scoped historical conflicts after reassignment, applicant edits and removal of one historical meeting', async () => {
    const pending = oid(newId()),
      orphan = oid(newId());
    await c.db.collection('therapyrequests').insertMany([
      { _id: pending, accepted: false, psychologist: owner, user },
      { _id: orphan, accepted: true, psychologist: owner, user },
    ]);
    const meetings = c.db.collection('therapysessions');
    const one = (
      await meetings.insertOne({ therapyRequest: pending, client: user })
    ).insertedId;
    await meetings.insertOne({ therapyRequest: pending, client: user });
    const m = await manifest();
    await apply(c.db, key, m);
    await c.db
      .collection('therapyrequests')
      .updateMany(
        { _id: { $in: [pending, orphan] } },
        { $set: { user: oid(newId()) } },
      );
    await c.db
      .collection('therapyrequests')
      .updateOne({ _id: pending }, { $unset: { psychologist: '' } });
    await meetings.deleteOne({ _id: one });
    expect(await ready(c.db, key, receipt(m))).toMatchObject({
      ready: true,
      historical: 2,
      diagnostics: { REQUEST_USER_MISSING: 2 },
    });
    await meetings.insertOne({ therapyRequest: pending, client: user });
    await expect(ready(c.db, key, receipt(m))).rejects.toThrow(
      'READINESS_FAILED',
    );
  });
  it.each(['owner', 'client'])(
    'keeps a missing published course %s globally blocking',
    async (kind) => {
      const m = await manifest();
      await apply(c.db, key, m);
      const field = kind === 'owner' ? 'user' : 'clients.0.user';
      await c.db
        .collection('psychologists')
        .updateOne({ _id: owner }, { $set: { [field]: oid(newId()) } });
      await expect(ready(c.db, key, receipt(m))).rejects.toThrow(
        kind === 'owner' ? 'OWNER_USER_MISSING' : 'CLIENT_USER_MISSING',
      );
    },
  );
  it('refuses an unexpected deployment catalog, a wrong database or an empty replacement', async () => {
    await expect(
      plan(c.db, key, { ...target, profileUuid: 'wrong' }),
    ).rejects.toThrow('TARGET');
    await expect(
      plan(c.db, key, { ...target, database: 'other' }),
    ).rejects.toThrow('TARGET');
    const m = await manifest();
    await c.db.collection('unrelated').drop();
    await c.db.createCollection('unrelated');
    await expect(apply(c.db, key, m)).rejects.toThrow('CATALOG_DRIFT');
    await c.db.collection('users').deleteMany({});
    await expect(manifest()).rejects.toThrow('EMPTY');
  });
  it.each([
    'number type',
    'id set',
    'order',
    'description',
    'accepted',
    'assignment',
    'financial value',
    'new namespace',
  ])('detects protected delta: %s', async (change) => {
    await c.db
      .collection<{ clients: mongo.Document[] }>('psychologists')
      .updateOne(
        { _id: owner },
        {
          $push: { clients: { user, descr: 'other', clientEntryId: newId() } },
        },
      );
    const m = await manifest();
    await apply(c.db, key, m);
    const sessions = c.db.collection('therapysessions'),
      p = c.db.collection('psychologists'),
      r = c.db.collection('therapyrequests');
    if (change === 'number type')
      await sessions.updateOne(
        { _id: session },
        { $set: { price: new mongo.Int32(45) } },
      );
    if (change === 'id set') {
      await sessions.deleteOne({ _id: session });
      await sessions.insertOne({ _id: oid(newId()) });
    }
    if (change === 'order') {
      const doc = await p.findOne({ _id: owner });
      await p.updateOne(
        { _id: owner },
        { $set: { clients: doc.clients.reverse() } },
      );
    }
    if (change === 'description')
      await p.updateOne(
        { _id: owner },
        { $set: { 'clients.0.descr': 'changed' } },
      );
    if (change === 'accepted' || change === 'assignment')
      await r.updateOne(
        { _id: request },
        {
          $set:
            change === 'accepted'
              ? { accepted: false }
              : { psychologist: oid(newId()) },
        },
      );
    if (change === 'financial value')
      await sessions.updateOne(
        { _id: session },
        { $set: { fee: mongo.Decimal128.fromString('12.01') } },
      );
    if (change === 'new namespace') await c.db.createCollection('unexpected');
    await expect(preservation(other.db, key, m, true)).rejects.toThrow();
  });
  it.each(['psychologists', 'therapyrequests'])(
    'recognizes lost acknowledgement and partial restart at %s',
    async (col) => {
      const m = await manifest(),
        original = mongo.Collection.prototype.updateOne;
      let tripped = false;
      const spy = jest
        .spyOn(mongo.Collection.prototype, 'updateOne')
        .mockImplementation(async function (...args) {
          if (!tripped && this.collectionName === col) {
            tripped = true;
            await original.apply(this, args);
            throw Error('lost ack');
          }
          return original.apply(this, args);
        });
      await apply(c.db, key, m);
      expect(tripped).toBe(true);
      spy.mockRestore();
      expect(await apply(other.db, key, m)).toEqual({
        entryIds: 0,
        reverseLinks: 0,
      });
    },
  );
  it('resumes after a process stopped before the request write using the original IDs', async () => {
    const m = await manifest(),
      original = mongo.Collection.prototype.updateOne;
    const spy = jest
      .spyOn(mongo.Collection.prototype, 'updateOne')
      .mockImplementation(function (...args) {
        if (this.collectionName === 'therapyrequests')
          throw Error('interrupted');
        return original.apply(this, args);
      });
    await expect(apply(c.db, key, m)).rejects.toThrow('WRITE_RESULT_UNCERTAIN');
    spy.mockRestore();
    expect(await apply(other.db, key, m)).toEqual({
      entryIds: 0,
      reverseLinks: 1,
    });
  });
  it('stops after three misses and preserves a competing roster addition/reassignment', async () => {
    const m = await manifest();
    const spy = jest
      .spyOn(mongo.Collection.prototype, 'updateOne')
      .mockResolvedValue({ matchedCount: 0, modifiedCount: 0 } as any);
    await expect(apply(c.db, key, m)).rejects.toThrow('CAS_EXHAUSTED');
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();
    await other.db
      .collection<{ clients: mongo.Document[] }>('psychologists')
      .updateOne(
        { _id: owner },
        { $push: { clients: { user, clientEntryId: newId() } } },
      );
    await other.db
      .collection('therapyrequests')
      .updateOne({ _id: request }, { $set: { psychologist: oid(newId()) } });
    await expect(apply(c.db, key, m)).rejects.toThrow(
      'PROTECTED_FIELD_CHANGED',
    );
    expect(
      (await c.db.collection('psychologists').findOne({ _id: owner })).clients,
    ).toHaveLength(2);
  });
  it('rejects BSON undefined and duplicate fields that the driver cannot round-trip', () => {
    const undef = Buffer.from(
      mongo.BSON.serialize({ _id: user, unique: null }),
    );
    undef[undef.indexOf(Buffer.from('unique\0')) - 1] = 6;
    expect(() => decodeRaw(undef)).toThrow('UNSUPPORTED_BSON_ROUNDTRIP');
    const duplicate = Buffer.from(
      mongo.BSON.serialize({ _id: user, aaa: 'one', bbb: 'two' }),
    );
    duplicate.write('aaa', duplicate.indexOf(Buffer.from('bbb\0')));
    expect(() => decodeRaw(duplicate)).toThrow('UNSUPPORTED_BSON_ROUNDTRIP');
  });
  it('distinguishes string and BSON primary IDs in an unrelated namespace', async () => {
    const any = c.db.collection<any>('unrelated');
    await any.insertOne({ _id: user.toHexString() });
    const m = await manifest();
    await apply(c.db, key, m);
    await any.deleteOne({ _id: user.toHexString() });
    await any.insertOne({ _id: user });
    await expect(preservation(c.db, key, m, true)).rejects.toThrow(
      'DOCUMENT_SET_DRIFT',
    );
  });
  it('accepts attributable in-flight postrelease acceptance and rejects contradictory pending state', async () => {
    const m = await manifest();
    await apply(c.db, key, m);
    const row = {
      _id: oid(newId()),
      accepted: false,
      psychologist: owner,
      acceptancePending: true,
      acceptance: {
        id: newId(),
        entryId: newId(),
        owner: String(owner),
        ownerUserId: String(user),
        userId: newId(),
        newUser: true,
        mode: 'automatic',
        generation: 0,
      },
    };
    const requests = c.db.collection('therapyrequests');
    await requests.insertOne(row);
    await expect(ready(other.db, key, receipt(m))).resolves.toHaveProperty(
      'ready',
      true,
    );
    await requests.updateOne(
      { _id: row._id },
      { $set: { 'acceptance.ownerUserId': newId() } },
    );
    await expect(ready(other.db, key, receipt(m))).rejects.toThrow(
      'ACCEPTANCE_INVALID',
    );
  });
  it.each([
    'empty id',
    'wrong primary type',
    'duplicate forwards',
    'history shape',
    'lock',
    'generation',
    'owner account',
    'currency',
    'session link',
    'index catalog',
  ])('fails closed and preserves the fixture on %s', async (kind) => {
    const m = await manifest(),
      profiles = c.db.collection<{ clients: mongo.Document[] }>(
        'psychologists',
      ),
      requests = c.db.collection('therapyrequests'),
      meetings = c.db.collection('therapysessions');
    if (kind === 'empty id')
      await profiles.updateOne(
        { _id: owner },
        { $set: { 'clients.0.clientEntryId': '' } },
      );
    if (kind === 'wrong primary type')
      await c.db.collection<any>('users').insertOne({ _id: user.toString() });
    if (kind === 'duplicate forwards')
      await profiles.updateOne(
        { _id: owner },
        { $push: { clients: { user, therapyRequest: request } } },
      );
    if (kind === 'history shape')
      await profiles.updateOne(
        { _id: owner },
        { $set: { 'clients.0.history': [null] } },
      );
    if (kind === 'lock')
      await profiles.updateOne(
        { _id: owner },
        { $set: { ['courseLocks.' + user]: 'previous-operation' } },
      );
    if (kind === 'generation')
      await profiles.updateOne(
        { _id: owner },
        { $set: { courseVersions: 'bad' } },
      );
    if (kind === 'owner account')
      await profiles.updateOne(
        { _id: owner },
        { $set: { user: oid(newId()) } },
      );
    if (kind === 'currency')
      await meetings.updateOne({ _id: session }, { $set: { currency: 'eur' } });
    if (kind === 'session link')
      await meetings.updateOne(
        { _id: session },
        { $set: { therapyRequest: oid(newId()) } },
      );
    if (kind === 'index catalog') await requests.createIndex({ accepted: 1 });
    const frozen = await snapshot(c.db, key);
    await expect(apply(other.db, key, m)).rejects.toThrow();
    if (!['currency', 'session link', 'index catalog'].includes(kind))
      await expect(manifest()).rejects.toThrow();
    expect((await snapshot(c.db, key)).hashes).toEqual(frozen.hashes);
  });
  it('resumes a partial profile pass and preserves typed revisions, timestamps and unrelated request user', async () => {
    const profile2 = oid(newId()),
      otherUser = oid(newId());
    await c.db.collection('users').insertOne({ _id: otherUser });
    await c.db
      .collection('psychologists')
      .insertOne({ _id: profile2, user: otherUser, clients: [{ user }] });
    await c.db
      .collection('therapyrequests')
      .updateOne(
        { _id: request },
        { $set: { user: otherUser, courseRevision: mongo.Long.fromNumber(7) } },
      );
    await c.db.collection('unrelated').insertOne({
      ts: mongo.Timestamp.fromBits(7, 42),
      v: new mongo.Binary(Buffer.from([1, 2]), 128),
    });
    const m = await manifest(),
      original = mongo.Collection.prototype.updateOne;
    let updates = 0;
    const spy = jest
      .spyOn(mongo.Collection.prototype, 'updateOne')
      .mockImplementation(function (...args) {
        if (this.collectionName === 'psychologists' && ++updates === 2)
          throw Error('synthetic crash');
        return original.apply(this, args);
      });
    await expect(apply(c.db, key, m)).rejects.toThrow('WRITE_RESULT_UNCERTAIN');
    spy.mockRestore();
    expect(await apply(other.db, key, m)).toEqual({
      entryIds: 1,
      reverseLinks: 1,
    });
    expect(await apply(c.db, key, m)).toEqual({ entryIds: 0, reverseLinks: 0 });
    const requestImage = (await snapshot(c.db, key)).rows.therapyrequests[0]
      .doc;
    expect(requestImage.courseRevision._bsontype).toBe('Long');
    expect(Number(requestImage.courseRevision)).toBe(8);
  });
  it('rejects a persisted ID collision without assigning a different replacement', async () => {
    const s = await snapshot(c.db, key),
      id = newId();
    await c.db
      .collection<{ clients: mongo.Document[] }>('psychologists')
      .updateOne(
        { _id: owner },
        { $push: { clients: { user, clientEntryId: id.toUpperCase() } } },
      );
    expect(() => classify(s, key, { planned: [] })).toThrow(
      'PLANNED_ID_COLLISION',
    );
    const data = await snapshot(c.db, key);
    expect(() =>
      classify(data, key, {
        planned: [
          {
            collection: 'psychologists',
            key: data.rows.psychologists[0].key,
            id: String(owner),
            fields: { 'clients.0.clientEntryId': id },
          },
        ],
      }),
    ).toThrow('PLANNED_ID_COLLISION');
  });
  it('reattests an empty prepared graph, refuses mid-scan drift and preserves prior outputs', async () => {
    const m = await manifest();
    await apply(c.db, key, m);
    const original = receipt(m);
    for (const n of images.domain) await c.db.collection(n).deleteMany({});
    await expect(snapshot(c.db, key)).rejects.toThrow(
      'EMPTY_OR_WRONG_DATABASE',
    );
    const uuids = (catalog: Record<string, string>) =>
      images.domain.map((n) => catalog[n].split(':')[0]).join(',');
    const dir = mkdtempSync(join(tmpdir(), 'course-recovery-'));
    const file = join(dir, 'proof'),
      next = join(dir, 'receipt');
    try {
      const input = {
        source: original,
        target: original.target,
        receiptSha256: 'a'.repeat(64),
        archiveSha256: 'b'.repeat(64),
        expectedUuids: uuids(original.catalog),
      };
      await recover(other.db, key, input, file, { mode: 'recovery-proof' });
      const proof: RecoveryProof = JSON.parse(
        JSON.parse(readFileSync(file, 'utf8')).data,
      );
      // Recreate only an empty collection to exercise a distinct confirmed catalog.
      await c.db.collection('therapysessions').drop();
      await c.db.createCollection('therapysessions');
      const catalog = (await images.snapshot(c.db, key, true)).catalog;
      input.expectedUuids = uuids(catalog);
      const operation = { mode: 'reattest' as const, proof };
      const realSnapshot = images.snapshot;
      jest
        .spyOn(images, 'snapshot')
        .mockImplementationOnce(realSnapshot)
        .mockImplementationOnce(async (...args) => {
          await c.db
            .collection('unrelated')
            .insertOne({ kind: 'external writer' });
          return realSnapshot(...args);
        });
      await expect(
        recover(other.db, key, input, next, operation),
      ).rejects.toThrow('RECOVERY_SNAPSHOT_DRIFT');
      expect(existsSync(next)).toBe(false);
      await c.db.collection('unrelated').deleteMany({});
      await recover(other.db, key, input, next, operation);
      const published = readFileSync(next, 'utf8');
      await expect(
        recover(other.db, key, input, next, operation),
      ).rejects.toThrow('RECOVERY_OUTPUT_EXISTS');
      expect(readFileSync(next, 'utf8')).toBe(published);
      const restored = JSON.parse(JSON.parse(published).data);
      expect(restored.historical).toEqual(original.historical);
      await expect(ready(other.db, key, restored)).resolves.toEqual({
        ready: true,
        historical: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('returns no personal payloads in inventory', async () => {
    const { cases } = classify(await snapshot(c.db, key), key);
    expect(cases.counts.ENTRY_ID_MISSING).toBe(1);
    expect(JSON.stringify(cases)).not.toContain('private synthetic');
  });
});
