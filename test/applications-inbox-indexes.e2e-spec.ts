import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Connection, mongo, Types, createConnection } from 'mongoose';
import { inboxTestUrl } from './applications-inbox.fixture';
import {
  ApplicationDocument,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import { applicationEditorOperationSchema } from '@/applications/schemas/application-editor-operation.schema';
import { applicationMessageSchema } from '@/applications/schemas/application-message.schema';
import {
  schemaTherapyRequest,
  sourceApplicationIndexName,
} from '@/therapy-requests/schemas/therapy-request.schema';
import {
  lifecycleRecoveryCursor,
  receiptReverseLookupCursor,
  therapyReverseLookupCursor,
} from '@/applications/application-lifecycle.service';
import { applicationAssignmentDeliverySchema } from '@/applications/schemas/application-assignment-delivery.schema';
import {
  assignmentCollection,
  messageCollection,
  deliveryHistoryCursor,
} from '@/applications/application-delivery-lifecycle';
import { deliveryRecoveryCursor } from '@/applications/application-delivery-operation';
import { applicationRecoveryQuery } from '@/applications/applications.service';
import {
  ApplicationMessagesService,
  messageRecoveryPage,
  MessageRecoveryQueue,
} from '@/applications/application-messages.service';
import { domainEventSchema } from '@/events/schemas/domain-event.schema';
import {
  inboxApplication,
  publishedApplication,
} from '@/applications/application-inbox-policy';
import { activeApplicationRegistrations } from '@/applications/application-registration';
import { EventStatus } from '@/events/enums/event-status.enum';
import { EventRegistrationService } from '@/events/event-registration.service';
import {
  mongoConnectionInput,
  openRegistrationConnection,
  RegistrationConnection,
} from '@/events/registration-connection';

const fresh = () => new Types.ObjectId();
function expectIndexedPlan(
  name: string,
  explain: mongo.Document,
  total: number,
) {
  const stats = explain.executionStats;
  const plan = JSON.stringify(explain.queryPlanner.winningPlan);
  expect({
    name,
    anyRows: stats.nReturned > 0,
    scan: plan.includes('"COLLSCAN"'),
    sort: plan.includes('"SORT"'),
    bounded: stats.totalDocsExamined < total,
  }).toEqual({ name, anyRows: true, scan: false, sort: false, bounded: true });
}

it('checks inbox, queues, registration and reverse lookup plans on a synthetic standalone', async () => {
  const url = new URL(inboxTestUrl());
  url.pathname = '/inbox_plans_' + fresh() + '_test';
  const db = await createConnection(url.toString()).asPromise();
  try {
    const models = [
      db.model('Application', applicationSchema, 'applications'),
      db.model(
        'Editor',
        applicationEditorOperationSchema,
        'applicationeditoroperations',
      ),
      db.model('Message', applicationMessageSchema, 'application_messages'),
      db.model('DomainEvent', domainEventSchema, 'events'),
      db.model(
        'Assignment',
        applicationAssignmentDeliverySchema,
        assignmentCollection,
      ),
      db.model('TherapyRequest', schemaTherapyRequest, 'therapyrequests'),
    ];
    for (const model of models) await model.createIndexes();
    const docs: mongo.Document[] = [],
      id = fresh(),
      event = fresh(),
      n = 5000;
    for (let i = 0; i < n; i++)
      docs.push({
        _id: i === 8 ? id : fresh(),
        status: i % 5 === 0 ? 'new' : 'in_review',
        createdAt: new Date(1e12 + i),
        formType: i % 7 === 0 ? 'event_registration' : 'general',
        ...(i % 7 === 0
          ? {
              source: {
                entityType: 'event',
                entityId: i % 70 === 0 ? event : fresh(),
              },
            }
          : {}),
        ...(i % 11 === 0 ? { trash: { at: new Date(1e12 + i) } } : {}),
        creationProtocolVersion: 1,
        initialNotification: { state: 'created' },
        ...(i % 1001 === 1 ? { activeSave: 'save-' + i } : {}),
        ...(i % 1001 === 2 ? { writeAttempt: { phase: 'reserved' } } : {}),
        ...(i % 1001 === 0
          ? {
              writeAttempt: { phase: 'reserved' },
              lifecycleOperation: {
                phase: 'admitted',
                key: 'x',
                startedAt: new Date(),
              },
              registrationWrite: {
                key: 'registration-' + i,
                generation: 1,
              },
            }
          : i % 2 === 0
          ? { registrationWrite: null }
          : {}),
      });
    const apps = db.db.collection('applications'),
      ops = db.db.collection('applicationeditoroperations'),
      msgs = db.db.collection('application_messages'),
      events = db.db.collection('events');
    await apps.insertMany(docs);
    await ops.insertMany(docs.map((d) => ({ applicationId: String(d._id) })));
    await db.db
      .collection<{ _id: string; applicationId: string }>(assignmentCollection)
      .insertMany(
        docs.map((d) => ({ _id: String(d._id), applicationId: String(d._id) })),
      );
    await ops.insertMany([
      { result: { _id: id } },
      { result: { _id: String(id) } },
      { applicationId: id },
    ]);
    await msgs.insertMany(
      docs.map((d) => ({
        applicationId: d._id,
        createdAt: d.createdAt,
        replyEffect: 'applied',
        status: 'sent',
        claimedAt: new Date(),
      })),
    );
    const domainId = fresh();
    await events.insertMany(
      docs.map((d, i) => ({
        domainId,
        slug: 'synthetic-event-' + i,
        ...(i % 1001 === 0
          ? {
              registrationOperation: {
                applicationId: String(d._id),
                startedAt: new Date(1e12 + i),
              },
            }
          : {}),
      })),
    );
    const claimsQuery = { registrationWrite: { $exists: true, $ne: null } },
      markerQuery = {
        'registrationOperation.applicationId': String(docs[0]._id),
      };
    expect(
      (await apps.find(claimsQuery).toArray()).map((d) => String(d._id)).sort(),
    ).toEqual(
      docs
        .filter((_, i) => i % 1001 === 0)
        .map((d) => String(d._id))
        .sort(),
    );
    expect(await events.findOne(markerQuery)).toMatchObject({
      domainId,
      slug: 'synthetic-event-0',
    });
    const pub = publishedApplication(),
      vis = inboxApplication(),
      sort = { createdAt: -1, _id: -1 } as const;
    const queries: [
      string,
      mongo.Collection,
      mongo.Document,
      mongo.Sort?,
      number?,
    ][] = [
      ['inbox', apps, vis, sort, 21],
      ['selected', apps, { ...vis, status: 'new' }, sort, 21],
      ['count', apps, { ...vis, status: 'new' }],
      [
        'trash',
        apps,
        { ...pub, trash: { $ne: null } },
        { 'trash.at': -1, _id: -1 },
        21,
      ],
      ['registration', apps, activeApplicationRegistrations(String(event))],
      ['registration claims', apps, claimsQuery],
      ['registration marker', events, markerQuery, undefined, 1],
    ];
    for (const [name, col, query, order, limit] of queries) {
      let c = col.find(query);
      if (order) c = c.sort(order);
      if (limit) c = c.limit(limit);
      const e = await c.explain('executionStats'),
        s = e.executionStats,
        p = JSON.stringify(e.queryPlanner.winningPlan);

      expect({
        name,
        anyRows: s.nReturned > 0,
        scan: p.includes('"COLLSCAN"'),
        docs: s.totalDocsExamined < n,
      }).toEqual({ name, anyRows: true, scan: false, docs: true });
      if (order)
        expect({ name, sort: p.includes('"SORT"') }).toEqual({
          name,
          sort: false,
        });
      if (name === 'registration claims' || name === 'registration marker') {
        expect(s.nReturned).toBe(name === 'registration claims' ? 5 : 1);
        expect(s.totalDocsExamined).toBeLessThanOrEqual(5);
      }
    }

    expectIndexedPlan(
      'receipt history',
      await receiptReverseLookupCursor(db.db, id).explain('executionStats'),
      n,
    );
    expect(await receiptReverseLookupCursor(db.db, id).toArray()).toHaveLength(
      4,
    );
    for (const collection of [
      messageCollection,
      assignmentCollection,
    ] as const) {
      expectIndexedPlan(
        collection,
        await deliveryHistoryCursor(db.db, collection, id).explain(
          'executionStats',
        ),
        n,
      );
    }

    const editorQueries = (
      ['confirmation', 'reserved', 'initialization'] as const
    ).map((stage) =>
      applicationRecoveryQuery(
        db.model<ApplicationDocument>('Application'),
        stage,
      ),
    );
    for (const [index, query] of editorQueries.slice(0, 2).entries()) {
      expectIndexedPlan(
        `editor recovery ${index}`,
        await query.clone().explain('executionStats'),
        n,
      );
      expect((await query.clone().exec()).map((r) => String(r._id))).toEqual(
        docs.filter((_, i) => i % 1001 === index + 1).map((r) => String(r._id)),
      );
    }

    expectIndexedPlan(
      'lifecycle recovery',
      await lifecycleRecoveryCursor(db.db).explain('executionStats'),
      n,
    );
    expect(
      (await lifecycleRecoveryCursor(db.db).toArray()).map((r) =>
        String(r._id),
      ),
    ).toEqual(docs.filter((_, i) => i % 1001 === 0).map((r) => String(r._id)));

    // Real schema DDL must retain the old unique ObjectId index while allowing
    // duplicate historical strings. Raw inserts deliberately bypass casting.
    const therapy = db.db.collection('therapyrequests');
    await therapy.insertMany(
      docs.map(() => ({ sourceApplicationId: fresh() })),
    );
    const links = [
      { _id: fresh(), sourceApplicationId: id },
      { _id: fresh(), sourceApplicationId: String(id) },
      { _id: fresh(), sourceApplicationId: String(id) },
    ];
    const requestOnly = { _id: fresh(), sourceApplicationId: fresh() };
    const malformed = { _id: fresh(), sourceApplicationId: null };
    const missingSource = { _id: fresh() };
    await therapy.insertMany([...links, requestOnly, malformed, missingSource]);
    expect(await therapy.listIndexes().toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: sourceApplicationIndexName,
          key: { sourceApplicationId: 1 },
          unique: true,
          partialFilterExpression: {
            sourceApplicationId: { $type: 'objectId' },
          },
        }),
        expect.objectContaining({
          key: { sourceApplicationId: 1, _id: 1 },
          partialFilterExpression: { sourceApplicationId: { $exists: true } },
        }),
      ]),
    );
    await expect(
      therapy.insertOne({ sourceApplicationId: id }),
    ).rejects.toMatchObject({ code: 11000 });
    for (const request of [undefined, requestOnly, malformed, missingSource]) {
      const cursor = () =>
        therapyReverseLookupCursor(db.db, id, request && String(request._id));
      expect((await cursor().toArray()).map((r) => String(r._id))).toEqual(
        [...links, ...(request ? [request] : [])]
          .map((r) => String(r._id))
          .sort(),
      );
      expectIndexedPlan(
        'therapy reverse lookup',
        await cursor().explain('executionStats'),
        n,
      );
    }

    // More than two full pages, with all expiry branches on every page.
    const now = new Date('2026-01-01T00:00:00Z');
    const cutoff = new Date(now.getTime() - 120000);
    const parents = Array.from({ length: 240 }, () => ({
      _id: fresh(),
      creationProtocolVersion: 1,
      initialNotification: { state: 'pending' },
      replyOperation: { key: 'reply' },
    }));
    const messages = parents.map((parent, i) => ({
      _id: fresh(),
      applicationId: parent._id,
      createdAt: new Date(now.getTime() - i),
      replyEffect: 'pending',
      notification: { state: 'pending' },
      status: 'sending',
      ...(i % 4 === 0
        ? { claimedAt: new Date(cutoff.getTime() - 1) }
        : i % 4 === 1
        ? { claimedAt: cutoff }
        : i % 4 === 2
        ? { claimedAt: null }
        : {}),
    }));
    const hidden = {
      _id: fresh(),
      creationProtocolVersion: 1,
      initialNotification: { state: 'pending' },
      trash: { at: now },
    };
    await apps.insertMany([
      ...[...parents].reverse(),
      hidden,
      { ...parents[0], _id: fresh(), intakePending: { startedAt: now } },
      {
        _id: fresh(),
        creationProtocolVersion: 0,
        initialNotification: { state: 'pending' },
      },
    ]);
    await msgs.insertMany([
      ...[...messages].reverse(),
      {
        _id: fresh(),
        status: 'sending',
        claimedAt: new Date(cutoff.getTime() + 1),
      },
      { _id: fresh(), status: 'sent', claimedAt: cutoff },
    ]);
    // The editor's initialization cursor includes trash; the messaging page
    // intentionally does not. Explain both real source policies independently.
    expectIndexedPlan(
      'editor initialization',
      await editorQueries[2].clone().explain('executionStats'),
      n,
    );
    expect(
      (await editorQueries[2].clone().exec()).map((r) => String(r._id)),
    ).toEqual([...parents, hidden].map((r) => String(r._id)).sort());
    const queues: MessageRecoveryQueue[] = [
      'reply_parents',
      'pending_replies',
      'creation_notifications',
      'reply_notifications',
      'expired_messages',
    ];
    for (const queue of queues) {
      const expected =
        queue === 'reply_parents' || queue === 'creation_notifications'
          ? parents
          : messages;
      let after: Types.ObjectId | undefined;
      for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
        const page = messageRecoveryPage(queue, after, now);
        expect(page.sort).toEqual({ _id: 1 });
        expect(page.limit).toBe(100);
        const cursor = () =>
          db.db
            .collection(page.collection)
            .find(page.filter)
            .sort(page.sort)
            .limit(page.limit);
        // Expiry uses Mongoose in production; explain that cast query too.
        const explain =
          queue === 'expired_messages'
            ? await db
                .model('Message')
                .find(page.filter)
                .sort(page.sort)
                .limit(page.limit)
                .lean()
                .explain('executionStats')
            : await cursor().explain('executionStats');
        expectIndexedPlan(`${queue} page ${pageNumber + 1}`, explain, n);
        const rows = await cursor().toArray();
        expect(rows.map((r) => String(r._id))).toEqual(
          expected
            .slice(pageNumber * 100, (pageNumber + 1) * 100)
            .map((r) => String(r._id)),
        );
        after = rows[rows.length - 1]._id;
      }
    }

    // These are the three production recovery callers' kind sets. Recovery is
    // a batchSize(100) cursor, not a limit(100) page: later batches must survive.
    const kindSets = [
      ['message_queue', 'message_claim', 'notification', 'reconciliation'],
      ['notification_dispatch', 'notification_custom'],
      ['assignment_claim'],
    ];
    for (const kinds of kindSets) {
      const eligible = kinds.flatMap((kind) =>
        Array.from({ length: 105 }, (_, i) => ({
          _id: fresh(),
          deliveryOperation: { kind, ...(i % 2 ? { uncertain: false } : {}) },
        })),
      );
      await apps.insertMany([
        ...[...eligible].reverse(),
        ...kinds.flatMap((kind) => [
          { _id: fresh(), deliveryOperation: { kind, uncertain: true } },
          {
            _id: fresh(),
            deliveryOperation: { kind },
            intakePending: { startedAt: now },
          },
        ]),
      ]);
      const cursor = () => deliveryRecoveryCursor(db.db, kinds);
      expectIndexedPlan(
        'delivery ' + kinds.join(','),
        await cursor().explain('executionStats'),
        n,
      );
      expect((await cursor().toArray()).map((r) => String(r._id))).toEqual(
        eligible.map((r) => String(r._id)).sort(),
      );
    }
  } finally {
    await db.dropDatabase();
    await db.close();
  }
}, 30000);

