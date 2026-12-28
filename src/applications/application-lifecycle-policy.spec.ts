import { Types } from 'mongoose';
import { Application } from '@/applications/schemas/application.schema';
import {
  lifecycleActions,
  lifecycleVersion,
  LifecycleFacts,
  purgeBlockers,
} from '@/applications/application-lifecycle-policy';

describe('lifecycle preview semantic contract', () => {
  it('only completed lifecycle receipts block purge', () => {
    const application = {
      status: 'new',
      lifecycleReceipts: [{ state: 'rejected' }],
    } as unknown as Application;
    expect(purgeBlockers(application)).not.toContain('history_present');
    application.lifecycleReceipts[0].state = 'completed';
    expect(purgeBlockers(application)).toContain('history_present');
  });
  const row = () =>
    ({
      _id: new Types.ObjectId(),
      status: 'new',
      formType: 'general',
      notes: [],
    } as unknown as Application & { _id: Types.ObjectId });
  const facts = (): LifecycleFacts => ({
    registration: {
      registration: false,
      ambiguous: false,
      countedSource: false,
      eventId: null,
      activeCount: 0,
      availability: 'closed',
      cancelled: false,
      canRestore: false,
      eventFacts: null,
    },
    deliveries: {
      pendingReplies: false,
      pendingDeliveries: 0,
      serviceIssues: 0,
      creationCopies: 0,
      unresolvedNotices: false,
      history: false,
      ambiguous: false,
      reconciliations: [],
      version: 'deliveries',
    },
    dependencies: false,
    inconsistentHandoff: false,
    history: false,
    reverseVersion: 'reverse',
  });
  it('binds changed Event facts, but not acquisition of the same semantic Event fence', () => {
    const source = row(),
      before = facts();
    before.registration.eventFacts = {
      _id: new Types.ObjectId(),
      capacity: 1,
      registrationRevision: 3,
    } as any;
    const version = lifecycleVersion(source, before, 'synthetic');
    const owned = facts();
    owned.registration = {
      ...before.registration,
      eventFacts: {
        ...before.registration.eventFacts,
        registrationOperation: { key: 'owner' },
      },
    };
    expect(lifecycleVersion(source, owned, 'synthetic')).toBe(version);
    expect(
      lifecycleActions(source, owned, {
        trashWrite: true,
        restoreRegistration: false,
      })[0].reasons,
    ).toContain('operation_pending');
    expect(
      lifecycleActions(
        source,
        owned,
        { trashWrite: true, restoreRegistration: false },
        'owner',
      )[0].allowed,
    ).toBe(true);
    owned.registration.eventFacts.registrationRevision++;
    expect(lifecycleVersion(source, owned, 'synthetic')).not.toBe(version);
  });
  it('keeps ambiguous legacy copies distinct from a broken personal claim', () => {
    const source = row(),
      inspection = facts();
    inspection.deliveries.ambiguous = true;
    const options = lifecycleActions(source, inspection, {
      trashWrite: true,
      restoreRegistration: false,
    });
    expect(options[0].allowed).toBe(true);
    expect(options[1].reasons).toContain('notification_ambiguous');
    inspection.deliveries.unresolvedNotices = true;
    expect(
      lifecycleActions(source, inspection, {
        trashWrite: true,
        restoreRegistration: false,
      })[0].reasons,
    ).toContain('delivery_unresolved');
  });
  it('requires no invented effects when trashing an unlinked application', () => {
    const actions = lifecycleActions(row(), facts(), {
      trashWrite: true,
      restoreRegistration: false,
    });
    expect(actions[0]).toMatchObject({
      action: 'trash',
      allowed: true,
      effects: [],
    });
  });
});
