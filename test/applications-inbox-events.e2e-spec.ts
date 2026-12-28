import mongoose, { Connection, Types, createConnection } from 'mongoose';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { EventRegistrationService } from '@/events/event-registration.service';
import {
  mongoConnectionInput,
  openRegistrationConnection,
} from '@/events/registration-connection';
import {
  activeRegistrations,
  newRegistrationKey,
} from '@/events/registration-operation';
import { activeApplicationRegistrations } from '@/applications/application-registration';
import { applicationError } from '@/applications/application-inbox-policy';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { EventsService } from '@/events/events.service';
import { MediaService } from '@/media/media.service';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationsService } from '@/applications/applications.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  databaseUrl,
  eventConnections,
} from './applications-inbox-events.fixture';
import { registrationTcpProxy } from './applications-inbox-tcp-proxy';
import {
  inboxFixture,
  InboxFixture,
  intake,
  web,
} from './applications-inbox.fixture';
import {
  applicationRow,
  createInboxApplication,
  lifecycleCommand,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';

jest.setTimeout(45000);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('A5 condition did not converge');
    await pause(100);
  }
}
function event(domainId = new Types.ObjectId()) {
  return {
    _id: new Types.ObjectId(),
    domainId,
    title: 'Synthetic event',
    slug: 'synthetic',
    status: 'active',
    registration: { isOpen: true },
    capacity: 1,
    startAt: '2099-01-01T10:00:00Z',
    endAt: '2099-01-01T11:00:00Z',
    __v: 0,
    updatedAt: new Date('2020-01-01'),
  };
}
function application(e: ReturnType<typeof event>) {
  return {
    domainId: e.domainId,
    formType: 'event_registration',
    source: { entityType: 'event', entityId: e._id },
    payload: { eventId: String(e._id) },
    applicant: { name: 'Synthetic applicant', contacts: [] },
    schemaVersion: 1,
    creationProtocolVersion: 1,
    initialNotification: { state: 'pending' },
  };
}

