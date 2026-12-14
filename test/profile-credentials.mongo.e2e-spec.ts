import { Connection, Model, Types } from 'mongoose';
import { ForbiddenException, ConflictException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { UsersService } from '@/users/users.service';
import { UsersController } from '@/users/users.controller';
import { User, userSchema } from '@/users/schemas/user.schema';
import { AuthService } from '@/auth/auth.service';
import { ApiClientsService } from '@/api-clients/api-clients.service';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import { Role } from '@/roles/enums/roles.enum';
import {
  connect,
  databaseUrl,
  mongoDescribe,
} from './therapy-client-request-archive.fixture';

mongoDescribe('Profile credentials on standalone MongoDB', () => {
  let connection: Connection,
    model: Model<User>,
    users: UsersService,
    auth: AuthService;
  const client = { name: 'profile-test', password: 'test-client' };
  const jwt = new JwtService({ secret: 'test-profile-signing-key' });
  const create = async (login?: string, roles = [Role.User]) =>
    model.create({ name: 'Before', roles, ...(login ? { login } : {}) });
  const issue = async (id: string, login: string, password: string) => {
    const { expectedCredentialVersion, expectedLogin } =
      await users.passwordSetup(id);
    await users.update(id, {
      login,
      password,
      expectedCredentialVersion,
      expectedLogin,
    });
  };
  const challenge = async (login: string, password: string) => {
    try {
      await auth.signInByAuthUser(client, { login, password });
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      const data = (error as ForbiddenException).getResponse() as {
        code: string;
        passwordChangeUserId: string;
        passwordChangeVersion: number;
      };
      expect(data.code).toBe('PASSWORD_CHANGE_REQUIRED');
      expect(data).not.toHaveProperty('auth_token');
      return {
        passwordChangeUserId: data.passwordChangeUserId,
        passwordChangeVersion: data.passwordChangeVersion,
      };
    }
    throw Error('Missing challenge');
  };
  beforeAll(async () => {
    connection = await connect(databaseUrl());
    model = connection.model(User.name, userSchema);
    await model.init();
    users = new UsersService(model);
    auth = new AuthService(
      { findOne: () => client } as unknown as ApiClientsService,
      jwt,
      users,
    );
  });
  afterAll(async () => {
    await connection.dropDatabase();
    await connection.close();
  });
  it.each([null, ' ', 'active'])(
    'rejects stale expectedLogin %p even when the version matches',
    async (old) => {
      const user = await create(old);
      const id = String(user._id),
        setup = await users.passwordSetup(id);
      await users.update(id, { login: 'changed-' + id });
      await expect(
        users.update(id, {
          password: 'candidate',
          login: 'initial-' + id,
          ...setup,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      const stored = await users.getSessionUser(id, true);
      expect(stored.password).toBeUndefined();
      expect(stored.webCredentialVersion).toBeUndefined();
      expect(stored.login).toBe('changed-' + id);
    },
  );
  it('makes exactly one login assignment and does not partially rotate the losing account', async () => {
    const ids = await Promise.all(
      [create(), create()].map(async (row) => String((await row)._id)),
    );
    const results = await Promise.allSettled(
      ids.map((id) => issue(id, 'contested', 'temporary')),
    );
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const loser = await users.getSessionUser(
      ids[results.findIndex((x) => x.status === 'rejected')],
      true,
    );
    expect(loser.password).toBeUndefined();
    expect(loser.webCredentialVersion).toBeUndefined();
  });
  it('uses only the assigned web login after rotation and keeps the Telegram identity', async () => {
    const old = 'telegram_name';
    const login = 'assigned_login';
    const telegramId = '456789';
    const user = await model.create({
      name: 'Test',
      roles: [Role.User],
      telegramId,
      contacts: [
        { network: SocialNetworks.Telegram, id: telegramId, username: old },
      ],
      password: await bcrypt.hash('legacy', 4),
    });
    const id = String(user._id);
    expect(
      (await users.getByAuthUser({ login: old, password: 'legacy' })).login,
    ).toBe(old);
    await issue(id, login, 'temporary');
    const markers = await challenge(login, 'temporary');
    await auth.signInByAuthUser(client, {
      login,
      password: 'temporary',
      newPassword: 'personal',
      ...markers,
    });
    expect(
      await users.getByAuthUser({ login: old, password: 'personal' }),
    ).toBeNull();
    expect(
      String((await users.getByAuthUser({ login, password: 'personal' }))._id),
    ).toBe(id);
    expect(String((await users.getByTelegramId(telegramId))._id)).toBe(id);
  });
  it('rejects old challenges after reissuing the same password and consumes a current challenge once', async () => {
    const id = String((await create())._id),
      login = 'twice';
    await issue(id, login, 'temp');
    const old = await challenge(login, 'temp');
    await issue(id, login, 'temp');
    const submit = (markers: typeof old) =>
      auth.signInByAuthUser(client, {
        login,
        password: 'temp',
        newPassword: 'personal',
        ...markers,
      });
    await expect(submit(old)).rejects.toBeInstanceOf(ConflictException);
    const next = await challenge(login, 'temp');
    await expect(
      auth.signInByAuthUser(client, {
        login,
        password: 'temp',
        newPassword: 'temp',
        ...next,
      }),
    ).rejects.toMatchObject({ response: { code: 'PASSWORD_UNCHANGED' } });
    const both = await Promise.allSettled([submit(next), submit(next)]);
    expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const doc = await users.getSessionUser(id, true);
    expect(doc.webCredentialVersion).toBe(3);
    expect(doc.mustChangePassword).toBe(false);
    expect(await bcrypt.compare('personal', doc.password)).toBe(true);
    expect(JSON.stringify(doc)).not.toMatch(/password|CredentialVersion/i);
    await expect(
      auth.signInByAuthUser(client, { login, password: 'temp' }),
    ).rejects.toThrow();
  });
  it('binds the challenge to the resolved owner after login transfer, even with identical passwords and versions', async () => {
    const a = String((await create())._id),
      b = String((await create())._id);
    await issue(a, 'transfer', 'temp');
    const old = await challenge('transfer', 'temp');
    await users.update(a, { login: 'former' });
    await issue(b, 'transfer', 'temp');
    await expect(
      auth.signInByAuthUser(client, {
        login: 'transfer',
        password: 'temp',
        newPassword: 'unexpected',
        ...old,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    for (const id of [a, b]) {
      const doc = await users.getSessionUser(id, true);
      expect(doc.webCredentialVersion).toBe(1);
      expect(await bcrypt.compare('temp', doc.password)).toBe(true);
    }
  });
  it.each([Role.Admin, Role.Editor])(
    'blocks editor write when target gains %s after reading',
    async (role) => {
      const id = String((await create())._id),
        editor = { userId: String(new Types.ObjectId()), roles: [Role.Editor] };
      const controller = new UsersController(users);
      const read = users.getById.bind(users);
      jest.spyOn(users, 'getById').mockImplementationOnce(async (target) => {
        const before = await read(target);
        await model.updateOne(
          { _id: id },
          { $set: { roles: [Role.User, role] } },
        );
        return before;
      });
      await expect(
        controller.update(editor, id, { name: 'after' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect((await read(id)).name).toBe('Before');
      jest.restoreAllMocks();
    },
  );
});
