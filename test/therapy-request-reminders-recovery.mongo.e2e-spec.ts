import { spawnSync } from 'node:child_process';
import { oid } from '@/psychologists/course-records';
import { reminderCapability } from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import {
  reminderFixture,
  ReminderFixture,
  reminderMongoDescribe,
} from './therapy-request-reminders.fixture';
import {
  describe as diagnostic,
  resume,
} from '../scripts/application-inbox-recovery';

reminderMongoDescribe(
  'reminder grant recovery after an actual process exit',
  () => {
    let f: ReminderFixture;
    beforeAll(async () => {
      f = await reminderFixture();
    }, 10000);
    beforeEach(() => f.seed(true));
    afterAll(async () => {
      await f?.close();
    });
    it.each(['attempt', 'stage', 'grant', 'release'])(
      'retains the source fence after %s until stopped-owner offline resume',
      async (boundary) => {
        const key = (await f.reminders.due(f.sessions)).find(
          (row) => row.stage === 'psychologist7',
        );
        const script = `
        const { createConnection, mongo } = require('mongoose');
        const { offlineReminderRuntime } = require('./src/therapy-requests/therapy-reminder-import-runtime');
        const { TherapyRequestRemindersService } = require('./src/therapy-requests/therapy-request-reminders.service');
        const { TherapyRequestClock } = require('./src/therapy-requests/therapy-request-clock');
        (async () => {
          const [url, encoded, instant, boundary] = process.argv.slice(1);
          const key = JSON.parse(encoded);
          const connection = await createConnection(url, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 2000 }).asPromise();
          const context = await offlineReminderRuntime(connection);
          const clock = new TherapyRequestClock(); clock.setClock(() => new Date(instant));
          const service = new TherapyRequestRemindersService(connection.models.TherapyRequest, context.handoffs, clock);
          const insert = mongo.Collection.prototype.insertOne;
          mongo.Collection.prototype.insertOne = async function (...args) {
            const result = await insert.apply(this, args);
            if (this.collectionName === 'applicationassignmentdeliveries' && boundary === 'attempt') process.exit(74);
            return result;
          };
          const update = mongo.Collection.prototype.updateOne;
          mongo.Collection.prototype.updateOne = async function (...args) {
            const write = args[1];
            if (boundary === 'release' && this.collectionName === 'applications' && write.$unset?.deliveryOperation !== undefined) process.exit(74);
            const result = await update.apply(this, args);
            if (boundary === 'stage' && this.collectionName === 'therapyrequests' && write.$set?.['reminders.psychologist7']?.claimId) process.exit(74);
            if (boundary === 'grant' && this.collectionName === 'applicationassignmentdeliveries' && write.$set?.grantedAt) process.exit(74);
            return result;
          };
          await service.claim(key, key, 'crashed-socket');
          process.exit(75);
        })().catch(() => process.exit(76));
      `;
        const child = spawnSync(
          process.execPath,
          [
            '-r',
            'ts-node/register',
            '-r',
            'tsconfig-paths/register',
            '-e',
            script,
            f.reminderTestUrl,
            JSON.stringify(key),
            f.clock.now().toISOString(),
            boundary,
          ],
          { cwd: process.cwd(), env: process.env, timeout: 30000 },
        );
        expect(child.status).toBe(74);
        const parents = f.connection.db.collection('applications');
        const parent = () => parents.findOne({ _id: oid(f.ids.application) });
        const fenced = await parent();
        expect(fenced.deliveryOperation.uncertain).toBe(true);
        await f.reminders.expire();
        await f.reminders.expire();
        expect((await parent()).deliveryOperation).toEqual(
          fenced.deliveryOperation,
        );
        expect(await f.reminders.due(f.sessions)).toEqual([]);
        const [proof] = diagnostic(fenced);
        expect(
          await resume(parents, [
            proof.id,
            proof.slot,
            proof.key,
            proof.fingerprint,
            proof.kind,
            '--confirmed-writers-and-db-drained',
          ]),
        ).toBe(true);
        await f.reminders.expire();
        expect((await parent()).deliveryOperation).toBeUndefined();
        const attempt = await f.connection.db
          .collection('applicationassignmentdeliveries')
          .findOne({ channel: reminderCapability });
        expect(attempt.result.outcome).toBe(
          boundary === 'attempt' || boundary === 'stage'
            ? 'not_called'
            : 'unknown',
        );
        f.setNow(new Date(f.clock.now().getTime() + 61000));
        const due = await f.reminders.due(f.sessions);
        expect(due.some((row) => row.stage === 'psychologist7')).toBe(
          boundary === 'attempt' || boundary === 'stage',
        );
      },
      45000,
    );
  },
);