// Preserve the scenario error while attempting every teardown step in order.
async function withCleanup(
  run: () => Promise<void>,
  cleanup: Array<() => unknown | Promise<unknown>>,
) {
  let failed = false;
  try {
    await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const errors: unknown[] = [];
    for (const close of cleanup) {
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (!failed && errors.length) throw errors[0];
  }
}

type EventConnections = Awaited<ReturnType<typeof eventConnections>>;
async function closeConnections(pair?: EventConnections, drop = true) {
  await withCleanup(
    async () => undefined,
    [
      () => pair?.secondary.connection.close(true),
      async () => {
        if (drop && pair?.primary.readyState === 1)
          await pair.primary.dropDatabase();
      },
      () => pair?.primary.close(true),
    ],
  );
}

describe('REV-048 cleanup unit: registration setup', () => {
  it.each([0, 1, 2, 3])(
    'cleans resources after setup fails at step %i',
    async (step) => {
      const failure = new Error('synthetic setup failure');
      const closed: number[] = [];
      const resources: number[] = [];
      await expect(
        withCleanup(
          async () => {
            for (let n = 0; n < 4; n++) {
              if (n === step) throw failure;
              resources.push(n);
            }
          },
          [0, 1, 2].map((n) => () => {
            if (resources.includes(n)) closed.push(n);
          }),
        ),
      ).rejects.toBe(failure);
      expect(closed).toEqual(resources);
    },
  );

  it.each(['secondary', 'drop'])(
    'still closes primary after %s cleanup fails',
    async (step) => {
      const failure = new Error('synthetic cleanup failure');
      const close = jest.fn().mockResolvedValue(undefined);
      const dropDatabase = jest.fn().mockImplementation(async () => {
        if (step === 'drop') throw failure;
      });
      const pair = {
        secondary: {
          connection: {
            close: async () => {
              if (step === 'secondary') throw failure;
            },
          },
        },
        primary: { readyState: 1, dropDatabase, close },
      } as unknown as EventConnections;
      await expect(closeConnections(pair)).rejects.toBe(failure);
      expect(dropDatabase).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves the scenario error when teardown also fails', async () => {
    const failure = new Error('synthetic scenario failure');
    const last = jest.fn();
    await expect(
      withCleanup(async () => {
        throw failure;
      }, [
        () => {
          throw new Error('synthetic teardown failure');
        },
        last,
      ]),
    ).rejects.toBe(failure);
    expect(last).toHaveBeenCalledTimes(1);
  });
});

async function expectStartupFailure(primary: Connection, uri: string) {
  const create = jest.spyOn(mongoose, 'createConnection');
  let secondary: Connection | undefined;
  let close: jest.SpyInstance | undefined;
  try {
    const opening = openRegistrationConnection(
      primary,
      mongoConnectionInput(uri, {}),
    );
    secondary = create.mock.results[0].value;
    close = jest.spyOn(secondary, 'close');
    await expect(opening).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(1);
    expect(secondary).not.toBe(primary);
    expect(close).toHaveBeenCalled();
    expect(secondary.readyState).toBe(0);
    expect(primary.readyState).toBe(0);
  } finally {
    close?.mockRestore();
    create.mockRestore();
    await Promise.allSettled([primary.close(true), secondary?.close(true)]);
  }
}

describe('A5 stage 4: isolated connection and actual TCP failures', () => {
  it('fails startup and closes the secondary when the primary database is unreachable', async () => {
    const url = databaseUrl(),
      unavailable = new URL(url);
    unavailable.port = '1';
    const primary = createConnection(unavailable.toString(), {
      serverSelectionTimeoutMS: 1000,
    });
    await expectStartupFailure(primary, url);
  });
  it('fails before any write if the secondary endpoint is unavailable, closes both connections', async () => {
    const url = databaseUrl();
    const primary = createConnection(url);
    await withCleanup(async () => {
      await primary.asPromise();
      const unreachable = new URL(url);
      unreachable.port = '1';
      await expectStartupFailure(primary, unreachable.toString());
    }, [() => primary.close(true)]);
  });
  it('fails startup on a different database', async () => {
    const url = databaseUrl(),
      other = new URL(url);
    other.pathname = '/inbox_events_mismatch_' + Date.now() + '_test';
    await expect(eventConnections(url, other.toString())).rejects.toThrow(
      'database mismatch',
    );
  });

  it.each([
    'event-progress',
    'publication',
    'event-read',
    'count',
    'publication-response',
    'release-response',
  ])(
    'recovers without restart after real 5000ms socket inactivity: %s',
    async (boundary) => {
      const url = databaseUrl();
      let proxy: Awaited<ReturnType<typeof registrationTcpProxy>>;
      let pair: EventConnections;
      let service: EventRegistrationService;
      await withCleanup(async () => {
        proxy = await registrationTcpProxy(Number(new URL(url).port));
        const endpoint = new URL(url);
        endpoint.port = String(proxy.port);
        pair = await eventConnections(url, endpoint.toString());
        service = new EventRegistrationService(pair.secondary);
        const e = event();
        await pair.primary.collection('events').insertOne(e);
        await service.onApplicationBootstrap();
        const matches = (c: any) => {
          if (boundary === 'event-progress')
            return (
              c.update === 'events' &&
              c.updates?.[0]?.u?.$set?.['registrationOperation.phase'] ===
                'writing'
            );
          if (boundary.startsWith('publication'))
            return (
              c.findAndModify === 'applications' &&
              c.query?.['intakePending.key']
            );
          if (boundary === 'release-response')
            return (
              c.update === 'events' &&
              c.updates?.[0]?.u?.$unset?.registrationOperation
            );
          if (boundary === 'event-read')
            return (
              c.find === 'events' && c.projection?.registrationOperation === 0
            );
          return (
            c.aggregate === 'applications' &&
            c.pipeline?.some((p: any) => p.$group || p.$count)
          );
        };
        const held = proxy.arm(matches, boundary.endsWith('response'));
        const started = Date.now();
        const result = service.publish(application(e), String(e._id)).then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        );
        await held;
        if (boundary !== 'release-response')
          expect(
            (await pair.primary.collection('events').findOne({ _id: e._id }))
              ?.registrationOperation,
          ).toBeDefined();
        const observed = await result;
        expect(Date.now() - started).toBeGreaterThanOrEqual(4900);
        if (boundary === 'release-response')
          expect(observed.value).toBeDefined();
        else expect(observed.error).toBeDefined();
        if (boundary === 'event-read' || boundary === 'count') {
          // A failed pre-write read must release on the error path itself.
          expect(
            (await pair.primary.collection('events').findOne({ _id: e._id }))
              ?.registrationOperation,
          ).toBeUndefined();
        }
        await until(
          async () =>
            !(
              await pair.primary.collection('events').findOne({ _id: e._id })
            )?.registrationOperation,
        );
        await proxy.release();
        const count = await pair.primary
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(e._id)));
        expect(count).toBe(boundary.endsWith('response') ? 1 : 0);
        expect(
          await pair.primary
            .collection('applications')
            .countDocuments({ intakePending: { $exists: true } }),
        ).toBe(0);
        const after = await pair.primary
          .collection('events')
          .findOne({ _id: e._id });
        expect(after.__v).toBe(e.__v);
        expect(after.updatedAt).toEqual(e.updatedAt);
        // A successful competing intake proves the recovered Event is usable.
        await service.publish(application(e), String(e._id));
      }, [
        () => service?.onApplicationShutdown(),
        () => proxy?.close(),
        () => closeConnections(pair),
      ]);
    },
    45000,
  );

  it('fences a late Application CAS before releasing the Event; two recoverers use independent connections', async () => {
    const url = databaseUrl();
    let proxy: Awaited<ReturnType<typeof registrationTcpProxy>>;
    let pair: EventConnections;
    let peer: EventConnections;
    await withCleanup(async () => {
      proxy = await registrationTcpProxy(Number(new URL(url).port));
      const endpoint = new URL(url);
      endpoint.port = String(proxy.port);
      pair = await eventConnections(url, endpoint.toString());
      peer = await eventConnections(url);
      const service = new EventRegistrationService(pair.secondary),
        recovery = new EventRegistrationService(peer.secondary);
      const e = event();
      await pair.primary.collection('events').insertOne(e);
      const row = await service.publish(application(e), String(e._id));
      const op: any = {
        key: 'synthetic-trash',
        generation: 1,
        phase: 'dependencies_applied',
        action: 'trash',
        startedAt: new Date(),
      };
      await pair.primary
        .collection('applications')
        .updateOne({ _id: row._id }, { $set: { lifecycleOperation: op } });
      const held = proxy.arm(
        (c) =>
          c.update === 'applications' &&
          c.updates?.[0]?.u?.$set?.registrationCancelledAt,
      );
      const pending = service
        .visibility(row, op, {
          $set: {
            trash: { at: op.startedAt },
            'lifecycleOperation.phase': 'visibility_applied',
          },
        })
        .catch((e) => e);
      await held;
      expect((await pending).name).toBe('MongoNetworkTimeoutError');
      await pause(5100);
      await Promise.all([service.recover(), recovery.recover()]);
      await proxy.release();
      const after = await pair.primary
        .collection('applications')
        .findOne({ _id: row._id });
      expect(after.trash).toBeUndefined();
      expect(after.registrationCancelledAt).toBeUndefined();
      expect(after.registrationWrite).toBeUndefined();
      expect(
        (await pair.primary.collection('events').findOne({ _id: e._id }))
          .registrationOperation,
      ).toBeUndefined();
    }, [
      () => proxy?.close(),
      () => closeConnections(peer, false),
      () => closeConnections(pair),
    ]);
  });

  it('keeps all reads and count between acquisition/release on the dedicated client', async () => {
    const pair = await eventConnections(databaseUrl());
    await withCleanup(async () => {
      const service = new EventRegistrationService(pair.secondary);
      const e = event();
      await pair.primary.collection('events').insertOne(e);
      const main: string[] = [],
        isolated: string[] = [];
      pair.primary
        .getClient()
        .on('commandStarted', (e) => main.push(e.commandName));
      pair.secondary.connection
        .getClient()
        .on('commandStarted', (e) => isolated.push(e.commandName));
      await service.publish(application(e), String(e._id));
      expect(main).toEqual([]);
      for (const command of [
        'find',
        'aggregate',
        'update',
        'insert',
        'findAndModify',
      ])
        expect(isolated).toContain(command);
    }, [() => closeConnections(pair)]);
  });

  it('cleans late orphan placeholders and uses partial indexes for both recovery scans', async () => {
    const pair = await eventConnections(databaseUrl());
    await withCleanup(async () => {
      const service = new EventRegistrationService(pair.secondary);
      const key = newRegistrationKey();
      await pair.primary.collection('applications').insertOne({
        _id: new Types.ObjectId(),
        intakePending: { key, generation: 1, startedAt: new Date() },
      });
      await service.recover();
      await pause(5100);
      await service.recover();
      expect(
        await pair.primary.collection('applications').countDocuments({}),
      ).toBe(0);
      for (const [collection, field, index] of [
        ['applications', 'intakePending', 'intakePending.startedAt_1'],
        [
          'events',
          'registrationOperation',
          'registrationOperation.startedAt_1',
        ],
      ]) {
        const explanation = await pair.primary
          .collection(collection)
          .find({ [field]: { $exists: true } })
          .sort({ [field + '.startedAt']: 1 })
          .explain('executionStats');
        expect(JSON.stringify(explanation.queryPlanner.winningPlan)).toContain(
          'IXSCAN',
        );
        expect(JSON.stringify(explanation.queryPlanner.winningPlan)).toContain(
          index,
        );
      }
    }, [() => closeConnections(pair)]);
  });
  it('REV-011: recovers a late orphan Application claim, fencing stale writes without expiring a live owner', async () => {
    const pair = await eventConnections(databaseUrl());
    const key = newRegistrationKey();
    await withCleanup(async () => {
      const service = new EventRegistrationService(pair.secondary);
      const id = new Types.ObjectId();
      const rows = pair.primary.collection('applications');
      const lease = { key, generation: 1, applicationId: String(id) };
      await rows.insertOne({ _id: id, registrationGeneration: 0 });
      // The first release missed a claim whose acknowledgement was delayed.
      await service.recover();
      await rows.updateOne(
        { _id: id, registrationGeneration: 0 },
        {
          $set: { registrationWrite: lease },
          $inc: { registrationGeneration: 1 },
        },
      );
      activeRegistrations.add(key);
      await service.recover();
      await pause(5100);
      await service.recover();
      expect((await rows.findOne({ _id: id })).registrationWrite).toEqual(
        lease,
      );
      activeRegistrations.delete(key);
      await service.recover();
      expect((await rows.findOne({ _id: id })).registrationWrite).toEqual(
        lease,
      );
      await pause(5100);
      await service.recover();
      expect(await rows.findOne({ _id: id })).toMatchObject({
        registrationGeneration: 2,
      });
      expect(
        (await rows.findOne({ _id: id })).registrationWrite,
      ).toBeUndefined();
      expect(
        (
          await rows.updateOne(
            { _id: id, ...service.applicationFence(lease) },
            {
              $set: { status: 'in_review' },
            },
          )
        ).matchedCount,
      ).toBe(0);
      expect(
        (
          await rows.updateOne(
            { _id: id, registrationGeneration: 0, registrationWrite: null },
            {
              $set: { registrationWrite: lease },
            },
          )
        ).matchedCount,
      ).toBe(0);
    }, [() => activeRegistrations.delete(key), () => closeConnections(pair)]);
  });
  it.each(['acquired', 'placeholder', 'published'])(
    'restarts after a real process exit at %s',
    async (boundary) => {
      const url = databaseUrl(),
        pair = await eventConnections(url),
        e = event();
      const service = new EventRegistrationService(pair.secondary);
      await withCleanup(async () => {
        await pair.primary.collection('events').insertOne(e);
        const exit = await new Promise<number>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              '-r',
              'ts-node/register',
              '-r',
              'tsconfig-paths/register',
              join(__dirname, 'applications-inbox-events-worker.ts'),
              url,
              String(e._id),
              boundary,
            ],
            {
              cwd: join(__dirname, '..'),
              env: process.env,
              stdio: ['ignore', 'ignore', 'pipe'],
            },
          );
          let errors = '';
          child.stderr.on('data', (chunk) => {
            errors += chunk;
          });
          child.on('error', reject);
          child.on('exit', (code) =>
            code === 71 ? resolve(code) : reject(new Error(errors)),
          );
        });
        expect(exit).toBe(71);
        expect(
          (await pair.primary.collection('events').findOne({ _id: e._id }))
            .registrationOperation,
        ).toBeDefined();
        await service.onApplicationBootstrap();
        await until(
          async () =>
            !(
              await pair.primary.collection('events').findOne({ _id: e._id })
            ).registrationOperation,
        );
        expect(
          await pair.primary
            .collection('applications')
            .countDocuments({ intakePending: { $exists: true } }),
        ).toBe(0);
        expect(
          await pair.primary
            .collection('applications')
            .countDocuments(activeApplicationRegistrations(String(e._id))),
        ).toBe(boundary === 'published' ? 1 : 0);
      }, [() => service.onApplicationShutdown(), () => closeConnections(pair)]);
    },
  );
  it.each(['deadline', 'endAt', 'startAt'])(
    'Mongo $$NOW rechecks a restore delivered after its %s boundary',
    async (kind) => {
      const url = databaseUrl();
      let proxy: Awaited<ReturnType<typeof registrationTcpProxy>>;
      let pair: EventConnections;
      await withCleanup(async () => {
        proxy = await registrationTcpProxy(Number(new URL(url).port));
        const endpoint = new URL(url);
        endpoint.port = String(proxy.port);
        pair = await eventConnections(url, endpoint.toString());
        const service = new EventRegistrationService(pair.secondary),
          e = event();
        await pair.primary.collection('events').insertOne(e);
        const created = await service.publish(application(e), String(e._id));
        const op: any = {
          key: 'timed-restore',
          generation: 1,
          action: 'restore',
          registration: 'restore',
          phase: 'admitted',
          startedAt: new Date(),
        };
        const cutoff = new Date(Date.now() + 1600);
        await pair.primary.collection('events').updateOne(
          { _id: e._id },
          {
            $set:
              kind === 'deadline'
                ? { 'registration.deadline': cutoff.toISOString() }
                : { [kind]: cutoff.toISOString() },
          },
        );
        await pair.primary.collection('applications').updateOne(
          { _id: created._id },
          {
            $set: {
              lifecycleOperation: op,
              trash: { at: new Date() },
              registrationCancelledAt: new Date(),
            },
          },
        );
        const row = await pair.primary
          .collection('applications')
          .findOne({ _id: created._id });
        const held = proxy.arm(
          (c) => c.update === 'applications' && !!c.updates?.[0]?.q?.$expr,
        );
        const result = service
          .visibility(row as any, op, {
            $unset: { trash: '' },
            $set: { 'lifecycleOperation.phase': 'visibility_applied' },
          })
          .then(
            () => undefined,
            (e) => e,
          );
        await held;
        await pause(Math.max(1, +cutoff - Date.now() + 100));
        await proxy.release();
        const outcome = await result;
        if (kind === 'startAt') expect(outcome).toBeUndefined();
        else
          expect(outcome.getResponse().code).toBe(
            'application_registration_unavailable',
          );
        const after = await pair.primary
          .collection('applications')
          .findOne({ _id: created._id });
        expect(!!after.trash).toBe(kind !== 'startAt');
        expect(!!after.registrationCancelledAt).toBe(kind !== 'startAt');
        expect(after.registrationWrite).toBeUndefined();
      }, [() => proxy?.close(), () => closeConnections(pair)]);
    },
  );
});

