import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model } from 'mongoose';
import { Role } from '@/roles/enums/roles.enum';
import {
  UsersService,
  UserRoleIdentityProjection,
} from '@/users/users.service';
import { parsePublicWebUrl } from '@/common/utils/web-origin';
import { Application, ApplicationDocument } from './schemas/application.schema';
import {
  ApplicationAssignmentDelivery,
  ApplicationAssignmentDeliveryDocument,
  DeliveryResult,
  NoticePart,
} from './schemas/application-assignment-delivery.schema';
import { ApplicationHandoffService } from './application-handoff.service';
import {
  canCoordinate,
  canManageApplication,
  commandDigest,
  isClosedApplication,
} from './application-editor';
import { buildApplicationAdminUrl } from './application-notification';
import { AssignmentNotice } from './types/application-handoff';

type Parts = Array<{
  duty: NoticePart;
  revision: number;
  notice: AssignmentNotice;
}>;
type Candidate = {
  applicationId: string;
  userId: string;
  telegramId: string;
  key: string;
};
type Session = { userId: string; telegramId: string };

const leaseMs = 60_000;
const paths: Record<NoticePart, string> = {
  coordinator: 'coordinatorNotice',
  psychologist: 'handoff.notice',
  followup: 'handoff.followup',
};
const duties = Object.keys(paths) as NoticePart[];

function currentNotice(application: Application, duty: NoticePart) {
  if (duty === 'coordinator') return application.coordinatorNotice;
  return duty === 'psychologist'
    ? application.handoff?.notice
    : application.handoff?.followup;
}