// Exercise the real Nest bootstrap hook, both connections and MongoDB DDL.
// Exercise the messaging startup hook without running the actual deliveries.
async function withRegistrationStartup(
  run: (db: Connection, app: INestApplication) => Promise<void>,
  autoIndex = true,
) {
  const url = new URL(inboxTestUrl());
  url.pathname = '/inbox_startup_' + fresh() + '_test';
  const input = mongoConnectionInput(url.toString(), {
    directConnection: true,
    autoIndex,
    serverSelectionTimeoutMS: 5000,
  });
  const db = await createConnection(input.uri, input.options).asPromise();
  let store: RegistrationConnection;
  let app: INestApplication;
  try {
    store = await openRegistrationConnection(db, input);
    const module = await Test.createTestingModule({
      providers: [
        {
          provide: ApplicationMessagesService,
          useValue: Object.assign(
            Object.create(ApplicationMessagesService.prototype),
            {
              messageModel: { db },
              sweep: jest.fn().mockResolvedValue(undefined),
            },
          ),
        },
        { provide: RegistrationConnection, useValue: store },
        EventRegistrationService,
      ],
    }).compile();
    app = module.createNestApplication();
    await run(db, app);
  } finally {
    // assertReady uses Promise.all: the other model may still be building
    // after one rejects. Drain both before dropping this disposable database.
    await Promise.allSettled(Object.values(db.models).map((m) => m.init()));
    try {
      await app?.close();
    } finally {
      await store?.connection.close();
      try {
        await db.dropDatabase();
      } finally {
        await db.close();
      }
    }
  }
}

