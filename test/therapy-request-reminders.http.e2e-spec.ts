import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import http from 'supertest';
import { TestAppModule } from './test-app.module';
import {
  reminderFixture,
  ReminderFixture,
  reminderMongoDescribe,
} from './therapy-request-reminders.fixture';
import { TherapyRequestRemindersService } from '@/therapy-requests/therapy-request-reminders.service';
import { TherapyRequestClock } from '@/therapy-requests/therapy-request-clock';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { oid } from '@/psychologists/course-records';
import { Role } from '@/roles/enums/roles.enum';
import { NotificationsService } from '@/notifications/notifications.service';

reminderMongoDescribe(
  'reminder HTTP with signed authentication and real ownership guard',
  () => {
    let f: ReminderFixture, app: INestApplication;
    const previousBot = process.env.BOT_CLIENT_NAME;
    beforeAll(async () => {
      f = await reminderFixture();
      process.env.BOT_CLIENT_NAME = f.actor.clientName;
      const module = await Test.createTestingModule({
        imports: [
          MongooseModule.forRoot(f.reminderTestUrl, {
            autoCreate: false,
            autoIndex: false,
          }),
          TestAppModule,
        ],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      await app.get(TherapyRequestRemindersService).beforeApplicationShutdown();
      await app.get(ApplicationHandoffService).beforeApplicationShutdown();
      await app
        .get(ApplicationAssignmentDeliveryService)
        .beforeApplicationShutdown();
      app.get(TherapyRequestClock).setClock(() => f.clock.now());
    }, 15000);
    beforeEach(() => f.seed());
    afterAll(async () => {
      await app?.close();
      await f?.close();
      if (previousBot === undefined) delete process.env.BOT_CLIENT_NAME;
      else process.env.BOT_CLIENT_NAME = previousBot;
    });
    const route = () => '/therapy-requests/' + f.ids.request;
    function call(
      method: 'get' | 'post' | 'put' | 'delete',
      path: string,
      user = f.ids.ownerUser,
      bot = true,
    ) {
      const token = app.get(JwtService).sign({
        userId: user,
        authMethod: 'telegram',
        ...(bot ? { clientName: f.actor.clientName } : {}),
      });
      return http(app.getHttpServer())
        [method](path)
        .set('Authorization', 'Bearer ' + token);
    }
    it('recognizes therapyRequestId for a pure psychologist on both new routes', async () => {
      const card = await call(
        'get',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=p&assignmentRevision=1',
      ).expect(200);
      expect(card.body.assignmentRevision).toBe(1);
      expect(card.body.canMarkWaiting).toBe(true);
      await call('post', route() + '/waiting-for-client')
        .send(await f.selection())
        .expect(200, 'true');
      await call(
        'get',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=p&assignmentRevision=1',
        f.ids.otherUser,
      ).expect(403);
    });
    it.each(['accept', 'reject', 'waiting-for-client'])(
      'blocks missing and stale BOT input for %s',
      async (action) => {
        const before = await f.read();
        await call('post', route() + '/' + action)
          .send({})
          .expect((res) => expect([400, 409]).toContain(res.status));
        await call('post', route() + '/' + action)
          .send({ ...(await f.selection()), expectedAssignmentRevision: null })
          .expect(409);
        expect(await f.read()).toEqual(before);
      },
    );
    it.each([Role.Admin, Role.Editor])(
      'does not let a combined %s act for another psychologist from a personal menu',
      async (role) => {
        await f.records.users.updateOne(
          { _id: oid(f.ids.otherUser) },
          { $set: { roles: [Role.Psychologist, role] } },
        );
        for (const action of ['accept', 'reject', 'waiting-for-client'])
          await call('post', route() + '/' + action, f.ids.otherUser)
            .send(await f.selection())
            .expect(403);
        await call('put', route(), f.ids.otherUser)
          .send({ ...(await f.selection()), psychologist: f.ids.otherOwner })
          .expect(403);
      },
    );
    it.each([Role.Admin, Role.Editor])(
      'notifies the author when the assigned psychologist also has the %s role',
      async (role) => {
        await f.records.users.updateOne(
          { _id: oid(f.ids.ownerUser) },
          { $set: { roles: [Role.Psychologist, role] } },
        );
        await call('post', route() + '/reject')
          .send(await f.selection())
          .expect(201, 'true');
        const row = await f.read();
        expect(row.psychologist).toBeUndefined();
        expect(row.returnNotifications).toEqual([
          expect.objectContaining({ authorId: f.ids.admin, state: 'pending' }),
        ]);
      },
    );
    it('authorizes creator navigation and applies attention filters before X-Total-Count', async () => {
      await call('get', '/therapy-requests/queues/attention', f.ids.admin)
        .expect(200)
        .expect('X-Total-Count', '1');
      await call(
        'get',
        '/therapy-requests/queues/attention?accepted=true',
        f.ids.admin,
      ).expect(400);
      await call(
        'get',
        '/therapy-requests/queues/attention?search=no-match',
        f.ids.admin,
      )
        .expect(200)
        .expect('X-Total-Count', '0');
      await call(
        'get',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=m&assignmentRevision=1',
        f.ids.admin,
      ).expect(200);
      await call(
        'get',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=m&assignmentRevision=1',
        f.ids.editor,
      ).expect(403);
      await f.records.users.updateOne(
        { _id: oid(f.ids.admin) },
        { $set: { roles: [Role.User] } },
      );
      await call(
        'get',
        '/therapy-requests/queues/attention',
        f.ids.admin,
      ).expect(403);
    });
    it('preserves non-BOT bodyless acceptance and boolean success', async () => {
      await call('post', route() + '/accept', f.ids.ownerUser, false).expect(
        201,
        'true',
      );
      expect((await f.read()).accepted).toBe(true);
    });
    it('lets an admin correct an accepted request without changing its assignment or client', async () => {
      await call('post', route() + '/accept', f.ids.ownerUser, false).expect(
        201,
        'true',
      );
      const before = await f.read();
      const patch = {
        name: 'Corrected name',
        descr: 'Corrected description',
        contacts: [
          { network: 'telegram', username: 'correctedtest', hidden: false },
        ],
      };
      await call('put', route(), f.ids.admin, false).send(patch).expect(200);
      const after = await f.read();
      expect(after).toMatchObject({
        ...patch,
        accepted: true,
        assignmentRevision: before.assignmentRevision,
        acceptance: before.acceptance,
        clientEntryId: before.clientEntryId,
        psychologist: before.psychologist,
      });
      await call('put', route(), f.ids.admin, false)
        .send({ psychologist: f.ids.otherOwner })
        .expect(409);
      expect(await f.read()).toEqual(after);
    });
    it('rejects creator mass assignment and assigns the verified actor', async () => {
      await call('post', '/therapy-requests', f.ids.admin)
        .send({
          name: 'Synthetic',
          descr: 'Synthetic',
          contacts: [],
          createdBy: f.ids.editor,
        })
        .expect(400);
      const created = await call('post', '/therapy-requests', f.ids.admin)
        .send({ name: 'Synthetic', descr: 'Synthetic', contacts: [] })
        .expect(201);
      expect(created.body).not.toHaveProperty('createdBy');
      expect(created.body).not.toHaveProperty('reminders');
      const row = await f.records.requests.findOne({
        _id: oid(created.body._id),
      });
      expect(row.createdBy).toBe(f.ids.admin);
      expect(row.assignmentRevision).toBe(0);
    });
    it('exposes the same managed linked selection to its editor author on all general routes', async () => {
      await f.seed(true);
      await f.records.requests.updateOne(
        { _id: oid(f.ids.request) },
        { $set: { createdBy: f.ids.editor } },
      );
      for (const path of [
        route(),
        '/therapy-requests?accepted=false',
        '/therapy-requests/queues/attention',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=m&assignmentRevision=1',
      ]) {
        const response = await call('get', path, f.ids.editor).expect(200);
        const card = Array.isArray(response.body)
          ? response.body[0]
          : response.body;
        expect(card).toMatchObject({
          assignmentRevision: 1,
          psychologistId: f.ids.owner,
          management: {
            handoffRevision: 1,
            actions: ['transfer', 'edit', 'close'],
          },
        });
        expect(card.expectedVersion).toEqual(expect.any(String));
        expect(card).not.toHaveProperty('handoffSelection');
        expect(card).not.toHaveProperty('handoffHistory');
        expect(card).not.toHaveProperty('createdBy');
      }
      await call(
        'get',
        '/therapy-requests/reminders/' +
          f.ids.request +
          '?route=m&assignmentRevision=1',
        f.ids.admin,
      ).expect(403);
      const command = {
        ...(await f.selection()),
        context: 'general',
        handoffRevision: 1,
        action: 'edit',
        descr: '',
      };
      await call('post', route() + '/manage', f.ids.editor)
        .send({ ...command, contacts: [] })
        .expect(400);
      await call('post', route() + '/manage', f.ids.editor)
        .send(command)
        .expect(200, 'true');
      await call('post', route() + '/manage', f.ids.admin)
        .send(command)
        .expect(409);
      expect((await f.read()).descr).toBe('');
      await call('post', route() + '/manage', f.ids.ownerUser)
        .send(command)
        .expect(403);
      await f.records.users.updateOne(
        { _id: oid(f.ids.editor) },
        { $set: { roles: [Role.User] } },
      );
      await call('post', route() + '/manage', f.ids.editor)
        .send(command)
        .expect(403);
    });

    it.each([false, true])(
      'restricts old BOT DELETE to Admin and fences linked deletion, linked=%s',
      async (linked) => {
        await f.seed(linked);
        const before = await f.read();
        await call('delete', route(), f.ids.editor).expect(403);
        expect(await f.read()).toEqual(before);
        if (linked) {
          await call('delete', route(), f.ids.admin).expect(409);
          await call('post', route() + '/manage', f.ids.admin)
            .send({
              ...(await f.selection()),
              context: 'general',
              handoffRevision: 1,
              action: 'delete',
            })
            .expect(200, 'true');
          const source = await f.connection.db
            .collection('applications')
            .findOne({ _id: oid(f.ids.application) });
          expect(source).toMatchObject({
            status: 'new',
            handoff: { state: 'revoked', reason: 'deleted' },
          });
          expect(source).not.toHaveProperty('trash');
        } else await call('delete', route(), f.ids.admin).expect(200, 'true');
        expect(await f.read()).toBeNull();
      },
    );

    it.each([false, true])(
      'recovers one recipient-only author message and revalidates its send grant, linked=%s',
      async (linked) => {
        await f.seed(linked);
        const selection = await f.selection();
        if (linked)
          await f.service.linkedMutation(f.ids.request, f.actor, {
            ...selection,
            owner: f.ids.owner,
            revision: 1,
            action: 'decline',
          });
        else
          await f.service.rejectRequest(
            f.ids.request,
            f.actor,
            f.ids.owner,
            selection,
          );
        const notifier = app.get(NotificationsService);
        const batch = await notifier.getAllActiveForBot([
          f.ids.admin,
          f.ids.editor,
        ]);
        expect(batch).toHaveLength(1);
        expect(batch[0]).toMatchObject({
          type: 'message',
          eligibleUserIds: [f.ids.admin],
          message:
            'Психолог вернул вашу заявку. Назначьте другого психолога в разделе „Заявки → Новые заявки“.',
        });
        expect(batch[0]).not.toHaveProperty('therapyReturn');
        expect(
          await f.connection.db.collection('notifications').countDocuments({}),
        ).toBe(1);
        // Crash after notification insert, before recording completion: replay the same id.
        await f.records.requests.updateOne(
          { _id: oid(f.ids.request) },
          { $set: { 'returnNotifications.0.state': 'pending' } },
        );
        await notifier.getAllActiveForBot([f.ids.admin]);
        expect(
          await f.connection.db.collection('notifications').countDocuments({}),
        ).toBe(1);
        const notificationId = String(batch[0]._id);
        await f.records.users.updateOne(
          { _id: oid(f.ids.admin) },
          { $set: { roles: [Role.User] } },
        );
        expect(await notifier.addReceived(notificationId, f.ids.admin)).toBe(
          false,
        );
        await f.records.users.updateOne(
          { _id: oid(f.ids.admin) },
          { $set: { roles: [Role.Admin] } },
        );
        expect(await notifier.addReceived(notificationId, f.ids.admin)).toBe(
          true,
        );
        // Receipt is the send grant: a lost/unknown send outcome never permits another.
        expect(await notifier.addReceived(notificationId, f.ids.admin)).toBe(
          false,
        );
        expect(await notifier.getAllActiveForBot([f.ids.admin])).toEqual([]);
        expect((await f.read()).returnNotifications).toHaveLength(1);
      },
    );

    it('enforces the original input for linked waiting and acceptance', async () => {
      await f.seed(true);
      const selection = {
        owner: f.ids.owner,
        revision: 1,
        ...(await f.selection()),
      };
      const path = '/therapy-requests/linked/' + f.ids.request;
      await call('post', path)
        .send({ owner: f.ids.owner, revision: 1, action: 'waiting' })
        .expect(409);
      await call('post', path)
        .send({ ...selection, action: 'waiting' })
        .expect(200, 'true');
      await call('post', path)
        .send({ ...selection, action: 'accept' })
        .expect(200, 'true');
      await call('post', path)
        .send({ ...selection, action: 'accept' })
        .expect(200, 'true');
      expect((await f.read()).accepted).toBe(true);
    });
  },
);