@Injectable()
export class ApplicationAssignmentDeliveryService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly publicWebOrigin: string;
  private readonly logger = new Logger(
    ApplicationAssignmentDeliveryService.name,
  );
  private expiryTimer?: NodeJS.Timeout;
  private expirySweep?: Promise<void>;

  constructor(
    @InjectModel(Application.name)
    private readonly applications: Model<ApplicationDocument>,
    @InjectModel(ApplicationAssignmentDelivery.name)
    private readonly deliveries: Model<ApplicationAssignmentDeliveryDocument>,
    private readonly handoffs: ApplicationHandoffService,
    private readonly users: UsersService,
    config: ConfigService,
  ) {
    this.publicWebOrigin = config.get<string>('PUBLIC_WEB_URL');
  }

  onApplicationBootstrap() {
    this.expiryTimer = setInterval(() => {
      if (this.expirySweep) return;
      this.expirySweep = this.expire(new Date())
        .catch((error: Error) =>
          this.logger.warn(`Application assignment expiry: ${error.name}`),
        )
        .finally(() => {
          this.expirySweep = undefined;
        });
    }, leaseMs / 2);
    this.expiryTimer.unref();
  }

  async onApplicationShutdown() {
    clearInterval(this.expiryTimer);
    await this.expirySweep;
  }

  private groups(
    application: Application,
    user: UserRoleIdentityProjection,
    now: Date,
  ) {
    const handoff = application.handoff;
    const coordinator = String(application.assignedTo ?? '');
    const userId = String(user._id);
    const sameCoordinator = userId === coordinator && canCoordinate(user.roles);
    const samePsychologist =
      !isClosedApplication(application.status) &&
      userId === handoff?.recipientId &&
      user.roles.includes(Role.Psychologist);
    const coordinatorNotice = application.coordinatorNotice;
    const groups = new Map<string, Parts>();
    const add = (
      duty: NoticePart,
      revision: number,
      notice?: AssignmentNotice,
    ) => {
      if (
        !notice ||
        !['pending', 'retryable'].includes(notice.state) ||
        notice.dueAt > now ||
        notice.retryAt > now
      )
        return;
      const group = groups.get(notice.operation) ?? [];
      group.push({ duty, revision, notice });
      groups.set(notice.operation, group);
    };
    if (
      sameCoordinator &&
      !(
        samePsychologist &&
        handoff.state === 'planned' &&
        handoff.notice?.operation === coordinatorNotice?.operation
      )
    ) {
      add(
        'coordinator',
        application.coordinatorRevision ?? 0,
        coordinatorNotice,
      );
    }
    if (samePsychologist && handoff.state === 'awaiting') {
      add('psychologist', handoff.revision, handoff.notice);
    }
    if (
      sameCoordinator &&
      !isClosedApplication(application.status) &&
      handoff?.state === 'needs_psychologist'
    ) {
      add('followup', handoff.revision, handoff.followup);
    }
    return [...groups].map(([operation, parts]) => ({
      parts,
      key: commandDigest([
        operation,
        userId,
        parts.map(({ duty, revision, notice }) => [
          duty,
          revision,
          notice.claimId ?? null,
          duty === 'followup' ? application.coordinatorRevision ?? 0 : null,
        ]),
      ]),
    }));
  }

  async due(sessions: Session[], now = new Date()): Promise<Candidate[]> {
    await this.expire(now);
    if (!sessions.length) return [];
    const directory = await this.users.getByRolesOrIds(
      [],
      sessions.map(({ userId }) => userId),
    );
    const sessionKeys = new Set(
      sessions.map(({ userId, telegramId }) => `${userId}:${telegramId}`),
    );
    const users = new Map(
      directory
        .filter(
          (user) =>
            user.telegramId &&
            sessionKeys.has(`${user._id}:${user.telegramId}`),
        )
        .map((user) => [String(user._id), user]),
    );
    if (!users.size) return [];
    const coordinatorIds = [...users]
      .filter(([, user]) => canCoordinate(user.roles))
      .map(([id]) => id);
    const psychologistIds = [...users]
      .filter(([, user]) => user.roles.includes(Role.Psychologist))
      .map(([id]) => id);
    const query = (duty: NoticePart) => ({
      [`${paths[duty]}.state`]: { $in: ['pending', 'retryable'] },
      [`${paths[duty]}.dueAt`]: { $lte: now },
      [`${paths[duty]}.retryAt`]: { $not: { $gt: now } },
      ...(duty === 'psychologist'
        ? {
            'handoff.state': 'awaiting' as const,
            'handoff.recipientId': { $in: psychologistIds },
          }
        : { assignedTo: { $in: coordinatorIds } }),
    });
    const applications = await this.applications
      .find({
        reservation: null,
        activeSave: null,
        $or: duties.map(query),
      })
      .sort({ _id: 1 })
      .limit(100)
      .lean()
      .exec();
    return applications.flatMap((application) => {
      const recipients = new Set([
        String(application.assignedTo ?? ''),
        application.handoff?.recipientId,
      ]);
      return [...recipients].flatMap((userId) => {
        const user = users.get(userId);
        return user
          ? this.groups(application, user, now).map(({ key }) => ({
              applicationId: String(application._id),
              userId,
              telegramId: user.telegramId,
              key,
            }))
          : [];
      });
    });
  }

  async claim(
    applicationId: string,
    key: string,
    session: Session,
    now = new Date(),
  ) {
    const application = await this.handoffs.findApplication(applicationId);
    if (application.reservation || application.activeSave) return null;
    const [user] = await this.users.getByRolesOrIds([], [session.userId]);
    if (!user?.telegramId || user.telegramId !== session.telegramId)
      return null;
    const group = this.groups(application, user, now).find(
      (entry) => entry.key === key,
    );
    if (!group) return null;
    const psychologist = group.parts.find(({ duty }) => duty === 'psychologist');
    if (psychologist) {
      const current = await this.handoffs.eligiblePsychologist(
        application.handoff.psychologistId,
      );
      if (current?.recipientId !== session.userId) {
        await this.handoffs.changeApplication(application, {
          'handoff.notice': { ...application.handoff.notice, state: 'failed' },
        });
        return null;
      }
    }
    const { parts } = group;
    const render = parts.map(({ duty }) => duty);
    const adminUrl =
      canManageApplication(user.roles) &&
      render.some((duty) => duty !== 'psychologist')
        ? buildApplicationAdminUrl(
            parsePublicWebUrl(this.publicWebOrigin),
            applicationId,
          )
        : undefined;
    const claimId = randomUUID();
    const expiresAt = new Date(now.getTime() + leaseMs);
    await this.deliveries.create({
      _id: claimId,
      applicationId,
      userId: session.userId,
      telegramId: session.telegramId,
      parts: parts.map(({ duty, revision }) => ({ duty, revision })),
      expiresAt,
    });
    const claimed = await this.handoffs.changeApplication(
      application,
      Object.fromEntries(
        parts.map(({ duty, notice }) => [
          paths[duty],
          {
            ...notice,
            state: 'claimed',
            claimId,
            expiresAt,
          },
        ]),
      ),
    );
    if (!claimed) {
      await this.deliveries.deleteOne({ _id: claimId }).exec();
      return null;
    }
    await this.deliveries
      .updateOne({ _id: claimId }, { $set: { grantedAt: now } })
      .exec();
    return {
      claimId,
      telegramId: session.telegramId,
      applicationId,
      formType: application.formType,
      duties: render,
      plain: parts.some(({ notice }) => notice.plain),
      ...(adminUrl ? { adminUrl } : {}),
      ...(psychologist && application.handoff.requestId
        ? {
            requestCard: {
              requestId: application.handoff.requestId,
              revision: psychologist.revision,
            },
          }
        : {}),
    };
  }

  async report(claimId: string, result: DeliveryResult, now = new Date()) {
    const delivery =
      (await this.deliveries
        .findOneAndUpdate(
          {
            _id: claimId,
            grantedAt: { $exists: true },
            $or: [
              { result: null },
              ...(result.outcome !== 'unknown'
                ? [{ 'result.outcome': 'unknown' as const }]
                : []),
            ],
          },
          { $set: { result } },
          { new: true },
        )
        .lean()
        .exec()) ??
      (await this.deliveries
        .findOne({ _id: claimId, grantedAt: { $exists: true } })
        .lean()
        .exec());
    if (!delivery) return false;
    return this.applyReport(delivery, now);
  }

  private async applyReport(
    delivery: ApplicationAssignmentDelivery,
    now: Date,
  ) {
    const application = await this.handoffs.findApplication(
      delivery.applicationId,
    );
    const patch = Object.fromEntries(
      delivery.parts.flatMap(({ duty }) => {
        const notice = currentNotice(application, duty);
        if (
          notice?.claimId !== delivery._id ||
          !['claimed', 'unknown'].includes(notice.state)
        )
          return [];
        const outcome = delivery.result.outcome;
        const state =
          outcome === 'markup'
            ? notice.plain
              ? 'failed'
              : 'retryable'
            : outcome;
        const retryAt =
          outcome === 'retryable' && delivery.result.retryAfter
            ? new Date(now.getTime() + delivery.result.retryAfter * 1000)
            : null;
        return [
          [
            paths[duty],
            {
              ...notice,
              state,
              retryAt,
              ...(outcome === 'markup' ? { plain: true } : {}),
            },
          ],
        ];
      }),
    );
    return (
      !Object.keys(patch).length ||
      !!(await this.handoffs.changeApplication(application, patch))
    );
  }

  async expire(now: Date) {
    const applications = await this.applications
      .find({
        reservation: null,
        activeSave: null,
        $or: duties.map((duty) => ({
          [`${paths[duty]}.state`]: 'claimed',
          [`${paths[duty]}.expiresAt`]: { $lte: now },
        })),
      })
      .limit(100)
      .lean()
      .exec();
    await Promise.all(
      applications.map(async (application) => {
        const expired = duties.flatMap((duty) => {
          const notice = currentNotice(application, duty);
          return notice?.state === 'claimed' && notice.expiresAt <= now
            ? [{ duty, notice }]
            : [];
        });
        for (const { duty, notice } of expired) {
          const delivery = await this.deliveries
            .findOne({ _id: notice.claimId })
            .lean()
            .exec();
          if (delivery?.result) {
            await this.applyReport(delivery, now);
          } else {
            await this.handoffs.changeApplication(application, {
              [paths[duty]]: { ...notice, state: 'unknown' },
            });
          }
        }
      }),
    );
  }
}