describe('A5 stages 4/5: real HTTP registration and lifecycle', () => {
  const savedFlags = Object.fromEntries(
    [
      'APPLICATION_TRASH_ENABLED',
      'APPLICATION_REGISTRATION_RESTORE_ENABLED',
    ].map((key) => [key, process.env[key]]),
  );
  let f: InboxFixture;
  beforeAll(async () => {
    f = await inboxFixture({ monitorCommands: true });
    const config = f.module.get(ConfigService);
    config.set('APPLICATION_TRASH_ENABLED', 'true');
    config.set('APPLICATION_REGISTRATION_RESTORE_ENABLED', 'true');
    await f.module.get(ApplicationLifecycleService).onApplicationShutdown();
    await f.module.get(ApplicationMessagesService).onApplicationShutdown();
    await f.module.get(ApplicationHandoffService).onApplicationShutdown();
    await f.module.get(ApplicationsService).onApplicationShutdown();
  });
  afterAll(async () => {
    await withCleanup(async () => {
      await f?.app.close();
    }, [
      () => f?.connection.close(true),
      () => f?.peer.dropDatabase(),
      () => f?.peer.close(true),
      () => {
        for (const [key, value] of Object.entries(savedFlags)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      },
    ]);
  });
  const admin = (req: any) =>
    req.auth(f.actors.admin.token, { type: 'bearer' });
  const service = () => f.module.get(EventRegistrationService);
  beforeEach(async () => {
    await f.peer.collection('events').updateOne(
      { _id: f.eventId },
      {
        $set: {
          status: 'active',
          capacity: 1,
          registration: { isOpen: true },
          startAt: '2099-01-01T10:00:00Z',
          endAt: '2099-01-01T11:00:00Z',
        },
        $unset: { registrationOperation: '', registrationRevision: '' },
      },
    );
    await f.peer.collection('applications').deleteMany({});
  });
  it('REV-044: validation fails without retaining the Event or a placeholder', async () => {
    const e = { ...event(f.domainId), _id: f.eventId };
    const invalid = { ...application(e), applicant: { contacts: [] } };
    await expect(
      service().publish(invalid, String(e._id)),
    ).rejects.toBeInstanceOf(mongoose.Error.ValidationError);
    const stored = await f.peer.collection('events').findOne({ _id: e._id });
    expect(stored.registrationOperation).toBeUndefined();
    expect(await f.peer.collection('applications').countDocuments()).toBe(0);
    await f
      .http()
      .post('/applications')
      .send(intake(f, 'event_registration'))
      .expect(201);
  });
  it('keeps a real paused intake placeholder out of inbox, trash, details, writers and registration totals', async () => {
    const db = service().store.connection.db;
    const original = db.collection.bind(db);
    let release: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const intercepted = jest.spyOn(db, 'collection').mockImplementation(((
      name: string,
      options: any,
    ) => {
      const collection = original(name, options);
      if (name === 'applications') {
        const replace = collection.findOneAndReplace.bind(collection);
        collection.findOneAndReplace = (async (...args: any[]) => {
          if (args[0]['intakePending.key']) await gate;
          return replace(...args);
        }) as any;
      }
      return collection;
    }) as any);
    const request = f
      .http()
      .post('/applications')
      .send(intake(f, 'event_registration'))
      .then((r) => r);
    void request.catch(() => undefined);
    await withCleanup(async () => {
      let row: any;
      await until(
        async () =>
          !!(row = await f.peer
            .collection('applications')
            .findOne({ intakePending: { $exists: true } })),
      );
      expect(Object.keys(row).sort()).toEqual(['_id', 'intakePending']);
      expect(
        (await admin(f.http().get('/applications')).expect(200)).body,
      ).toEqual([]);
      expect(
        (await admin(f.http().get('/applications/inbox-count')).expect(200))
          .body,
      ).toEqual({ count: 0 });
      expect(
        (await admin(f.http().get('/applications/trash')).expect(200)).body,
      ).toEqual([]);
      for (const path of [
        '/applications/' + row._id,
        '/applications/' + row._id + '/handoff-summary',
        '/applications/trash/' + row._id,
      ])
        await admin(f.http().get(path)).expect(404);
      await admin(
        f.http().get('/applications/' + row._id + '/removal-preview'),
      ).expect(409);
      await admin(
        f
          .http()
          .patch('/applications/' + row._id)
          .send({ status: 'archived' }),
      ).expect(404);
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(f.eventId))),
      ).toBe(0);
    }, [release, () => request, () => intercepted.mockRestore()]);
    expect((await request).status).toBe(201);
    expect(
      await f.peer
        .collection('applications')
        .countDocuments(activeApplicationRegistrations(String(f.eventId))),
    ).toBe(1);
  });
  it('REV-009 recovery cannot cancel trash while its Event release is held', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    const command = await lifecycleCommand(f, id, 'trash');
    const lifecycle = f.module.get(ApplicationLifecycleService);
    const collection = service().store.events.collection;
    const original = collection.updateOne;
    let entered: () => void, release: () => void;
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let intercepted = false;
    const hold = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async function (this: any, ...args: any[]) {
        if (!intercepted && args[1]?.$unset?.registrationOperation) {
          intercepted = true;
          entered();
          await gate;
        }
        return original.apply(this, args);
      } as any);
    let pending: Promise<any>;
    await withCleanup(async () => {
      pending = sendLifecycle(f, id, 'trash', command).then((res) => res);
      // Fail promptly if the request ends before reaching the barrier.
      await Promise.race([
        held,
        pending.then(() => {
          throw new Error('Trash ended before Event release');
        }),
      ]);
      const reserved = await applicationRow(f, id);
      expect(reserved.lifecycleOperation.phase).toBe('reserved');
      expect(
        (await f.peer.collection('events').findOne({ _id: f.eventId }))
          .registrationOperation,
      ).toBeDefined();
      await lifecycle.recover();
      expect((await applicationRow(f, id)).lifecycleOperation).toEqual(
        reserved.lifecycleOperation,
      );
      await sendLifecycle(f, id, 'trash', command).expect(202);
      await lifecycle.recover();
      expect((await applicationRow(f, id)).lifecycleOperation).toEqual(
        reserved.lifecycleOperation,
      );
      release();
      const completed = await pending;
      expect(completed.status).toBe(200);
      expect(completed.body.state).toBe('completed');
      expect(
        (await sendLifecycle(f, id, 'trash', command).expect(200)).body,
      ).toEqual(completed.body);
      const final = await applicationRow(f, id);
      expect(final.trash).toBeDefined();
      expect(final.lifecycleOperation).toBeUndefined();
      expect(final.visibilityRevision).toBe(
        (reserved.visibilityRevision ?? 0) + 1,
      );
      expect(
        final.lifecycleReceipts.filter(
          (receipt) => receipt.operationId === command.operationId,
        ),
      ).toHaveLength(1);
      expect(
        (await f.peer.collection('events').findOne({ _id: f.eventId }))
          .registrationOperation,
      ).toBeUndefined();
    }, [release, () => pending, () => hold.mockRestore()]);
  });

  it('REV-009 a competing reservation cannot clear the active guard, and a failed reserve can retry', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    const command = await lifecycleCommand(f, id, 'trash');
    let entered: () => void, release: () => void;
    const held = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reserve = jest
      .spyOn(service(), 'reserveLifecycle')
      .mockImplementationOnce(async () => {
        entered();
        await gate;
        return applicationError(409, 'application_busy');
      });
    let pending: Promise<any>;
    await withCleanup(async () => {
      pending = sendLifecycle(f, id, 'trash', command).then((res) => res);
      await Promise.race([
        held,
        pending.then(() => {
          throw new Error('Trash ended before reservation');
        }),
      ]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const busy = await sendLifecycle(f, id, 'trash', command).expect(409);
        expect(busy.body.code).toBe('application_busy');
        expect(reserve).toHaveBeenCalledTimes(1);
      }
      release();
      expect((await pending).status).toBe(409);
      await sendLifecycle(f, id, 'trash', command).expect(200);
      await sendLifecycle(f, id, 'trash', command).expect(200);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(
        (await applicationRow(f, id)).lifecycleReceipts.filter(
          (receipt) => receipt.operationId === command.operationId,
        ),
      ).toHaveLength(1);
    }, [release, () => pending, () => reserve.mockRestore()]);
  });

  it('keeps HTTP 201 and one publication when release acknowledgement fails', async () => {
    const collection = service().store.events.collection;
    const original = collection.updateOne;
    let faulted = false;
    const fault = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(function (this: any, ...args: any[]) {
        const result = original.apply(this, args);
        if (!faulted && args[1]?.$unset?.registrationOperation) {
          faulted = true;
          return result.then(() => {
            throw new Error('Synthetic release acknowledgement lost');
          });
        }
        return result;
      } as any);
    try {
      const response = await f
        .http()
        .post('/applications')
        .send(intake(f, 'event_registration'))
        .expect(201);
      expect(faulted).toBe(true);
      expect(await f.peer.collection('applications').countDocuments({})).toBe(
        1,
      );
      expect(response.body).not.toHaveProperty('intakePending');
      expect(response.body).not.toHaveProperty('initialNotification');
    } finally {
      fault.mockRestore();
    }
  });
  it('uses one registration aggregation for both one and twenty-one Events', async () => {
    const counts: number[] = [];
    for (const size of [1, 21]) {
      if (size === 21)
        await f.peer.collection('events').insertMany(
          Array.from({ length: 20 }, (_, i) => ({
            ...event(f.domainId),
            slug: 'synthetic-list-' + i,
            speakerIds: [],
            organizerIds: [],
            partnerIds: [],
          })),
        );
      let queries = 0;
      const listener = (event: any) => {
        if (event.command.aggregate === 'applications') queries++;
      };
      f.connection.getClient().on('commandStarted', listener);
      try {
        const response = await f.http().get('/events?limit=100').expect(200);
        expect(response.body).toHaveLength(size);
        counts.push(queries);
      } finally {
        f.connection.getClient().off('commandStarted', listener);
      }
    }
    expect(counts).toEqual([1, 1]);
    await f.peer.collection('events').deleteMany({ _id: { $ne: f.eventId } });
  });
  it('uses the same count for BSON and historical string references, excluding cancellation and pending intake', async () => {
    const base = {
      ...application({ ...event(f.domainId), _id: f.eventId }),
      status: 'archived',
    };
    await f.peer.collection('applications').insertMany([
      { ...base, _id: new Types.ObjectId() },
      {
        ...base,
        _id: new Types.ObjectId(),
        source: { entityType: 'event', entityId: String(f.eventId) },
      },
      {
        ...base,
        _id: new Types.ObjectId(),
        registrationCancelledAt: new Date(),
      },
      {
        ...base,
        _id: new Types.ObjectId(),
        intakePending: { key: 'synthetic-held' },
      },
      { ...base, _id: new Types.ObjectId(), source: undefined },
    ]);
    const facts = await service().inspect(base as any);
    expect(facts.activeCount).toBe(2);
    const rows = (await admin(f.http().get('/events/admin')).expect(200)).body;
    expect(
      rows.find((row) => row._id === String(f.eventId)).registeredCount,
    ).toBe(2);
    expect(
      (
        await f
          .http()
          .get('/events/' + f.eventId)
          .expect(200)
      ).body.registrationAvailability,
    ).toBe('waitlist');
  });
  it.each(['string', 'reordered ObjectId'])(
    'REV-035: preserves raw %s source through trash and both restore modes',
    async (kind) => {
      const id = await createInboxApplication(f, 'event_registration');
      const source = {
        entityId: kind === 'string' ? String(f.eventId) : f.eventId,
        entityType: 'event',
      };
      await f.peer
        .collection('applications')
        .updateOne({ _id: new Types.ObjectId(id) }, { $set: { source } });
      for (const registration of ['keep_cancelled', 'restore']) {
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(200);
        const cancelled = (await applicationRow(f, id)).registrationCancelledAt;
        expect(cancelled).toBeInstanceOf(Date);
        await sendLifecycle(
          f,
          id,
          'restore',
          await lifecycleCommand(f, id, 'restore', registration),
        ).expect(200);
        const row = await applicationRow(f, id);
        expect(row.source).toEqual(source);
        expect(Object.keys(row.source)).toEqual(['entityId', 'entityType']);
        expect(row.trash).toBeUndefined();
        if (registration === 'keep_cancelled')
          expect(row.registrationCancelledAt).toEqual(cancelled);
        else expect(row.registrationCancelledAt).toBeUndefined();
        expect(await service().inspect(row as any)).toMatchObject({
          activeCount: registration === 'restore' ? 1 : 0,
        });
      }
    },
  );
  it.each([
    ['trash', 'before claim'],
    ['trash', 'after claim'],
    ['restore', 'before claim'],
    ['restore', 'after claim'],
  ])(
    'REV-035: rejects changed raw snapshot for %s %s',
    async (action: 'trash' | 'restore', boundary) => {
      const id = await createInboxApplication(f, 'event_registration');
      const source = { entityId: String(f.eventId), entityType: 'event' };
      await f.peer
        .collection('applications')
        .updateOne({ _id: new Types.ObjectId(id) }, { $set: { source } });
      if (action === 'restore')
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(200);
      const before = await applicationRow(f, id);
      const command = await lifecycleCommand(f, id, action, 'restore');
      const original = service().claimApplication.bind(service());
      const claim = jest
        .spyOn(service(), 'claimApplication')
        .mockImplementationOnce(async (...args) => {
          if (boundary === 'after claim') await original(...args);
          await f.peer.collection('applications').updateOne(
            { _id: new Types.ObjectId(id) },
            {
              $set: { source: { entityType: 'event', entityId: f.eventId } },
            },
          );
          if (boundary === 'before claim') await original(...args);
        });
      try {
        const response = await sendLifecycle(f, id, action, command).expect(
          409,
        );
        expect(response.body.code).toBe('application_busy');
        const after = await applicationRow(f, id);
        expect(after.trash).toEqual(before.trash);
        expect(after.registrationCancelledAt).toEqual(
          before.registrationCancelledAt,
        );
        expect(after.visibilityHistory).toEqual(before.visibilityHistory);
        expect(after.lifecycleOperation).toBeUndefined();
        expect(after.registrationWrite).toBeUndefined();
        expect(
          (await f.peer.collection('events').findOne({ _id: f.eventId }))
            .registrationOperation,
        ).toBeUndefined();
      } finally {
        claim.mockRestore();
      }
    },
  );
  it('invalidates visibility-only confirmation when the preview also offered restoration and the Event changed', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(200);
    const command = await lifecycleCommand(f, id, 'restore');
    await admin(
      f
        .http()
        .patch('/events/' + f.eventId)
        .send({ title: 'Synthetic changed event' }),
    ).expect(200);
    const response = await sendLifecycle(f, id, 'restore', command).expect(409);
    expect(response.body.code).toBe('application_version_conflict');
    expect((await applicationRow(f, id)).trash).toBeDefined();
    await sendLifecycle(
      f,
      id,
      'restore',
      await lifecycleCommand(f, id, 'restore'),
    ).expect(200);
  });
  it('busy Event blocks both intake endpoints and Event edit/delete; DTOs never expose internals', async () => {
    let release: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = service().run(
      [String(f.eventId)],
      String(new Types.ObjectId()),
      'intake',
      () => hold,
    );
    void run.catch(() => undefined);
    await withCleanup(async () => {
      await until(
        async () =>
          !!(
            await f.peer.collection('events').findOne({ _id: f.eventId })
          )?.registrationOperation,
      );
      for (const path of ['/applications', '/applications/public']) {
        const body = intake(f, 'event_registration');
        await f
          .http()
          .post(path)
          .send(
            path.endsWith('public')
              ? { apiClient: web, application: body }
              : body,
          )
          .expect(503);
      }
      expect(await f.peer.collection('applications').countDocuments({})).toBe(
        0,
      );
      for (const req of [
        f
          .http()
          .patch('/events/' + f.eventId)
          .send({ title: 'Synthetic updated' }),
        f.http().delete('/events/' + f.eventId),
      ]) {
        const response = await admin(req).expect(409);
        expect(response.body).toEqual({
          statusCode: 409,
          code: 'event_registration_busy',
          message: 'Event registration is busy',
          retryable: true,
        });
      }
      for (const req of [
        f.http().get('/events/' + f.eventId),
        admin(f.http().get('/events/admin')),
        f.http().get('/events'),
      ]) {
        const response = await req.expect(200);
        expect(JSON.stringify(response.body)).not.toContain(
          'registrationOperation',
        );
        expect(JSON.stringify(response.body)).not.toContain(
          'registrationRevision',
        );
      }
    }, [release, () => run]);
    const changed = await admin(
      f
        .http()
        .patch('/events/' + f.eventId)
        .send({ title: 'Synthetic updated' }),
    ).expect(200);
    expect(changed.body).not.toHaveProperty('registrationRevision');
  });
  it('serializes concurrent intake, preserves waitlist and restores only a real free place', async () => {
    const ids = await Promise.all(
      Array.from({ length: 4 }, async () => {
        let id: string;
        await until(async () => {
          const response = await f
            .http()
            .post('/applications')
            .send(intake(f, 'event_registration'));
          // A known 503 precedes publication; retry only this documented outcome.
          if (response.status === 503) return false;
          expect(response.status).toBe(201);
          id = response.body._id;
          return true;
        });
        return id;
      }),
    );
    const counts = await f.module.get(EventsService).findAllAdmin();
    expect((counts[0] as any).registeredCount).toBe(4);
    for (const id of ids)
      await sendLifecycle(
        f,
        id,
        'trash',
        await lifecycleCommand(f, id, 'trash'),
      ).expect(200);
    expect(
      await f.peer
        .collection('applications')
        .countDocuments(activeApplicationRegistrations(String(f.eventId))),
    ).toBe(0);
    const restores = await Promise.all(
      ids
        .slice(0, 2)
        .map((id) => lifecycleCommand(f, id, 'restore', 'restore')),
    );
    const results = await Promise.all(
      ids.slice(0, 2).map(async (id, i) => {
        let response: any;
        await until(async () => {
          response = await sendLifecycle(f, id, 'restore', restores[i]);
          if (response.status === 202) {
            expect(response.body.state).toBe('pending');
            return false;
          }
          return true;
        });
        return response;
      }),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await f.peer
        .collection('applications')
        .countDocuments(activeApplicationRegistrations(String(f.eventId))),
    ).toBe(1);
    const keep = await lifecycleCommand(f, ids[2], 'restore');
    await sendLifecycle(f, ids[2], 'restore', keep).expect(200);
    expect(
      (await applicationRow(f, ids[2])).registrationCancelledAt,
    ).toBeDefined();
  });
  it('serializes editor source changes on both Events and preserves cancelled participation', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    const next = {
      ...event(f.domainId),
      speakerIds: [],
      organizerIds: [],
      partnerIds: [],
    };
    await f.peer.collection('events').insertOne(next);
    try {
      const patch = { payload: { eventId: String(next._id) } };
      const before = await applicationRow(f, id);
      let release: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      const busy = service().run(
        [String(next._id)],
        String(new Types.ObjectId()),
        'intake',
        () => held,
      );
      void busy.catch(() => undefined);
      await withCleanup(async () => {
        await until(
          async () =>
            !!(
              await f.peer.collection('events').findOne({ _id: next._id })
            ).registrationOperation,
        );
        await admin(
          f
            .http()
            .patch('/applications/' + id)
            .send(patch),
        ).expect(409);
      }, [release, () => busy]);
      expect((await applicationRow(f, id)).source).toEqual(before.source);
      await admin(
        f
          .http()
          .patch('/applications/' + id)
          .send(patch),
      ).expect(200);
      expect(String((await applicationRow(f, id)).source.entityId)).toBe(
        String(next._id),
      );
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(f.eventId))),
      ).toBe(0);
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(next._id))),
      ).toBe(1);
      await sendLifecycle(
        f,
        id,
        'trash',
        await lifecycleCommand(f, id, 'trash'),
      ).expect(200);
      await sendLifecycle(
        f,
        id,
        'restore',
        await lifecycleCommand(f, id, 'restore'),
      ).expect(200);
      await admin(
        f
          .http()
          .patch('/applications/' + id)
          .send({ payload: { eventId: String(f.eventId) } }),
      ).expect(200);
      expect(
        (await applicationRow(f, id)).registrationCancelledAt,
      ).toBeDefined();
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(f.eventId))),
      ).toBe(0);
    } finally {
      await f.peer.collection('events').deleteOne({ _id: next._id });
    }
  });
  it.each([10, 11])(
    'EVT-01: %i registrations, one atomic cancellation, archive and retry do not subtract twice',
    async (total) => {
      await f.peer
        .collection('events')
        .updateOne({ _id: f.eventId }, { $set: { capacity: 10 } });
      const ids = [];
      for (let i = 0; i < total; i++)
        ids.push(await createInboxApplication(f, 'event_registration'));
      await admin(
        f
          .http()
          .patch('/applications/' + ids[0])
          .send({ status: 'archived' }),
      ).expect(200);
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(f.eventId))),
      ).toBe(total);
      const command = await lifecycleCommand(f, ids[0], 'trash');
      await sendLifecycle(f, ids[0], 'trash', command).expect(200);
      await sendLifecycle(f, ids[0], 'trash', command).expect(200);
      const publicRow = (
        await f
          .http()
          .get('/events/' + f.eventId)
          .expect(200)
      ).body;
      const publicList = (await f.http().get('/events').expect(200)).body;
      expect(publicRow.registrationAvailability).toBe(
        total === 10 ? 'open' : 'waitlist',
      );
      expect(
        publicList.find((row) => row._id === String(f.eventId))
          .registrationAvailability,
      ).toBe(publicRow.registrationAvailability);
      const adminRows = (await admin(f.http().get('/events/admin')).expect(200))
        .body;
      expect(
        adminRows.find((row) => row._id === String(f.eventId)).registeredCount,
      ).toBe(total - 1);
    },
  );
  it.each(
    ['full', 'deleted', 'expired'].flatMap((failure) =>
      ['current', 'legacy'].map((source) => [failure, source]),
    ),
  )(
    'stores terminal 409 after 202 when registration becomes %s (%s source)',
    async (failure, sourceKind) => {
      const originalEvent = await f.peer
        .collection('events')
        .findOne({ _id: f.eventId });
      try {
        const id = await createInboxApplication(f, 'event_registration');
        if (sourceKind === 'legacy')
          await f.peer.collection('applications').updateOne(
            { _id: new Types.ObjectId(id) },
            {
              $set: {
                source: { entityId: String(f.eventId), entityType: 'event' },
              },
            },
          );
        const originalSource = (await applicationRow(f, id)).source;
        await sendLifecycle(
          f,
          id,
          'trash',
          await lifecycleCommand(f, id, 'trash'),
        ).expect(200);
        const command = await lifecycleCommand(f, id, 'restore', 'restore');
        const held = jest
          .spyOn(service(), 'visibility')
          .mockImplementationOnce(async () =>
            applicationError(409, 'application_busy'),
          );
        await sendLifecycle(f, id, 'restore', command).expect(202);
        held.mockRestore();
        if (failure === 'full')
          await createInboxApplication(f, 'event_registration');
        if (failure === 'expired')
          await f.peer
            .collection('events')
            .updateOne(
              { _id: f.eventId },
              { $set: { endAt: new Date(Date.now() - 1000).toISOString() } },
            );
        if (failure === 'deleted')
          await admin(f.http().delete('/events/' + f.eventId)).expect(204);
        for (let n = 0; n < 2; n++) {
          const response = await sendLifecycle(
            f,
            id,
            'restore',
            command,
          ).expect(409);
          expect(response.body.code).toBe(
            'application_registration_unavailable',
          );
        }
        const row = await applicationRow(f, id);
        expect(row.trash).toBeDefined();
        expect(row.registrationCancelledAt).toBeDefined();
        expect(row.lifecycleOperation).toBeUndefined();
        expect(row.source).toEqual(originalSource);
        expect(Object.keys(row.source)).toEqual(Object.keys(originalSource));
      } finally {
        jest.restoreAllMocks();
        await f.peer
          .collection('events')
          .replaceOne({ _id: f.eventId }, originalEvent, { upsert: true });
      }
    },
  );
  it('cancels after Event deletion and still allows explicit visibility-only restore', async () => {
    const originalEvent = await f.peer
      .collection('events')
      .findOne({ _id: f.eventId });
    try {
      const id = await createInboxApplication(f, 'event_registration');
      await admin(f.http().delete('/events/' + f.eventId)).expect(204);
      await sendLifecycle(
        f,
        id,
        'trash',
        await lifecycleCommand(f, id, 'trash'),
      ).expect(200);
      await sendLifecycle(
        f,
        id,
        'restore',
        await lifecycleCommand(f, id, 'restore'),
      ).expect(200);
      expect(
        (await applicationRow(f, id)).registrationCancelledAt,
      ).toBeDefined();
    } finally {
      jest.restoreAllMocks();
      await f.peer
        .collection('events')
        .replaceOne({ _id: f.eventId }, originalEvent, { upsert: true });
    }
  });
  it('cancels an admitted trash after Event deletion between phases', async () => {
    const originalEvent = await f.peer
      .collection('events')
      .findOne({ _id: f.eventId });
    try {
      const id = await createInboxApplication(f, 'event_registration');
      const command = await lifecycleCommand(f, id, 'trash');
      const held = jest
        .spyOn(service(), 'visibility')
        .mockImplementationOnce(async () =>
          applicationError(409, 'application_busy'),
        );
      await sendLifecycle(f, id, 'trash', command).expect(202);
      held.mockRestore();
      await admin(f.http().delete('/events/' + f.eventId)).expect(204);
      await sendLifecycle(f, id, 'trash', command).expect(200);
      expect(
        (await applicationRow(f, id)).registrationCancelledAt,
      ).toBeDefined();
    } finally {
      jest.restoreAllMocks();
      await f.peer
        .collection('events')
        .replaceOne({ _id: f.eventId }, originalEvent, { upsert: true });
    }
  });
  it('does not hold an Event while a trash is blocked by an unknown delivery', async () => {
    const id = await createInboxApplication(f, 'event_registration');
    await f.peer.collection('application_messages').insertOne({
      _id: new Types.ObjectId(),
      applicationId: new Types.ObjectId(id),
      direction: 'outbound',
      status: 'unknown',
      createdAt: new Date(),
    });
    const command = await lifecycleCommand(f, id, 'trash');
    const lifecycle: any = f.module.get(ApplicationLifecycleService);
    const facts = lifecycle.facts.bind(lifecycle);
    const reserve = jest.spyOn(service(), 'reserveLifecycle');
    let release: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const held = jest
      .spyOn(lifecycle, 'facts')
      .mockImplementationOnce(async (...args) => {
        const result = await facts(...args);
        entered = true;
        await gate;
        return result;
      });
    let pending: Promise<any>;
    await withCleanup(async () => {
      pending = sendLifecycle(f, id, 'trash', command).then(
        (response) => response,
      );
      // Attach failure handling before waiting for the barrier.
      void pending.catch(() => undefined);
      await until(async () => entered);
      expect(
        (await f.peer.collection('events').findOne({ _id: f.eventId }))
          .registrationOperation,
      ).toBeUndefined();
      const created = await f
        .http()
        .post('/applications')
        .send(intake(f, 'event_registration'));
      expect(created.status).toBe(201);
      release();
      const blocked = await pending;
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('application_delivery_unresolved');
      expect(reserve).not.toHaveBeenCalled();
      expect(
        (await f.peer.collection('events').findOne({ _id: f.eventId }))
          .registrationOperation,
      ).toBeUndefined();
      expect(
        await f.peer
          .collection('applications')
          .countDocuments(activeApplicationRegistrations(String(f.eventId))),
      ).toBe(2);
    }, [
      release,
      () => pending,
      () => held.mockRestore(),
      () => reserve.mockRestore(),
    ]);
  });
  it('permits only the media cleanup CAS while Event ownership is held', async () => {
    const mediaId = new Types.ObjectId();
    await f.peer
      .collection('events')
      .updateOne({ _id: f.eventId }, { $set: { mediaId, __v: 0 } });
    await service().run(
      [String(f.eventId)],
      String(new Types.ObjectId()),
      'intake',
      async () => {
        const before = await f.peer
          .collection('events')
          .findOne({ _id: f.eventId });
        await (f.module.get(MediaService) as any).cleanupEventReferences(
          String(mediaId),
          { events: { count: 0, recordIds: [], paths: [] } },
        );
        const after = await f.peer
          .collection('events')
          .findOne({ _id: f.eventId });
        expect(after.registrationOperation).toEqual(
          before.registrationOperation,
        );
        expect(after.registration).toEqual(before.registration);
        expect(after.mediaId).toBeUndefined();
        expect(after.__v).toBe(1);
      },
    );
  });
});
