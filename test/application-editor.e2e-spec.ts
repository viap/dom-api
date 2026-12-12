import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Connection, Model } from 'mongoose';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import { ApplicationsService } from '@/applications/applications.service';
import { ApplicationFormType } from '@/applications/enums/application-form-type.enum';
import { ApplicationStatus } from '@/applications/enums/application-status.enum';
import {
  Application,
  ApplicationDocument,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  ApplicationEditorOperation,
  applicationEditorOperationSchema,
} from '@/applications/schemas/application-editor-operation.schema';
import {
  ApplicationAssignmentDelivery,
  applicationAssignmentDeliverySchema,
} from '@/applications/schemas/application-assignment-delivery.schema';
import { useLegacyCourseSchema } from '@/psychologists/course-runtime';
import { CourseRecords, newId, oid } from '@/psychologists/course-records';
import { startupReadiness } from '@/psychologists/course-schema-version';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { PreferredContactType } from '@/applications/types/preferred-contact.type';
import { Role } from '@/roles/enums/roles.enum';
import {
  TherapyRequest,
  TherapyRequestDocument,
  schemaTherapyRequest,
  sourceApplicationIndexName,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { UsersService } from '@/users/users.service';
import { TherapyRequestsService } from '@/therapy-requests/therapy-requests.service';
import {
  afterWrite,
  connect,
  databaseUrl,
  mongoDescribe,
  store,
} from './therapy-client-request-archive.fixture';

mongoDescribe('Administrative application Save and website handoff', () => {
  let connection: Connection;
  let applications: Model<ApplicationDocument>;
  let requests: Model<TherapyRequestDocument>;
  let editor: ApplicationsService;
  let handoffs: ApplicationHandoffService;
  let delivery: ApplicationAssignmentDeliveryService;
  const admin = newId();
  const editorId = newId();
  const anna = {
    userId: newId(),
    owner: newId(),
    telegramId: '1234567',
    roles: [Role.Admin, Role.Psychologist],
  };
  const boris = {
    userId: newId(),
    owner: newId(),
    telegramId: '2345678',
    roles: [Role.Psychologist],
  };
  const domainId = newId();

  beforeAll(async () => {
    connection = await connect(databaseUrl());
    applications = connection.model(
      Application.name,
      applicationSchema,
    ) as unknown as Model<ApplicationDocument>;
    requests = connection.model(
      TherapyRequest.name,
      schemaTherapyRequest,
    ) as unknown as Model<TherapyRequestDocument>;
    const operations = connection.model(
      ApplicationEditorOperation.name,
      applicationEditorOperationSchema,
    );
    const journal = connection.model(
      ApplicationAssignmentDelivery.name,
      applicationAssignmentDeliverySchema,
    );
    await Promise.all([
      applications.init(),
      requests.init(),
      operations.init(),
      journal.init(),
    ]);
    const records = store(connection);
    await records.users.insertMany(
      [anna, boris].map(({ userId, roles, telegramId }) => ({
        _id: oid(userId),
        name: userId,
        roles,
        telegramId,
      })),
    );
    await records.profiles.insertMany(
      [anna, boris].map(({ owner, userId }) => ({
        _id: oid(owner),
        user: oid(userId),
        clients: [],
      })),
    );
    const users = {
      getByRolesOrIds: (roles: Role[], ids: string[] = []) =>
        records.users
          .find({
            $or: [{ roles: { $in: roles } }, { _id: { $in: ids.map(oid) } }],
          })
          .toArray(),
      getById: (id: string) => records.users.findOne({ _id: oid(id) }),
    } as unknown as UsersService;
    const psychologists = {
      getById: (id: string) => records.profiles.findOne({ _id: oid(id) }),
    } as unknown as PsychologistsService;
    const config = new ConfigService({
      APPLICATION_ASSIGNMENTS_ENABLED: 'true',
      PUBLIC_WEB_URL: 'https://www.example.test',
    });
    handoffs = new ApplicationHandoffService(
      applications,
      requests,
      users,
      psychologists,
      config,
    );
    editor = new ApplicationsService(
      applications,
      null,
      null,
      users,
      null,
      null,
      null,
      config,
      null,
      operations as unknown as ConstructorParameters<
        typeof ApplicationsService
      >[9],
      handoffs,
    );
    delivery = new ApplicationAssignmentDeliveryService(
      applications,
      journal as unknown as ConstructorParameters<
        typeof ApplicationAssignmentDeliveryService
      >[1],
      handoffs,
      users,
      config,
    );
  });

  afterAll(async () => {
    useLegacyCourseSchema(false);
    if (connection) {
      await connection.dropDatabase();
      await connection.close();
    }
  });

  const create = async (contact = false) =>
    String(
      (
        await applications.create({
          domainId: oid(domainId),
          formType: ApplicationFormType.SpecialistRequest,
          schemaVersion: 3,
          applicant: {
            name: 'Synthetic applicant',
            contacts: [],
            preferredContact: {
              type: PreferredContactType.TelegramIdentity,
              identityId: newId(),
              verifiedAt: new Date().toISOString(),
            },
          },
          payload: { consultationFormat: 'online', retentionMarker: 'keep' },
          ...(contact
            ? {
                clarifiedContact: {
                  type: 'phone',
                  phoneE164: '+995555123456',
                  whatsappAvailable: true,
                },
              }
            : {}),
        })
      )._id,
    );

  const assign = (id: string, target: typeof anna, handoffRevision = 0) =>
    editor.update(
      id,
      {
        operationId: randomUUID(),
        handoffRevision,
        handoff: { action: 'assign', psychologistId: target.owner },
      },
      admin,
    );

  async function materialize(id: string) {
    const planned = await handoffs.findApplication(id);
    const deadline = planned.handoff.notice.dueAt;
    await handoffs.processDue(new Date(deadline.getTime() - 1));
    expect((await handoffs.findApplication(id)).handoff.state).toBe('planned');
    await handoffs.processDue(deadline);
    const updated = await handoffs.findApplication(id);
    expect(updated.handoff.state).toBe('awaiting');
    return {
      requestId: updated.handoff.requestId,
      revision: updated.handoff.revision,
      deadline,
    };
  }

  it('captures both contacts for the owner with the preferred phone first', async () => {
    const id = await create(true);
    const phone = {
      type: PreferredContactType.Phone,
      phoneE164: '+995555123457',
      whatsappAvailable: true,
    };
    await applications.updateOne(
      { _id: oid(id) },
      { $set: { 'applicant.preferredContact': phone } },
    );
    await editor.update(
      id,
      { operationId: randomUUID(), telegramUsername: 'staff_contact' },
      admin,
    );
    await assign(id, anna);
    const { requestId, revision } = await materialize(id);
    const requestService = new TherapyRequestsService(
      requests,
      null,
      null,
      null,
      null,
      handoffs,
    );
    const selection = { owner: anna.owner, revision };
    await expect(
      requestService.linkedDetail(requestId, anna, selection),
    ).resolves.toMatchObject({
      directContact: phone,
      secondaryContact: {
        type: 'telegram',
        username: 'staff_contact',
        verified: false,
      },
    });
    await expect(
      requestService.linkedDetail(requestId, boris, selection),
    ).rejects.toMatchObject({ status: 409 });
    await editor.update(
      id,
      { operationId: randomUUID(), telegramUsername: 'later_contact' },
      admin,
    );
    await expect(
      requestService.linkedDetail(requestId, anna, selection),
    ).resolves.toMatchObject({
      directContact: phone,
      secondaryContact: { type: 'telegram', username: 'staff_contact' },
    });
    await editor.update(
      id,
      {
        operationId: randomUUID(),
        handoff: { action: 'revoke' },
        handoffRevision: revision,
      },
      admin,
    );
  });

  it('appends concurrent notes, replays the same result and rejects stale legacy note prefixes', async () => {
    const id = await create();
    const command = {
      operationId: randomUUID(),
      note: 'First',
      payloadChanges: { message: 'Edited' },
    };
    const [first] = await Promise.all([
      editor.update(id, command, admin),
      editor.update(
        id,
        { operationId: randomUUID(), note: 'Second' },
        editorId,
      ),
    ]);
    const replay = await editor.update(id, command, admin);
    expect(replay.notes).toEqual(first.notes);
    await expect(
      editor.update(id, { ...command, note: 'Different' }, admin),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      editor.update(
        id,
        {
          notes: [
            {
              text: 'Stale',
              authorId: editorId,
              createdAt: new Date().toISOString(),
            },
          ],
        },
        admin,
      ),
    ).rejects.toMatchObject({ status: 409 });
    const current = await editor.findOne(id);
    expect(current.notes.map(({ text }) => text).sort()).toEqual([
      'First',
      'Second',
    ]);
    expect(current.payload).toMatchObject({
      message: 'Edited',
      retentionMarker: 'keep',
    });
    await editor.update(
      id,
      {
        notes: [
          ...current.notes.map(({ authorId, createdAt, text }) => ({
            authorId: String(authorId),
            createdAt,
            text,
          })),
          {
            authorId: editorId,
            createdAt: '2000-01-01T00:00:00.000Z',
            text: 'Legacy append',
          },
        ],
      },
      admin,
    );
    const updated = await editor.findOne(id);
    expect(updated.notes.at(-1)).toMatchObject({
      text: 'Legacy append',
      authorId: oid(admin),
    });
  });

  it('uses the last saved coordinator deadline and keeps the API-first versionless compatibility interval', async () => {
    const id = await create(true);
    const baseline = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(baseline);
    const save = (userId: string, coordinatorRevision: number) =>
      editor.update(
        id,
        { operationId: randomUUID(), assignedTo: userId, coordinatorRevision },
        admin,
      );
    try {
      await save(anna.userId, 0);
      clock.mockReturnValue(baseline + 8000);
      await save(boris.userId, 1);
      clock.mockReturnValue(baseline + 14000);
      await save(anna.userId, 2);
      await editor.update(
        id,
        { operationId: randomUUID(), note: 'No timer change' },
        editorId,
      );
      const row = await handoffs.findApplication(id);
      expect(row.coordinatorNotice.dueAt.getTime()).toBe(baseline + 29000);
      expect(row.coordinatorRevision).toBe(3);
      const selectFor = async (elapsed: number) =>
        (
          await delivery.due([anna, boris], new Date(baseline + elapsed))
        ).filter((candidate) => candidate.applicationId === id);
      await expect(selectFor(28999)).resolves.toEqual([]);
      const [due] = await selectFor(29000);
      expect(due.userId).toBe(anna.userId);
      await expect(
        editor.update(id, { assignedTo: boris.userId }, admin),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'coordinator_changed', coordinatorRevision: 3 },
      });
      await expect(save(boris.userId, 2)).rejects.toMatchObject({
        status: 409,
      });
      await save(anna.userId, 3);
      expect((await handoffs.findApplication(id)).coordinatorRevision).toBe(3);
      const inactive = jest.replaceProperty(handoffs, 'enabled', false);
      try {
        await editor.update(id, { assignedTo: boris.userId }, admin);
      } finally {
        inactive.restore();
      }
      const legacyWrite = await handoffs.findApplication(id);
      expect(legacyWrite.coordinatorNotice).toBeNull();
      expect(String(legacyWrite.assignedTo)).toBe(boris.userId);
      await expect(
        delivery.claim(id, due.key, anna, new Date(baseline + 29000)),
      ).resolves.toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('returns an unassigned application to the follow-up queues when role or contact is lost', async () => {
    const ineligible = await create(true);
    const contactless = await create(true);
    await assign(ineligible, anna);
    await assign(contactless, boris);
    await editor.update(
      contactless,
      { operationId: randomUUID(), clarifiedContact: null },
      admin,
    );
    const annaRoles = store(connection).users;
    await annaRoles.updateOne(
      { _id: oid(anna.userId) },
      { $set: { roles: [Role.Admin] } },
    );
    try {
      const { handoff } = await handoffs.findApplication(contactless);
      await handoffs.processDue(new Date(handoff.notice.dueAt.getTime() + 1));
      const { handoffSummary } = await editor.findOne(ineligible);
      expect(handoffSummary).toMatchObject({
        state: 'needs_psychologist',
        reason: 'ineligible',
      });
      expect(
        (await editor.findAll({ followup: 'psychologist' })).some(
          (app) => String(app._id) === ineligible,
        ),
      ).toBe(true);
      expect(
        (await editor.findAll({ followup: 'contact' })).some(
          (app) => String(app._id) === contactless,
        ),
      ).toBe(true);
      expect(
        await requests.countDocuments({
          sourceApplicationId: { $in: [oid(ineligible), oid(contactless)] },
        }),
      ).toBe(0);
    } finally {
      await annaRoles.updateOne(
        { _id: oid(anna.userId) },
        { $set: { roles: anna.roles } },
      );
    }
  });

  it('saves a manual Telegram contact independently and uses it as an unverified handoff fallback', async () => {
    const withPhone = await create(true);
    await applications.updateOne(
      { _id: oid(withPhone) },
      { $unset: { 'applicant.preferredContact': 1 } },
    );
    const supplemental = await editor.update(
      withPhone,
      {
        operationId: randomUUID(),
        clarifiedTelegramUsername: 'contact_with_phone',
      },
      anna.userId,
    );
    expect(supplemental).toMatchObject({
      clarifiedTelegramUsername: 'contact_with_phone',
      clarifiedContact: { type: 'phone', phoneE164: '+995555123456' },
    });

    const id = await create();
    await applications.updateOne(
      { _id: oid(id) },
      { $unset: { 'applicant.preferredContact': 1 } },
    );
    expect(
      (await editor.findAll({ followup: 'contact' })).map((row) =>
        String(row._id),
      ),
    ).toContain(id);
    const saved = await editor.update(
      id,
      {
        operationId: randomUUID(),
        clarifiedTelegramUsername: 'manual_contact',
        handoff: { action: 'assign', psychologistId: boris.owner },
        handoffRevision: 0,
      },
      anna.userId,
    );
    expect(saved).toMatchObject({
      clarifiedTelegramUsername: 'manual_contact',
      telegramContact: { connected: false, username: 'manual_contact' },
      handoffSummary: {
        state: 'planned',
        hasDirectContact: true,
        hasIntakeDirectContact: false,
      },
    });
    const { handoff } = await handoffs.findApplication(id);
    await handoffs.processDue(new Date(handoff.notice.dueAt.getTime() + 1));
    const request = await handoffs.linkedRequest(
      String((await handoffs.findApplication(id)).handoff.requestId),
    );
    expect(request.handoffSnapshot.contact).toEqual({
      type: 'telegram',
      username: 'manual_contact',
      provenance: 'clarified',
      verified: false,
    });
  });

  it('projects one Telegram contact, rejects edits to a connected account and replaces legacy unlinked choices', async () => {
    const id = await create();
    await applications.updateOne(
      { _id: oid(id) },
      {
        $set: {
          clarifiedContact: { type: 'telegram', username: 'selected_by_staff' },
          clarifiedTelegramUsername: 'other_staff_value',
          'applicant.contacts': [
            { network: 'telegram', username: '@legacy_value' },
          ],
        },
      },
    );
    expect(await editor.findOne(id)).toMatchObject({
      telegramContact: { connected: true },
      handoffSummary: { hasDirectContact: false },
    });
    expect(
      (await editor.findAll({ followup: 'contact' })).map((row) =>
        String(row._id),
      ),
    ).toContain(id);
    await applications.updateOne(
      { _id: oid(id) },
      {
        $set: {
          'applicant.preferredContact.usernameSnapshot': 'connected_user',
        },
      },
    );
    expect(await editor.findOne(id)).toMatchObject({
      telegramContact: { connected: true, username: 'connected_user' },
    });
    for (const telegramEdit of [
      { telegramUsername: 'different_user' },
      { telegramUsername: null },
      { clarifiedTelegramUsername: 'different_user' },
      { clarifiedTelegramUsername: null },
      {
        clarifiedContact: {
          type: 'telegram' as const,
          username: 'different_user',
        },
      },
    ]) {
      await expect(
        editor.update(
          id,
          { ...telegramEdit, operationId: randomUUID() },
          admin,
        ),
      ).rejects.toMatchObject({
        response: { code: 'telegram_contact_connected' },
      });
    }
    await applications.updateOne(
      { _id: oid(id) },
      {
        $set: {
          'applicant.preferredContact': {
            type: PreferredContactType.TelegramUsername,
            username: 'submitted_user',
            verification: 'unverified',
          },
        },
      },
    );
    expect(await editor.findOne(id)).toMatchObject({
      telegramContact: { connected: false, username: 'selected_by_staff' },
    });
    expect(
      await editor.update(
        id,
        {
          operationId: randomUUID(),
          telegramUsername: 'replacement_user',
        },
        admin,
      ),
    ).toMatchObject({
      telegramContact: { connected: false, username: 'replacement_user' },
      applicant: { preferredContact: { username: 'submitted_user' } },
    });
    expect(
      await editor.update(
        id,
        { operationId: randomUUID(), telegramUsername: null },
        admin,
      ),
    ).toMatchObject({
      telegramContact: { connected: false },
      handoffSummary: { hasDirectContact: false },
    });
    expect(
      (await editor.findAll({ followup: 'contact' })).map((row) =>
        String(row._id),
      ),
    ).toContain(id);
  });

  it('keeps an invalid combined Save atomic and combines a current matched recipient after one deadline', async () => {
    const id = await create();
    const command = {
      operationId: randomUUID(),
      note: 'One note',
      assignedTo: anna.userId,
      coordinatorRevision: 0,
      handoffRevision: 0,
      handoff: { action: 'assign' as const, psychologistId: anna.owner },
    };
    await expect(editor.update(id, command, admin)).rejects.toMatchObject({
      status: 400,
    });
    expect(await handoffs.findApplication(id)).toMatchObject({ notes: [] });
    await editor.update(
      id,
      {
        ...command,
        clarifiedContact: {
          type: 'phone',
          phoneE164: '+995555123456',
          whatsappAvailable: true,
        },
      },
      admin,
    );
    const planned = await handoffs.findApplication(id);
    expect(planned.coordinatorNotice.dueAt).toEqual(
      planned.handoff.notice.dueAt,
    );
    await expect(
      delivery.due([anna], planned.handoff.notice.dueAt),
    ).resolves.toEqual([]);
    const { deadline, requestId } = await materialize(id);
    const candidates = (await delivery.due([anna], deadline)).filter(
      (candidate) => candidate.applicationId === id,
    );
    expect(candidates).toHaveLength(1);
    const [candidate] = candidates;
    const claims = await Promise.all([
      delivery.claim(id, candidate.key, anna, deadline),
      delivery.claim(id, candidate.key, anna, deadline),
    ]);
    const [claim] = claims.filter(Boolean);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claim).toMatchObject({
      duties: ['coordinator', 'psychologist'],
      adminUrl: expect.stringContaining(id),
      requestCard: { requestId, revision: planned.handoff.revision },
    });
    expect(claim).not.toHaveProperty('directContact');
    expect(claim).not.toHaveProperty('secondaryContact');
    await delivery.due([anna], new Date(deadline.getTime() + 61_000));
    await expect(
      delivery.claim(
        id,
        candidate.key,
        anna,
        new Date(deadline.getTime() + 62_000),
      ),
    ).resolves.toBeNull();
    await expect(
      delivery.report(claim.claimId, { outcome: 'sent', messageId: 42 }),
    ).resolves.toBe(true);
    await expect(
      delivery.report(claim.claimId, { outcome: 'sent', messageId: 42 }),
    ).resolves.toBe(true);
    expect((await handoffs.findApplication(id)).coordinatorNotice.state).toBe(
      'sent',
    );
    expect((await handoffs.linkedRequest(requestId)).handoffSnapshot).toEqual({
      name: 'Synthetic applicant',
      consultationFormat: 'online',
      contact: {
        type: 'phone',
        phoneE164: '+995555123456',
        whatsappAvailable: true,
        provenance: 'clarified',
        verified: false,
      },
    });
    expect((await editor.findOne(id)).notes).toHaveLength(1);
    expect(await editor.findOne(id)).not.toHaveProperty('coordinatorNotice');
  });

  it('rejects stale bot selections after the same owner returns, revokes on close and preserves the request ID', async () => {
    const id = await create(true);
    await assign(id, anna);
    const { requestId, revision } = await materialize(id);
    const selection = { owner: anna.owner, revision };
    await handoffs.mutateLinked(
      await handoffs.linkedRequest(requestId),
      anna,
      'redirect',
      selection,
      boris.owner,
    );
    await assign(id, anna, revision + 1);
    const request = await handoffs.linkedRequest(requestId);
    await expect(
      handoffs.visibleLinked(request, anna, selection),
    ).rejects.toMatchObject({ status: 409 });
    await editor.update(id, { status: ApplicationStatus.Archived }, admin);
    await expect(handoffs.linkedRequest(requestId)).resolves.toMatchObject({
      websiteHandoff: { state: 'revoked' },
    });
    await editor.update(id, { status: ApplicationStatus.InReview }, admin);
    await assign(id, anna, revision + 3);
    expect((await handoffs.findApplication(id)).handoff.requestId).toBe(
      requestId,
    );
    expect(
      await requests.countDocuments({ sourceApplicationId: oid(id) }),
    ).toBe(1);
  });

  it('cancels a plan before its deadline and fails closed without the partial unique index', async () => {
    const id = await create(true);
    await assign(id, anna);
    const { handoff } = await handoffs.findApplication(id);
    await editor.update(id, { status: ApplicationStatus.Rejected }, admin);
    await handoffs.processDue(handoff.notice.dueAt);
    expect(
      await requests.countDocuments({ sourceApplicationId: oid(id) }),
    ).toBe(0);
    const second = await create(true);
    await requests.collection.dropIndex(sourceApplicationIndexName);
    try {
      await expect(assign(second, anna)).rejects.toMatchObject({ status: 503 });
      expect((await handoffs.findApplication(second)).handoff).toBeUndefined();
    } finally {
      await requests.createIndexes();
    }
  });

  it('recovers after the first insert and cannot recreate an explicitly deleted request', async () => {
    const id = await create(true);
    await assign(id, anna);
    const { handoff } = await handoffs.findApplication(id);
    const records = store(connection);
    const getter = jest
      .spyOn(
        handoffs as unknown as { records: CourseRecords },
        'records',
        'get',
      )
      .mockReturnValue(records);
    const cut = afterWrite(
      records.requests,
      (update) => String(update.$setOnInsert?.sourceApplicationId) === id,
      async () => {
        throw new Error('Simulated stop after inserting the link');
      },
    );
    try {
      await handoffs.processDue(handoff.notice.dueAt);
      const inserted = await records.requests.findOne({
        sourceApplicationId: oid(id),
      });
      expect(inserted).not.toBeNull();
      expect((await handoffs.findApplication(id)).handoff.state).toBe(
        'planned',
      );
      await handoffs.processDue(handoff.notice.dueAt);
      const resumed = await handoffs.findApplication(id);
      expect(resumed.handoff.requestId).toBe(String(inserted._id));
      await handoffs.mutateLinked(
        inserted,
        { userId: admin, roles: [Role.Admin] },
        'delete',
      );
      await handoffs.processDue(handoff.notice.dueAt);
      expect(
        await records.requests.countDocuments({ sourceApplicationId: oid(id) }),
      ).toBe(0);
      expect((await handoffs.findApplication(id)).handoff).toMatchObject({
        reason: 'deleted',
        requestId: String(inserted._id),
      });
    } finally {
      cut.mockRestore();
      getter.mockRestore();
    }
  });

  it.each([false, true])(
    'accepts through the linked reservation in legacy mode %s and preserves the course on site archive',
    async (legacy) => {
      useLegacyCourseSchema(legacy);
      try {
        const id = await create(true);
        await assign(id, boris);
        const materialized = await materialize(id);
        const { requestId } = materialized;
        let { revision } = materialized;
        if (legacy) {
          await assign(id, anna, revision);
          await assign(id, boris, revision + 1);
          revision += 2;
          const reassigned = await handoffs.linkedRequest(requestId);
          expect(reassigned).not.toHaveProperty('courseRevision');
          expect(reassigned).not.toHaveProperty('lastTransition');
        }
        const request = await handoffs.linkedRequest(requestId);
        const selection = { owner: boris.owner, revision };
        const records = store(connection);
        const getter = jest
          .spyOn(
            handoffs as unknown as { records: CourseRecords },
            'records',
            'get',
          )
          .mockReturnValue(records);
        const cut = afterWrite(
          records.profiles,
          (update) =>
            String(update.$push?.clients?.therapyRequest) === requestId,
          async () => {
            throw new Error('Simulated stop after writing the client entry');
          },
        );
        try {
          const stopped = jest
            .spyOn(handoffs, 'finish')
            .mockRejectedValueOnce(new Error('Simulated stop after reserving'));
          try {
            await expect(
              handoffs.mutateLinked(request, boris, 'accept', selection),
            ).rejects.toThrow('Simulated stop after reserving');
          } finally {
            stopped.mockRestore();
          }
          await expect(
            handoffs.mutateLinked(request, boris, 'accept', selection),
          ).rejects.toThrow('Simulated stop after writing the client entry');
          expect((await editor.findOne(id)).handoffSummary).toMatchObject({
            state: 'awaiting',
          });
          if (legacy) {
            const pending = await handoffs.linkedRequest(requestId);
            expect(pending).toHaveProperty('legacyHandoffAcceptance.id');
            expect(pending).not.toHaveProperty('acceptancePending');
          }
          await expect(
            editor.update(id, { status: ApplicationStatus.Archived }, admin),
          ).rejects.toMatchObject({ status: 409 });
          await handoffs.processDue();
        } finally {
          cut.mockRestore();
          getter.mockRestore();
        }
        await editor.update(id, { status: ApplicationStatus.Archived }, admin);
        expect((await handoffs.findApplication(id)).handoff.state).toBe(
          'accepted',
        );
        const accepted = await handoffs.linkedRequest(requestId);
        expect(accepted).toMatchObject({
          accepted: true,
          psychologist: oid(boris.owner),
        });
        const linked = (
          await store(connection).profiles.findOne({ _id: oid(boris.owner) })
        ).clients.filter((entry) => String(entry.therapyRequest) === requestId);
        expect(linked).toHaveLength(1);
        if (legacy) {
          for (const field of [
            'legacyHandoffAcceptance',
            'acceptancePending',
            'status',
            'clientEntryId',
            'courseRevision',
          ]) {
            expect(accepted).not.toHaveProperty(field);
          }
          const legacyUrl = new URL(databaseUrl());
          const legacyConnection = await connect(legacyUrl.toString());
          const isolated = store(legacyConnection);
          const environment: NodeJS.ProcessEnv = {
            ...process.env,
            NODE_ENV: 'prod',
            MONGO_URL: `mongodb://${legacyUrl.host}`,
            MONGO_DBNAME: legacyConnection.name,
          };
          delete environment.MONGO_INITDB_ROOT_USERNAME;
          delete environment.MONGO_INITDB_ROOT_PASSWORD;
          const environmentMock = jest.replaceProperty(
            process,
            'env',
            environment,
          );
          try {
            await Promise.all([
              isolated.requests.insertOne(accepted),
              isolated.users.insertOne({ _id: oid(boris.userId) }),
              isolated.profiles.insertOne({
                _id: oid(boris.owner),
                user: oid(boris.userId),
                clients: linked,
              }),
              legacyConnection.db.createCollection('therapysessions'),
            ]);
            await expect(startupReadiness(true)).resolves.toBe('legacy');
          } finally {
            environmentMock.restore();
            await legacyConnection.dropDatabase();
            await legacyConnection.close();
          }
        } else {
          expect(linked[0].clientEntryId).toBe(accepted.clientEntryId);
        }
      } finally {
        useLegacyCourseSchema(false);
      }
    },
  );
});
