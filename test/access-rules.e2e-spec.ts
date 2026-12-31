import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { oid } from '@/psychologists/course-records';
import request from 'supertest';
import { ApplicationsController } from '@/applications/applications.controller';
import { ApplicationsService } from '@/applications/applications.service';
import { Application } from '@/applications/schemas/application.schema';
import { ApplicationAssignmentDelivery } from '@/applications/schemas/application-assignment-delivery.schema';
import { Booking } from '../src/booking-system/bookings/schemas/booking.schema';
import { Company } from '../src/booking-system/companies/schemas/company.schema';
import { Room } from '../src/booking-system/rooms/schemas/room.schema';
import { Schedule } from '../src/booking-system/schedules/schemas/schedule.schema';
import { Notification } from '../src/notifications/schemas/notification.schema';
import { Psychologist } from '../src/psychologists/schemas/psychologist.schema';
import { TherapyRequest } from '../src/therapy-requests/schemas/therapy-request.schema';
import { TherapySession } from '../src/therapy-sessions/schemas/therapy-session.schema';
import { User } from '../src/users/schemas/user.schema';
import { emptyCursor, TestAppModule } from './test-app.module';

// Access rules through the real global and module guards. Models are mocked
// with chainable queries; only the data the guards look at is modelled.

const id = (n: number) => n.toString(16).padStart(24, '0');
const ADMIN = id(1);
const EDITOR = id(2);
const PLAIN = id(3);
const P1_USER = id(4);
const P2_USER = id(5);
const DELETED = id(6);
const ACCOUNTANT = id(7);
const EDITOR_ACCOUNTANT = id(8);
const P1 = id(11);
const P2 = id(12);
const REQUEST_OF_P2 = id(21);
const LINKED_REQUEST_OF_P2 = id(22);
const SOURCE_APPLICATION = id(23);

const users: Record<string, { _id: string; roles: string[] }> = {
  [ADMIN]: { _id: ADMIN, roles: ['user', 'admin'] },
  [EDITOR]: { _id: EDITOR, roles: ['user', 'editor'] },
  [PLAIN]: { _id: PLAIN, roles: ['user'] },
  [P1_USER]: { _id: P1_USER, roles: ['user', 'psychologist'] },
  [P2_USER]: { _id: P2_USER, roles: ['user', 'psychologist'] },
  [ACCOUNTANT]: { _id: ACCOUNTANT, roles: ['user', 'accountant'] },
  [EDITOR_ACCOUNTANT]: {
    _id: EDITOR_ACCOUNTANT,
    roles: ['user', 'editor', 'accountant'],
  },
};
const psychologistsByUser: Record<string, { _id: string }> = {
  [P1_USER]: { _id: P1 },
  [P2_USER]: { _id: P2 },
};

// A query that accepts any chained call and resolves to `value`.
function query(value: unknown): any {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'exec') return () => Promise.resolve(value);
        if (prop === 'then') {
          return (resolve: any, reject: any) =>
            Promise.resolve(value).then(resolve, reject);
        }
        return () => query(value);
      },
    },
  );
}