describe('registration startup index gate', () => {
  it('builds current indexes alongside the default-named planned index from develop', async () => {
    await withRegistrationStartup(async (db, app) => {
      // develop declares Planned first, then RegistrationOpen with the same
      // default name. Reproduce the successful first DDL, not both declarations.
      const events = db.db.collection('events');
      await expect(
        events.createIndex(
          { domainId: 1, startAt: 1 },
          { partialFilterExpression: { status: EventStatus.Planned } },
        ),
      ).resolves.toBe('domainId_1_startAt_1');
      await expect(app.init()).resolves.toBe(app);
      expect(app.get(ApplicationMessagesService).sweep).toHaveBeenCalled();
      const indexes = await events.listIndexes().toArray();
      expect(indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'domainId_1_startAt_1',
            key: { domainId: 1, startAt: 1 },
            partialFilterExpression: { status: EventStatus.Planned },
          }),
          expect.objectContaining({
            name: 'domain_start_registration_open',
            key: { domainId: 1, startAt: 1 },
            partialFilterExpression: { status: EventStatus.RegistrationOpen },
          }),
        ]),
      );
      for (const [collection, field] of [
        ['applications', 'intakePending'],
        ['events', 'registrationOperation'],
      ]) {
        expect(
          await db.db.collection(collection).listIndexes().toArray(),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: field + '.startedAt_1',
              key: { [field + '.startedAt']: 1 },
              partialFilterExpression: { [field]: { $exists: true } },
            }),
          ]),
        );
      }
    });
  }, 30000);

  it.each([
    'unfiltered event',
    'registration-open event',
    'application options',
  ])(
    'rejects startup on a legacy index conflict: %s',
    async (variant) => {
      await withRegistrationStartup(async (db, app) => {
        if (variant === 'application options') {
          await db.db.collection('applications').createIndex({ activeSave: 1 });
        } else {
          await db.db.collection('events').createIndex(
            { domainId: 1, startAt: 1 },
            variant === 'registration-open event'
              ? {
                  partialFilterExpression: {
                    status: EventStatus.RegistrationOpen,
                  },
                }
              : {},
          );
        }
        await expect(app.init()).rejects.toMatchObject({
          code: expect.any(Number),
          codeName: expect.stringMatching(/^Index(Options|KeySpecs)Conflict$/),
        });
      });
    },
    30000,
  );

  it('propagates duplicate-key failure from primary model initialization', async () => {
    await withRegistrationStartup(async (db, app) => {
      const domainId = fresh();
      await db.db.collection('events').insertMany([
        { domainId, slug: 'duplicate' },
        { domainId, slug: 'duplicate' },
      ]);
      await expect(app.init()).rejects.toMatchObject({ code: 11000 });
    });
  }, 30000);

  it.each([
    ['applications', 'intakePending.startedAt_1'],
    ['events', 'registrationOperation.startedAt_1'],
  ])(
    'rejects startup without %s recovery index',
    async (collection, name) => {
      await withRegistrationStartup(async (db, app) => {
        await db.model('Application', applicationSchema).createIndexes();
        await db.model('DomainEvent', domainEventSchema).createIndexes();
        // Only a fresh isolated test database is modified. autoIndex:false
        // models an externally provisioned catalogue; init must not repair it.
        await db.db.collection(collection).dropIndex(name);
        await expect(app.init()).rejects.toThrow(
          'Registration recovery index is not ready',
        );
        expect(
          app.get(ApplicationMessagesService).sweep,
        ).not.toHaveBeenCalled();
        expect(
          await db.db.collection(collection).listIndexes().toArray(),
        ).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ name })]),
        );
      }, false);
    },
    30000,
  );
});
