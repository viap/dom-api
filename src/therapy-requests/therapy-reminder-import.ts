import { assignedThrough } from '@/therapy-requests/therapy-request-clock';
import { mongo } from 'mongoose';
import { CourseArchive } from '@/psychologists/course-archive';
import { CourseRecords, rawId } from '@/psychologists/course-records';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  assignmentFence,
  beginAssignment,
  endAssignment,
  originalCreator,
  selectedAssignmentFence,
} from '@/therapy-requests/therapy-request-assignment';
import {
  RequestRelation,
  TherapyRequestRelations,
} from '@/therapy-requests/therapy-request-relations';
import { requireFact } from '@/psychologists/course-migration-snapshot';
import {
  readCourseVersion,
  schemaVersion,
} from '@/psychologists/course-schema-version';

export interface ReminderBoundary {
  cutoverAt: Date;
  monthStart: Date;
}
export const reminderImportId = 'therapy-request-reminders';
export const reminderImportCollection = 'therapyReminderImports';
export type ImportGroup =
  | 'accepted_or_archived'
  | 'current'
  | 'deferred'
  | 'conflict'
  | 'old'
  | 'assigned'
  | 'unassigned';
export const importGroups: ImportGroup[] = [
  'accepted_or_archived',
  'current',
  'deferred',
  'conflict',
  'old',
  'assigned',
  'unassigned',
];
export function monthStartTbilisi(at: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tbilisi',
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(at);
  const year = Number(parts.find((part) => part.type === 'year').value);
  const month = Number(parts.find((part) => part.type === 'month').value);
  // Asia/Tbilisi has used UTC+04 without seasonal clock changes since 2005.
  return new Date(Date.UTC(year, month - 1, 1) - 4 * 3600000);
}
export function validateReminderBoundary(boundary: ReminderBoundary) {
  requireFact(
    boundary?.cutoverAt instanceof Date &&
      Number.isFinite(boundary.cutoverAt.getTime()) &&
      boundary.cutoverAt.getUTCFullYear() >= 2006 &&
      boundary.monthStart instanceof Date &&
      boundary.monthStart.getTime() ===
        monthStartTbilisi(boundary.cutoverAt).getTime(),
    'REMINDER_BOUNDARY_INVALID',
  );
  return boundary;
}
export function classifyReminderImport(
  row: mongo.Document,
  relation: RequestRelation,
  boundary: ReminderBoundary,
): { group: ImportGroup; assignedAt?: Date } {
  if (row.accepted === true || row.status === 'archived')
    return { group: 'accepted_or_archived' };
  if (
    Object.prototype.hasOwnProperty.call(row, 'assignmentRevision') ||
    (row.createdAt instanceof Date && row.createdAt >= boundary.cutoverAt)
  )
    return { group: 'current' };
  if (
    row.acceptancePending ||
    row.legacyHandoffAcceptance ||
    (relation.kind === 'linked' &&
      [
        'reservation',
        'activeSave',
        'writeAttempt',
        'registrationWrite',
        'lifecycleOperation',
        'replyOperation',
        'deliveryOperation',
      ].some((key) => relation.application[key] != null))
  )
    return { group: 'deferred' };
  if (
    relation.kind === 'conflict' ||
    !(row.createdAt instanceof Date) ||
    !Number.isFinite(row.createdAt.getTime()) ||
    (row.accepted != null && row.accepted !== false)
  )
    return { group: 'conflict' };
  if (row.createdAt < boundary.monthStart) return { group: 'old' };
  if (!rawId(row.psychologist))
    return { group: row.psychologist == null ? 'unassigned' : 'conflict' };
  if (relation.kind === 'ordinary')
    return { group: 'assigned', assignedAt: row.createdAt };
  const event = row.handoffHistory?.filter(
    (item: mongo.Document) =>
      item.revision === row.websiteHandoff.revision &&
      item.state === 'awaiting' &&
      rawId(item.owner) === rawId(row.psychologist),
  );
  if (
    event?.length !== 1 ||
    !(event[0].at instanceof Date) ||
    event[0].at < row.createdAt ||
    event[0].at >= boundary.cutoverAt
  )
    return { group: 'conflict' };
  return { group: 'assigned', assignedAt: event[0].at };
}
export class TherapyReminderImport {
  constructor(
    readonly db: mongo.Db,
    private readonly handoffs?: ApplicationHandoffService,
  ) {}
  private get progress() {
    return this.db.collection<mongo.Document & { _id: string }>(
      reminderImportCollection,
    );
  }
  async boundary() {
    const row = await this.progress.findOne({ _id: reminderImportId });
    requireFact(row, 'REMINDER_BOUNDARY_MISSING');
    return validateReminderBoundary({
      cutoverAt: row.cutoverAt,
      monthStart: row.monthStart,
    });
  }
  async fixBoundary(cutoverAt: Date) {
    const boundary = validateReminderBoundary({
      cutoverAt,
      monthStart: monthStartTbilisi(cutoverAt),
    });
    const existing = await this.progress.findOne({ _id: reminderImportId });
    if (existing) {
      requireFact(
        existing.cutoverAt?.getTime() === cutoverAt.getTime() &&
          existing.monthStart?.getTime() === boundary.monthStart.getTime(),
        'REMINDER_BOUNDARY_CONFLICT',
      );
      return boundary;
    }
    await this.progress.insertOne({ _id: reminderImportId, ...boundary });
    return boundary;
  }
  private async classify(
    row: mongo.WithId<mongo.Document>,
    boundary: ReminderBoundary,
  ) {
    const relation = await new TherapyRequestRelations(this.db).classify(row);
    const classification = classifyReminderImport(row, relation, boundary);
    if (['old', 'assigned', 'unassigned'].includes(classification.group)) {
      try {
        await new CourseRecords(this.db).checkPending(row);
      } catch {
        return { relation, classification: { group: 'conflict' as const } };
      }
    }
    return { relation, classification };
  }
  async calculate() {
    const boundary = await this.boundary();
    const groups = Object.fromEntries(
      importGroups.map((group) => [group, 0]),
    ) as Record<ImportGroup, number>;
    const sources = { ordinary: 0, linked: 0, conflict: 0 };
    const stages = {
      before3: 0,
      psychologist3: 0,
      psychologist7: 0,
      archive: 0,
    };
    let viewed = 0,
      unknownCreators = 0;
    const cursor = this.db
      .collection('therapyrequests')
      .find({})
      .sort({ _id: 1 })
      .batchSize(100);
    try {
      for await (const row of cursor) {
        const { relation, classification } = await this.classify(row, boundary);
        viewed++;
        groups[classification.group]++;
        sources[relation.kind]++;
        if (!originalCreator(row)) unknownCreators++;
        if (classification.assignedAt) {
          const { assignedAt } = classification;
          const { cutoverAt } = boundary;
          stages[
            assignedAt <= assignedThrough(cutoverAt, 'archive')
              ? 'archive'
              : assignedAt <= assignedThrough(cutoverAt, 'attention')
              ? 'psychologist7'
              : assignedAt <= assignedThrough(cutoverAt, 'first')
              ? 'psychologist3'
              : 'before3'
          ]++;
        }
      }
    } finally {
      await cursor.close();
    }
    requireFact(
      Object.values(groups).reduce((sum, count) => sum + count, 0) === viewed,
      'REMINDER_COUNT_MISMATCH',
    );
    return { viewed, groups, sources, stages, unknownCreators };
  }
  async apply(stop = () => false) {
    requireFact(this.handoffs, 'REMINDER_EXECUTOR_MISSING');
    const boundary = await this.boundary();
    const version = await readCourseVersion(this.db);
    requireFact(version?.version === schemaVersion, 'COURSE_SCHEMA_MISSING');
    const counts = { applied: 0, deferred: 0, conflict: 0 };
    const records = new CourseRecords(this.db);
    // Complete only this import's durable reservations, never unrelated work.
    const reservations = this.db
      .collection('applications')
      .find({
        $or: [
          {
            'reservation.kind': 'system_archive',
            'reservation.reason': 'initial_cleanup',
            'reservation.cutoverAt': boundary.cutoverAt,
          },
          { 'reservation.kind': 'reminder_initialize' },
        ],
      })
      .sort({ _id: 1 })
      .batchSize(100);
    try {
      for await (const app of reservations) {
        if (stop()) return counts;
        try {
          await this.handoffs.finish(app as never);
        } catch {
          counts.deferred++;
        }
      }
    } finally {
      await reservations.close();
    }
    for (const phase of ['old', 'current'] as const) {
      const cursor = records.requests.find({}).sort({ _id: 1 }).batchSize(100);
      try {
        for await (const row of cursor) {
          if (stop()) return counts;
          const { relation, classification } = await this.classify(
            row,
            boundary,
          );
          const { group, assignedAt } = classification;
          if (group === 'deferred' || group === 'conflict') {
            if (phase === 'current') counts[group]++;
            continue;
          }
          if (
            (phase === 'old') !== (group === 'old') ||
            !['old', 'assigned', 'unassigned'].includes(group)
          )
            continue;
          try {
            let changed = false;
            if (group === 'old')
              changed =
                relation.kind === 'linked'
                  ? await this.handoffs.systemArchive(
                      row,
                      'initial_cleanup',
                      boundary.cutoverAt,
                      boundary,
                    )
                  : await new CourseArchive(records).archivePending(
                      row,
                      'initial_cleanup',
                      boundary.cutoverAt,
                      boundary,
                    );
            else if (relation.kind === 'linked')
              changed = await this.handoffs.initializeReminders(
                row,
                assignedAt,
              );
            else {
              const assignment = assignedAt
                ? beginAssignment(row, assignedAt)
                : endAssignment(row);
              changed =
                (
                  await records.requests.updateOne(
                    {
                      _id: row._id,
                      ...selectedAssignmentFence(row),
                      ...assignmentFence(row),
                      createdAt: row.createdAt,
                    },
                    { $set: assignment.$set },
                  )
                ).matchedCount === 1;
            }
            counts[changed ? 'applied' : 'deferred']++;
          } catch {
            counts.conflict++;
          }
          await this.progress.updateOne(
            { _id: reminderImportId, ...boundary },
            { $set: { phase, lastConsidered: row._id, counts } },
          );
        }
      } finally {
        await cursor.close();
      }
    }
    await this.progress.updateOne(
      { _id: reminderImportId, ...boundary },
      {
        $set: {
          phase:
            counts.deferred || counts.conflict
              ? 'needs_attention'
              : 'completed',
          counts,
        },
      },
    );
    return counts;
  }
}