function model(handlers: Record<string, (...args: any[]) => unknown> = {}) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        // Not thenable, or Nest would await the provider value forever.
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        if (prop === 'db')
          return {
            db: {
              collection: (name: string) => ({
                find: (filter?: Record<string, any>) => {
                  const source = oid(SOURCE_APPLICATION);
                  const rows = [];
                  if (
                    name === 'applications' &&
                    filter?.$or?.some((clause) =>
                      clause['handoff.requestId']?.$in?.includes(
                        LINKED_REQUEST_OF_P2,
                      ),
                    )
                  ) {
                    rows.push({
                      _id: source,
                      handoff: {
                        requestId: LINKED_REQUEST_OF_P2,
                        psychologistId: P2,
                        state: 'awaiting',
                        revision: 1,
                      },
                    });
                  } else if (
                    name === 'therapyrequests' &&
                    filter?.sourceApplicationId?.$in?.includes(
                      SOURCE_APPLICATION,
                    )
                  ) {
                    rows.push({
                      _id: oid(LINKED_REQUEST_OF_P2),
                      sourceApplicationId: source,
                    });
                  }
                  return {
                    ...emptyCursor,
                    collation() {
                      return this;
                    },
                    toArray: async () => rows,
                  };
                },
                findOne: async (filter?: Record<string, unknown>) => {
                  if (name === 'therapyrequests') {
                    if (String(filter?._id) === LINKED_REQUEST_OF_P2) {
                      return {
                        _id: oid(LINKED_REQUEST_OF_P2),
                        psychologist: oid(P2),
                        accepted: false,
                        sourceApplicationId: oid(SOURCE_APPLICATION),
                        websiteHandoff: { state: 'awaiting', revision: 1 },
                      };
                    }
                    return filter?.sourceApplicationId
                      ? null
                      : {
                          _id: REQUEST_OF_P2,
                          psychologist: P2,
                          accepted: false,
                        };
                  }
                  if (name === 'psychologists')
                    return { _id: P2, user: P2_USER };
                  if (name === 'users') return { _id: P2_USER };
                  return null;
                },
                aggregate: () => ({ toArray: async () => [] }),
              }),
            },
          };
        const handler = handlers[prop];
        return (...args: unknown[]) =>
          query(handler ? handler(...args) : prop === 'find' ? [] : null);
      },
    },
  );
}

