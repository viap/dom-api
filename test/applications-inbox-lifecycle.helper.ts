import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { InboxFixture, intake } from './applications-inbox.fixture';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { Role } from '@/roles/enums/roles.enum';

export const applicationRow = (f: InboxFixture, id: string) =>
  f.peer.collection('applications').findOne({ _id: new Types.ObjectId(id) });
export async function createInboxApplication(
  f: InboxFixture,
  form = 'general',
) {
  return (
    await f.http().post('/applications').send(intake(f, form)).expect(201)
  ).body._id as string;
}
export async function removalPreview(f: InboxFixture, id: string) {
  return (
    await f
      .http()
      .get(`/applications/${id}/removal-preview`)
      .auth(f.actors.admin.token, { type: 'bearer' })
      .expect(200)
  ).body;
}
export async function lifecycleCommand(
  f: InboxFixture,
  id: string,
  action: 'trash' | 'restore' | 'purge',
  registration = 'keep_cancelled',
) {
  const preview = await removalPreview(f, id);
  const selected = preview.actions.find(
    (a) =>
      a.action === action &&
      (action !== 'restore' || a.registration === registration),
  );
  return {
    operationId: randomUUID(),
    expectedVersion: preview.version,
    confirmedEffects: selected.effects,
    ...(action === 'restore' ? { registration } : {}),
    ...(action === 'purge'
      ? { reason: 'mistake', confirmIrreversible: true }
      : {}),
  };
}
export function sendLifecycle(
  f: InboxFixture,
  id: string,
  action: string,
  command: object,
  role = 'admin',
) {
  return f
    .http()
    .post(`/applications/${id}/${action}`)
    .auth(f.actors[role].token, { type: 'bearer' })
    .send(command);
}

export async function assignInboxPsychologist(
  f: InboxFixture,
  id: string,
  start = true,
) {
  const owner = new Types.ObjectId(),
    user = new Types.ObjectId();
  await f.peer.collection('users').insertOne({
    _id: user,
    name: 'Synthetic psychologist',
    roles: [Role.Psychologist],
  });
  await f.peer
    .collection('psychologists')
    .insertOne({ _id: owner, user, clients: [] });
  await f
    .http()
    .patch('/applications/' + id)
    .auth(f.actors.admin.token, { type: 'bearer' })
    .send({
      operationId: randomUUID(),
      handoffRevision: 0,
      handoff: { action: 'assign', psychologistId: String(owner) },
    })
    .expect(200);
  const handoffs = f.module.get(ApplicationHandoffService);
  if (start)
    await handoffs.processDue(
      (
        await applicationRow(f, id)
      ).handoff.notice.dueAt,
    );
  const row = await applicationRow(f, id);
  return {
    owner: String(owner),
    userId: String(user),
    roles: [Role.Psychologist],
    selection: { owner: String(owner), revision: row.handoff.revision },
    requestId: row.handoff.requestId as string,
  };
}
