import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorage } from '@nestjs/throttler';
import { hash } from 'bcrypt';
import { Types } from 'mongoose';
import { Role } from '@/roles/enums/roles.enum';
import { UsersService } from '@/users/users.service';
import { AuthService } from '@/auth/auth.service';
import { mongoDescribe } from './therapy-client-request-archive.fixture';
import {
  InboxFixture,
  inboxFixture,
  intake,
  web,
} from './applications-inbox.fixture';

mongoDescribe('Admin role with password login, real guards and MongoDB', () => {
  let f: InboxFixture, original: string, id: string, jwt: JwtService;
  const password = randomUUID();
  const get = (token: string, path = '/users/me') =>
    f.http().get(path).auth(token, { type: 'bearer' });
  const post = (token: string, role: unknown) =>
    f
      .http()
      .post('/auth/admin-role')
      .auth(token, { type: 'bearer' })
      .send({ role });
  const update = (fields: object) =>
    f.peer
      .collection('users')
      .updateOne({ _id: new Types.ObjectId(id) }, { $set: fields });
  const claims = () => ({
    userId: id,
    clientName: web.name,
    authMethod: 'password',
    webCredentialVersion: 0,
  });
  beforeAll(async () => {
    f = await inboxFixture({ rateLimit: true });
    id = f.actors.admin.id;
    jwt = f.app.get(JwtService);
    await update({
      login: 'switcher',
      password: await hash(password, 4),
      roles: ['admin', 'accountant'],
    });
    original = (
      await f
        .http()
        .post('/auth/login/user')
        .send({ apiClient: web, user: { login: 'switcher', password } })
        .expect(200)
    ).body.auth_token;
  }, 30000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await f?.close();
  });

  it('uses one owner lookup, one user budget and an isolated projection for each selected role', async () => {
    const calls = jest.spyOn(f.app.get(UsersService), 'getSessionUser');
    const profile = await get(original)
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    expect(calls).toHaveBeenCalledTimes(1);
    expect(profile.body.switchableRoles).toEqual(
      Object.values(Role).filter((role) => role !== Role.Admin),
    );
    expect(profile.body.roles).toEqual(['admin', 'accountant']);
    const increment = jest.spyOn(
      f.app.get<ThrottlerStorage>(ThrottlerStorage),
      'increment',
    );
    for (const role of profile.body.switchableRoles) {
      calls.mockClear();
      const { body } = await post(original, role)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(calls).toHaveBeenCalledTimes(1);
      const user = await calls.mock.results[0].value;
      expect(body).toMatchObject({ actorId: id, role });
      const signed = jwt.verify(body.auth_token);
      expect(signed).toMatchObject({
        sub: id,
        purpose: 'admin-role',
        activeRole: role,
        exp: jwt.verify(original).exp,
      });
      expect(signed).not.toHaveProperty('userId');
      expect(signed).not.toHaveProperty('roles');
      increment.mockClear();
      await get(original).expect(200);
      const response = await get(body.auth_token).expect(200);
      expect(increment).toHaveBeenCalledTimes(2);
      expect(increment.mock.calls[0][0]).toBe(increment.mock.calls[1][0]);
      expect(user.roles).toEqual(['admin', 'accountant']);
      expect(response.body).toMatchObject({ _id: id, roles: [role] });
      expect(response.body).not.toHaveProperty('switchableRoles');
      await get(body.auth_token, '/auth/check-token').expect(200);
      await post(body.auth_token, 'user').expect(403);
      await f
        .http()
        .post('/auth/refresh-token')
        .auth(body.auth_token, { type: 'bearer' })
        .expect(403);
      await get(body.auth_token, '/applications/inbox-count').expect(
        role === 'editor' ? 200 : 403,
      );
    }
    const list = (await get(original, '/users').expect(200)).body;
    expect(list.every((u: object) => !('switchableRoles' in u))).toBe(true);
  });
  it('persists permitted writes under the real actor and logs only approved fields', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log');
    const { auth_token: token } = (await post(original, 'editor').expect(200))
      .body;
    const profile = await f
      .http()
      .patch('/users/me')
      .auth(token, { type: 'bearer' })
      .send({ name: 'Synthetic owner' })
      .expect(200);
    expect(profile.body.roles).toEqual(['editor']);
    expect(profile.body).not.toHaveProperty('switchableRoles');
    const user = await f.peer
      .collection('users')
      .findOne({ _id: new Types.ObjectId(id) });
    expect(user).toMatchObject({
      name: 'Synthetic owner',
      roles: ['admin', 'accountant'],
    });
    const application = (
      await f.http().post('/applications').send(intake(f)).expect(201)
    ).body._id;
    const requestId = randomUUID();
    await f
      .http()
      .patch('/applications/' + application + '?private=value')
      .auth(token, { type: 'bearer' })
      .set('x-request-id', requestId)
      .send({ note: 'Synthetic private note', operationId: randomUUID() })
      .expect(200);
    await f
      .http()
      .post('/applications/' + application + '/trash')
      .auth(token, { type: 'bearer' })
      .send({})
      .expect(403);
    const row = await f.peer
      .collection('applications')
      .findOne({ _id: new Types.ObjectId(application) });
    expect(String(row.notes[0].authorId)).toBe(id);
    expect(row.trash).toBeUndefined();
    const events = audit.mock.calls
      .map(([s]) => s)
      .filter((s) => typeof s === 'string' && s.includes('auth.admin_role.'))
      .map((s) => JSON.parse(s));
    expect(events).toEqual(
      expect.arrayContaining([
        {
          event: 'auth.admin_role.issued',
          actorId: id,
          role: 'editor',
          route: '/auth/admin-role',
          status: 200,
          requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        },
        {
          event: 'auth.admin_role.mutation',
          actorId: id,
          role: 'editor',
          route: '/applications/:id',
          status: 200,
          requestId,
        },
        {
          event: 'auth.admin_role.mutation',
          actorId: id,
          role: 'editor',
          route: '/applications/:id/trash',
          status: 403,
          requestId: expect.any(String),
        },
      ]),
    );
  });
  it('rejects invalid bodies, mixed formats and ineligible sessions, but preserves normal refresh', async () => {
    for (const body of [
      {},
      { role: 'admin' },
      { role: 'missing' },
      { role: ['editor'] },
      { role: 'editor', other: true },
    ]) {
      await f
        .http()
        .post('/auth/admin-role')
        .auth(original, { type: 'bearer' })
        .send(body)
        .expect(400);
    }
    for (const payload of [
      { userId: id },
      { userId: id, authMethod: 'telegram', clientName: web.name },
      { ...claims(), clientName: 'other' },
      { ...claims(), userId: f.actors.user.id },
    ]) {
      const token = jwt.sign(payload);
      expect((await get(token).expect(200)).body).not.toHaveProperty(
        'switchableRoles',
      );
      await post(token, 'editor').expect(403);
    }
    for (const extra of [
      { sub: id },
      { activeRole: 'editor' },
      { purpose: 'other' },
      { purpose: 'admin-role', sub: id, activeRole: 'editor' },
    ])
      await get(jwt.sign({ ...claims(), ...extra })).expect(401);
    const refreshed = await f
      .http()
      .post('/auth/refresh-token')
      .auth(original, { type: 'bearer' })
      .expect(200);
    await post(refreshed.body.auth_token, 'user').expect(200);
  });
  it('caps expiry and refuses a missing or already exhausted lifetime', async () => {
    const short = jwt.sign(claims(), { expiresIn: 10 });
    const result = await post(short, 'user').expect(200);
    expect(jwt.verify(result.body.auth_token).exp).toBe(jwt.verify(short).exp);
    const noExpiry = new JwtService({ secret: process.env.JWT_SECRET }).sign(
      claims(),
    );
    await post(noExpiry, 'editor').expect(403);
    const signer = f.app.get(AuthService);
    for (const originalExp of [undefined, NaN, Math.floor(Date.now() / 1000)]) {
      await expect(
        signer.issueAdminRole(
          {
            userContext: { ...claims(), roles: ['admin'] },
            originalExp,
          } as any,
          Role.User,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });
  it('honours role removal, revocation before issue and during use, and password rotation', async () => {
    const token = (await post(original, 'user').expect(200)).body.auth_token;
    const { iat, exp, ...working } = jwt.verify(token);
    await get(jwt.sign({ ...working, activeRole: 'removed' })).expect(403, {
      code: 'ADMIN_ROLE_UNAVAILABLE',
    });
    await get(original).expect(200);
    await update({ roles: ['user'] });
    await post(original, 'editor').expect(403);
    await get(token).expect(403, { code: 'ADMIN_ROLE_REVOKED' });
    expect((await get(original)).body).not.toHaveProperty('switchableRoles');
    await update({ roles: ['admin'] });
    await f
      .http()
      .post('/users/me/password')
      .auth(token, { type: 'bearer' })
      .send({ currentPassword: password, newPassword: randomUUID() })
      .expect(204);
    await get(original).expect(401);
    await get(token).expect(401);
  });
});