describe('Access rules (e2e)', () => {
  let app: INestApplication;
  let tokenFor: (userId: string) => string;

  beforeAll(async () => {
    const builder = Test.createTestingModule({
      imports: [TestAppModule],
      controllers: [ApplicationsController],
      providers: [
        {
          provide: ApplicationsService,
          useValue: {
            countInbox: () => Promise.resolve(126),
            coordinatorCandidates: () =>
              Promise.resolve([
                {
                  id: P1_USER,
                  name: 'Synthetic candidate',
                  roles: ['psychologist'],
                  telegramLinked: false,
                },
              ]),
          },
        },
      ],
    });
    const overrides: Array<[string, unknown]> = [
      [
        User.name,
        model({
          findById: (userId: string) =>
            users[userId]
              ? { ...users[userId], $clone: () => ({ ...users[userId] }) }
              : null,
          findOneAndUpdate: (filter: {
            _id: string;
            roles?: { $nin: string[] };
          }) => {
            const target = users[filter._id];
            return target &&
              !target.roles.some((role) => filter.roles?.$nin.includes(role))
              ? target
              : null;
          },
        }),
      ],
      [
        Psychologist.name,
        model({
          findOne: (filter: { user?: string }) =>
            psychologistsByUser[String(filter?.user)] ?? null,
        }),
      ],
      [
        TherapyRequest.name,
        model({
          findById: (requestId: string) =>
            requestId === REQUEST_OF_P2
              ? {
                  _id: REQUEST_OF_P2,
                  psychologist: P2,
                  toObject: () => ({ _id: REQUEST_OF_P2, psychologist: P2 }),
                }
              : null,
        }),
      ],
      [TherapySession.name, model()],
      [Application.name, model()],
      [ApplicationAssignmentDelivery.name, { find: () => emptyCursor }],
      [Notification.name, model()],
      [Booking.name, model()],
      [Company.name, model()],
      [Room.name, model()],
      [Schedule.name, model()],
    ];
    for (const [name, value] of overrides) {
      builder.overrideProvider(getModelToken(name)).useValue(value);
    }

    app = (await builder.compile()).createNestApplication();
    await app.init();

    const jwt = app.get(JwtService);
    // Token roles are deliberately wrong: guards must use database roles.
    tokenFor = (userId) => jwt.sign({ userId, roles: ['admin'] });
  });

  afterAll(async () => {
    await app.close();
  });

  it.each([
    [ADMIN, 200],
    [EDITOR, 200],
    [P1_USER, 403],
    [ACCOUNTANT, 403],
  ] as const)(
    'keeps the coordinator directory administrative for %s',
    async (userId, status) => {
      await request(app.getHttpServer())
        .get('/applications/coordinator-candidates')
        .set('Authorization', `Bearer ${tokenFor(userId)}`)
        .expect(status);
    },
  );

  it('restricts a selected psychologist and denies unmarked editor routes', async () => {
    const previous = process.env.WEB_CLIENT_NAME;
    process.env.WEB_CLIENT_NAME = 'access-web';
    const old = users[ADMIN].roles;
    users[ADMIN].roles = ['admin', 'editor', 'psychologist'];
    try {
      const sign = (activeRole: string) =>
        app.get(JwtService).sign({
          purpose: 'admin-role',
          sub: ADMIN,
          authMethod: 'password',
          webCredentialVersion: 0,
          clientName: 'access-web',
          activeRole,
        });
      const http = request(app.getHttpServer());
      await http
        .put('/users/' + PLAIN)
        .auth(sign('editor'), { type: 'bearer' })
        .send({ name: 'Blocked' })
        .expect(403);
      await http
        .get('/psychologists/me/clients')
        .auth(sign('psychologist'), { type: 'bearer' })
        .expect(403);
      await http
        .get('/booking-system/bookings')
        .auth(sign('tenant'), { type: 'bearer' })
        .expect(403);
      await http
        .get('/therapy-request-analytics/requests/' + REQUEST_OF_P2)
        .auth(sign('accountant'), { type: 'bearer' })
        .expect(403);
      await http
        .get('/applications/inbox-count')
        .auth(sign('editor'), { type: 'bearer' })
        .expect(200);
    } finally {
      users[ADMIN].roles = old;
      if (previous === undefined) delete process.env.WEB_CLIENT_NAME;
      else process.env.WEB_CLIENT_NAME = previous;
    }
  });

  it('requires authentication for administrative candidates', () =>
    request(app.getHttpServer())
      .get('/applications/coordinator-candidates')
      .expect(401));

  it.each([ADMIN, EDITOR, EDITOR_ACCOUNTANT])(
    'routes inbox-count to the static handler for %s',
    async (userId) => {
      await request(app.getHttpServer())
        .get('/applications/inbox-count?limit=1&offset=100&status=archived')
        .set('Authorization', `Bearer ${tokenFor(userId)}`)
        .expect(200, { count: 126 });
    },
  );

  it.each([ACCOUNTANT, PLAIN, P1_USER])(
    'denies inbox-count for %s without an inbox role',
    async (userId) => {
      await request(app.getHttpServer())
        .get('/applications/inbox-count')
        .set('Authorization', `Bearer ${tokenFor(userId)}`)
        .expect(403);
    },
  );

  it('requires authentication for the inbox count', async () => {
    await request(app.getHttpServer())
      .get('/applications/inbox-count')
      .expect(401);
  });

  it.each([ADMIN, EDITOR, P2_USER])(
    'denies linked reads and mutations for a web session (%s)',
    async (userId) => {
      const api = request(app.getHttpServer());
      const url = `/therapy-requests/linked/${LINKED_REQUEST_OF_P2}`;
      const authorization = `Bearer ${tokenFor(userId)}`;
      await api
        .get(url)
        .set('Authorization', authorization)
        .query({ owner: P2, revision: 1 })
        .expect(403);
      await api
        .post(url)
        .set('Authorization', authorization)
        .send({ owner: P2, revision: 1, action: 'accept' })
        .expect(403);
    },
  );

  const genericRequestPath = `/therapy-requests/${LINKED_REQUEST_OF_P2}`;
  const expectedVersion = '0'.repeat(64);
  it.each([
    ['post', '/accept', {}, 'handoff_selection_required'],
    ['post', '/reject', {}, 'handoff_selection_required'],
    ['put', '', { psychologist: P1 }, 'use_website_handoff'],
    ['post', '/archive', { expectedVersion }, 'use_website_handoff'],
    ['post', '/restore', { expectedVersion }, 'use_website_handoff'],
  ] as const)(
    'rejects generic %s %s on a linked request',
    async (method, path, body, code) => {
      const api = request(app.getHttpServer());
      const response = await api[method](genericRequestPath + path)
        .set('Authorization', `Bearer ${tokenFor(ADMIN)}`)
        .send(body)
        .expect(409);
      expect(response.body).toMatchObject({ code });
    },
  );

  const contactsUpdate = {
    contacts: [{ network: 'telegram', id: '999', username: 'taker' }],
  };

  it.each([
    ['GET', '/psychologists', PLAIN, 403, null],
    ['GET', '/psychologists', ADMIN, 200, null],
    ['GET', '/booking-system/bookings', PLAIN, 403, null],
    ['GET', '/booking-system/bookings', ADMIN, 200, null],
    ['GET', '/users/me', DELETED, 401, null],
    [
      'POST',
      '/users/me/password',
      PLAIN,
      403,
      { currentPassword: 'old', newPassword: 'fresh' },
    ],
    [
      'PUT',
      '/users/' + ADMIN.toUpperCase(),
      ADMIN,
      403,
      { login: 'changed', password: 'temporary', roles: [] },
    ],
    ['GET', '/users/' + ADMIN + '/password-setup', ADMIN, 403, null],
    ['GET', '/users/' + PLAIN + '/password-setup', EDITOR, 403, null],
    ['PUT', '/users/' + PLAIN, ADMIN, 400, { password: 'temporary' }],
    [
      'PUT',
      '/users/' + PLAIN,
      EDITOR,
      200,
      { name: 'ordinary', descr: 'description' },
    ],
    ['PUT', '/users/' + EDITOR_ACCOUNTANT, EDITOR, 403, { name: 'privileged' }],
    ['PUT', '/users/' + PLAIN, ACCOUNTANT, 403, { name: 'private' }],
    ['PUT', `/users/${P1_USER}`, EDITOR, 403, contactsUpdate],
    ['PUT', `/users/${P1_USER}`, ADMIN, 200, contactsUpdate],
    [
      'GET',
      `/therapy-sessions/statistic/psychologist/${P2}/from/0/to/1`,
      EDITOR,
      403,
      null,
    ],
    [
      'GET',
      `/therapy-sessions/statistic/psychologist/${P2}/from/0/to/1`,
      ADMIN,
      200,
      null,
    ],
    ['GET', `/therapy-requests/${REQUEST_OF_P2}`, P1_USER, 403, null],
    ['GET', `/therapy-requests/${REQUEST_OF_P2}`, P2_USER, 200, null],
    ['GET', `/therapy-requests/${REQUEST_OF_P2}`, ADMIN, 200, null],
    ['POST', '/users', EDITOR, 403, { name: 'New', ...contactsUpdate }],
    ['GET', '/booking-system/bookings', EDITOR, 403, null],
    ['GET', '/therapy-request-analytics/filters', ADMIN, 200, null],
    ['GET', '/therapy-request-analytics/filters', ACCOUNTANT, 200, null],
    ['GET', '/therapy-request-analytics/filters', EDITOR, 403, null],
    [
      'GET',
      `/therapy-request-analytics/requests/${REQUEST_OF_P2}`,
      ADMIN,
      200,
      null,
    ],
    [
      'GET',
      `/therapy-request-analytics/requests/${REQUEST_OF_P2}`,
      ACCOUNTANT,
      403,
      null,
    ],
    [
      'PUT',
      `/therapy-request-analytics/requests/${REQUEST_OF_P2}`,
      ADMIN,
      200,
      { analyticsReviewRequired: false },
    ],
    [
      'PUT',
      `/therapy-request-analytics/requests/${REQUEST_OF_P2}`,
      ACCOUNTANT,
      403,
      { analyticsReviewRequired: false },
    ],
    [
      'PUT',
      `/therapy-requests/${REQUEST_OF_P2}`,
      P1_USER,
      403,
      { psychologist: P1 },
    ],
    ['GET', '/therapy-sessions/statistic/from/0/to/1', ACCOUNTANT, 200, null],
    ['GET', '/therapy-sessions/statistic/from/0/to/1', EDITOR, 403, null],
  ] as Array<[string, string, string, number, object | null]>)(
    '%s %s as %s -> %i',
    async (method, path, userId, status, body) => {
      const call = request(app.getHttpServer())
        [method.toLowerCase() as 'get' | 'put' | 'post'](path)
        .set('Authorization', `Bearer ${tokenFor(userId)}`);

      await (body ? call.send(body) : call).expect(status);
    },
  );

  it('rate limits logins per client IP through the global throttler', async () => {
    const server = app.getHttpServer();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const response = await request(server).post('/auth/login/user').send({});
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 10).every((status) => status !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});
