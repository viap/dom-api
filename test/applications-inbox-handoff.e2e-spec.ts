import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { inboxFixture, InboxFixture } from './applications-inbox.fixture';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationMessagesService } from '@/applications/application-messages.service';
import { ApplicationsService } from '@/applications/applications.service';
import {
  applicationRow,
  assignInboxPsychologist,
  createInboxApplication,
  lifecycleCommand,
  removalPreview,
  sendLifecycle,
} from './applications-inbox-lifecycle.helper';

describe('A3 TH-01 real handoff / therapy source lifecycle', () => {
  let f: InboxFixture,
    handoffs: ApplicationHandoffService,
    lifecycle: ApplicationLifecycleService;
  beforeAll(async () => {
    process.env.APPLICATION_TRASH_ENABLED = 'true';
    f = await inboxFixture();
    handoffs = f.module.get(ApplicationHandoffService);
    lifecycle = f.module.get(ApplicationLifecycleService);
    await lifecycle.onApplicationShutdown();
    // These races start after intake. A background notification claim during
    // fixture setup can otherwise block the initial psychologist assignment.
    await f.module.get(ApplicationMessagesService).onApplicationShutdown();
    await f.module.get(ApplicationsService).onApplicationShutdown();
  }, 30000);
  afterAll(async () => {
    await f?.close();
    delete process.env.APPLICATION_TRASH_ENABLED;
  });
  it.each(['writeAttempt', 'deliveryOperation', 'registrationWrite'])(
    'TH-01 %s blocks linked changes and hides unavailable actions',
    async (field) => {
      const id = await createInboxApplication(f, 'specialist_request');
      const actor = await assignInboxPsychologist(f, id);
      const request = await handoffs.linkedRequest(actor.requestId);
      const rows = f.peer.collection('applications');
      const _id = new Types.ObjectId(id);
      const guard = { key: 'synthetic-held-operation', uncertain: true };
      await rows.updateOne({ _id }, { $set: { [field]: guard } });
      try {
        const held = await handoffs.findApplication(id);
        expect(handoffs.summarize(held).allowedActions).toEqual([]);
        const card = await f
          .http()
          .get('/applications/' + id)
          .auth(f.actors.admin.token, { type: 'bearer' })
          .expect(200);
        expect(card.body.handoffSummary.allowedActions).toEqual([]);
        expect(card.body).not.toHaveProperty(field);
        expect(JSON.stringify(card.body)).not.toContain(guard.key);
        await expect(
          handoffs.mutateLinked(request, actor, 'decline', actor.selection),
        ).rejects.toMatchObject({
          response: { statusCode: 409, code: 'handoff_busy' },
        });
        expect((await applicationRow(f, id)).handoff).toEqual(held.handoff);
        expect(await handoffs.linkedRequest(actor.requestId)).toEqual(request);
      } finally {
        await rows.updateOne({ _id }, { $unset: { [field]: '' } });
      }
      expect(
        handoffs.summarize(await handoffs.findApplication(id)).allowedActions,
      ).toContain('revoke');
      await handoffs.mutateLinked(request, actor, 'decline', actor.selection);
      expect((await applicationRow(f, id)).handoff.state).toBe(
        'needs_psychologist',
      );
    },
  );

  it.each(['planned', 'awaiting', 'needs_psychologist'])(
    'trashes %s using real two-sided handoff, prevents stale acceptance and does not restart on restore',
    async (state) => {
      const id = await createInboxApplication(f, 'specialist_request');
      const actor = await assignInboxPsychologist(f, id, state !== 'planned');
      if (state === 'needs_psychologist')
        await handoffs.mutateLinked(
          await handoffs.linkedRequest(actor.requestId),
          actor,
          'decline',
          actor.selection,
        );
      const before = await applicationRow(f, id);
      expect(before.handoff.state).toBe(state);
      const cmd = await lifecycleCommand(f, id, 'trash');
      expect(cmd.confirmedEffects).toContainEqual({
        code: state === 'planned' ? 'cancel_handoff' : 'revoke_handoff',
      });
      await sendLifecycle(f, id, 'trash', cmd).expect(200);
      const after = await applicationRow(f, id);
      expect(after.handoff.state).toBe(
        state === 'planned' ? 'not_transferred' : 'revoked',
      );
      expect(after.handoff.reason).toBe('trashed');
      expect(after.handoff.revision).toBe(before.handoff.revision + 1);
      if (actor.requestId) {
        const request = await handoffs.linkedRequest(actor.requestId);
        expect(request.websiteHandoff).toEqual({
          state: 'revoked',
          revision: after.handoff.revision,
        });
        expect(request.psychologist).toBeUndefined();
        expect(
          request.handoffHistory.filter((h) => h.reason === 'trashed'),
        ).toHaveLength(1);
        await expect(
          handoffs.mutateLinked(request, actor, 'accept', actor.selection),
        ).rejects.toThrow(NotFoundException);
      }
      await sendLifecycle(f, id, 'trash', cmd).expect(200);
      await sendLifecycle(
        f,
        id,
        'restore',
        await lifecycleCommand(f, id, 'restore'),
      ).expect(200);
      await handoffs.processDue(new Date(Date.now() + 120000));
      expect((await applicationRow(f, id)).handoff).toEqual(after.handoff);
    },
  );
  it('clears psychologist followup without a request, records retained cancellation', async () => {
    const id = await createInboxApplication(f, 'specialist_request');
    const actor = await assignInboxPsychologist(f, id, false);
    await f.peer
      .collection('users')
      .updateOne(
        { _id: new Types.ObjectId(actor.userId) },
        { $set: { roles: [] } },
      );
    await handoffs.processDue(
      (
        await applicationRow(f, id)
      ).handoff.notice.dueAt,
    );
    expect((await applicationRow(f, id)).handoff.state).toBe(
      'needs_psychologist',
    );
    const cmd = await lifecycleCommand(f, id, 'trash');
    expect(cmd.confirmedEffects).toContainEqual({
      code: 'clear_psychologist_followup',
    });
    await sendLifecycle(f, id, 'trash', cmd).expect(200);
    expect((await removalPreview(f, id)).actions[0].retained).toContain(
      'psychologist_followup_cleared',
    );
    expect((await applicationRow(f, id)).handoff.followup).toBeUndefined();
  });
  it('accepted therapy keeps revision, client and psychologist access; acceptance invalidates old confirmation', async () => {
    const id = await createInboxApplication(f, 'specialist_request');
    const actor = await assignInboxPsychologist(f, id);
    const stale = await lifecycleCommand(f, id, 'trash');
    await handoffs.mutateLinked(
      await handoffs.linkedRequest(actor.requestId),
      actor,
      'accept',
      actor.selection,
    );
    expect(
      (await sendLifecycle(f, id, 'trash', stale).expect(409)).body.code,
    ).toBe('application_version_conflict');
    const before = await applicationRow(f, id);
    const request = await handoffs.linkedRequest(actor.requestId);
    const profile = await f.peer
      .collection('psychologists')
      .findOne({ _id: new Types.ObjectId(actor.owner) });
    expect(request.accepted).toBe(true);
    expect(profile.clients).toHaveLength(1);
    const cmd = await lifecycleCommand(f, id, 'trash');
    expect(cmd.confirmedEffects.some((e) => e.code.includes('handoff'))).toBe(
      false,
    );
    await sendLifecycle(f, id, 'trash', cmd).expect(200);
    expect((await applicationRow(f, id)).handoff).toEqual(before.handoff);
    expect(await handoffs.linkedRequest(actor.requestId)).toEqual(request);
    expect(
      await f.peer.collection('psychologists').findOne({ _id: profile._id }),
    ).toEqual(profile);
    await expect(
      handoffs.visibleLinked(request, actor, {
        ...actor.selection,
        revision: before.handoff.revision,
      }),
    ).resolves.toMatchObject({ handoff: { state: 'accepted' } });
  });
  it('recovers after the therapy write but before parent handoff, without duplicate revocation', async () => {
    const id = await createInboxApplication(f, 'specialist_request');
    const actor = await assignInboxPsychologist(f, id);
    const cmd = await lifecycleCommand(f, id, 'trash');
    const collection = f.connection.model('Application').collection;
    const original = collection.updateOne.bind(collection);
    const fail = jest
      .spyOn(collection, 'updateOne')
      .mockImplementation(async (...args: any[]) => {
        if (
          String(args[0]._id) === id &&
          args[1]?.$set?.handoff?.reason === 'trashed'
        )
          throw new Error('Synthetic stopped before parent');
        return original(...(args as Parameters<typeof original>));
      });
    try {
      await sendLifecycle(f, id, 'trash', cmd).expect(202);
    } finally {
      fail.mockRestore();
    }
    expect(
      (await handoffs.linkedRequest(actor.requestId)).websiteHandoff.state,
    ).toBe('revoked');
    expect((await applicationRow(f, id)).handoff.state).toBe('awaiting');
    await lifecycle.recover();
    await sendLifecycle(f, id, 'trash', cmd).expect(200);
    expect(
      (await handoffs.linkedRequest(actor.requestId)).handoffHistory.filter(
        (h) => h.reason === 'trashed',
      ),
    ).toHaveLength(1);
    expect((await applicationRow(f, id)).visibilityHistory).toHaveLength(1);
  });
  it('blocks reverse-link corruption instead of revoking an accepted or unrelated request', async () => {
    const id = await createInboxApplication(f, 'specialist_request');
    const actor = await assignInboxPsychologist(f, id);
    await f.peer
      .collection('therapyrequests')
      .updateOne(
        { _id: new Types.ObjectId(actor.requestId) },
        { $set: { accepted: true } },
      );
    expect((await removalPreview(f, id)).actions[0].reasons).toContain(
      'dependency_present',
    );
    await sendLifecycle(
      f,
      id,
      'trash',
      await lifecycleCommand(f, id, 'trash'),
    ).expect(409);
    expect((await applicationRow(f, id)).trash).toBeUndefined();
  });

  it('admitted trash wins the concurrent acceptance race without adding a client', async () => {
    const id = await createInboxApplication(f, 'specialist_request');
    const actor = await assignInboxPsychologist(f, id);
    const cmd = await lifecycleCommand(f, id, 'trash');
    let arrived: () => void, release: () => void;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = handoffs.applyLifecycleTrash.bind(handoffs);
    const barrier = jest
      .spyOn(handoffs, 'applyLifecycleTrash')
      .mockImplementation(async (...args) => {
        arrived();
        await held;
        return original(...args);
      });
    const response = sendLifecycle(f, id, 'trash', cmd).then((res) => res);
    try {
      await reached;
      await expect(
        handoffs.mutateLinked(
          await handoffs.linkedRequest(actor.requestId),
          actor,
          'accept',
          actor.selection,
        ),
      ).rejects.toThrow(NotFoundException);
      expect(
        (
          await f.peer
            .collection('psychologists')
            .findOne({ _id: new Types.ObjectId(actor.owner) })
        ).clients,
      ).toHaveLength(0);
    } finally {
      release();
      barrier.mockRestore();
    }
    expect((await response).status).toBe(200);
    expect((await handoffs.linkedRequest(actor.requestId)).accepted).toBe(
      false,
    );
  });
});
