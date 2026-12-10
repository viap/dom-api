import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { mongo } from 'mongoose';
import {
  CourseRecords,
  courseWriteConcern,
  Entry,
  conflict,
  newId,
  oid,
  rawId,
} from './course-records';

export interface ManualCommand {
  key: string;
  signature: string;
  explicit: boolean;
  provision?: () => Promise<unknown>;
}

export function manualDigest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// All writers of a person's courses increment the same monotonic generation.
// A missing generation is the legacy zero. A failed admission cannot later
// succeed with its old generation, even if the visible roster changes back.
export class CourseOpening {
  constructor(
    readonly records: CourseRecords,
    readonly owner: string,
    readonly user: string,
  ) {
    this.owner = oid(owner).toHexString();
    this.user = oid(user).toHexString();
  }
  get versionPath() {
    return 'courseVersions.' + this.user;
  }
  get lockPath() {
    return 'courseLocks.' + this.user;
  }
  generation(profile: mongo.Document) {
    return profile.courseVersions?.[this.user] ?? 0;
  }
  lock(profile: mongo.Document) {
    return profile.courseLocks?.[this.user];
  }

  guard(version: number) {
    return {
      _id: oid(this.owner),
      [this.versionPath]: version === 0 ? { $in: [null, 0] } : version,
      [this.lockPath]: null,
    };
  }
  async profile() {
    return this.records.profiles.findOne({ _id: oid(this.owner) });
  }
  entries(profile: mongo.Document): Entry[] {
    if (profile.clients != null && !Array.isArray(profile.clients))
      conflict('CLIENTS_INVALID', this.owner);
    return (profile.clients ?? []).filter(
      (entry: Entry) => rawId(entry?.user) === this.user,
    );
  }
  async reserve(version: number, operationId: string) {
    return (
      (
        await this.records.profiles.updateOne(this.guard(version), {
          $set: { [this.lockPath]: operationId },
          $inc: { [this.versionPath]: 1 },
        })
      ).matchedCount === 1
    );
  }
  async release(operationId: string) {
    await this.records.profiles.updateOne(
      {
        _id: oid(this.owner),
        [this.lockPath]: operationId,
        ['manualIntents.' + this.user]: null,
      },
      {
        $unset: { [this.lockPath]: '' },
        $inc: { [this.versionPath]: 1 },
      },
    );
  }

  async assertAvailable(profile: mongo.Document, target: string) {
    const operation = this.lock(profile);
    if (typeof operation === 'string' && operation.startsWith('transition:')) {
      const [, requestId, action] = operation.split(':');
      throw new ConflictException({
        statusCode: 409,
        code: 'OPENING_BUSY',
        targetId: target,
        resumeRequestId: requestId,
        resumeAction: action,
      });
    }
    const blocking = operation
      ? await this.records.requests.findOne(
          { 'acceptance.owner': this.owner, 'acceptance.id': operation },
          { projection: { _id: 1 } },
        )
      : await this.records.pendingFor(this.owner, this.user);
    if (operation || blocking)
      conflict('OPENING_BUSY', target, rawId(blocking?._id));
  }

  private async activeCount(profile: mongo.Document) {
    let count = 0;
    for (const entry of this.entries(profile)) {
      if (
        !(await this.records.checkEntry(this.owner, entry, this.owner)).archived
      )
        count++;
    }
    return count;
  }

  async addManual(
    descr: string,
    allowExisting: boolean,
    command?: ManualCommand,
  ) {
    const profile = await this.profile();
    if (!profile) return false;
    const ownerUser = rawId(profile.user);
    const path = 'manualIntents.' + this.user;
    const signature =
      command?.signature ??
      manualDigest([this.owner, this.user, descr, allowExisting]);
    const receiptPath = command && 'manualReceipts.' + command.key;
    const receipt = command && profile.manualReceipts?.[command.key];
    if (
      receipt?.pending &&
      (receipt.signature !== signature || receipt.client !== this.user)
    )
      conflict('MANUAL_COMMAND_REPLAY', this.owner);
    if (receipt && !receipt.pending) {
      if (receipt.signature !== signature || !command.explicit)
        conflict('MANUAL_COMMAND_REPLAY', this.owner);
      return true;
    }
    let intent = profile.manualIntents?.[this.user];
    if (intent) {
      if (
        intent.signature !== signature ||
        intent.key !== (command?.key ?? null) ||
        intent.operation !== this.lock(profile)
      )
        conflict('OPENING_BUSY', this.owner);
    } else {
      if (!(await this.records.ownerExists(profile)))
        conflict('OWNER_USER_MISSING', this.owner);
      await this.assertAvailable(profile, this.owner);
      const active = await this.activeCount(profile);
      if (active) {
        if (allowExisting && active === 1) return true;
        conflict('ACTIVE_COURSE', this.owner);
      }
      intent = {
        operation: 'manual:' + newId(),
        entryId: newId(),
        client: this.user,
        ownerUser,
        signature,
        key: command?.key ?? null,
      };
      const claimed = await this.records.profiles.updateOne(
        {
          ...this.guard(this.generation(profile)),
          user: profile.user,
          [path]: { $exists: false },
          ...(receiptPath ? { [receiptPath]: { $exists: false } } : {}),
        },
        {
          $set: {
            [path]: intent,
            [this.lockPath]: intent.operation,
            ...(receiptPath
              ? {
                  [receiptPath]: {
                    pending: true,
                    signature,
                    client: this.user,
                  },
                }
              : {}),
          },
          $inc: { [this.versionPath]: 1 },
        },
        { writeConcern: courseWriteConcern },
      );
      if (!claimed.matchedCount) conflict('OPENING_BUSY', this.owner);
    }
    const guard = {
      _id: oid(this.owner),
      user: profile.user,
      [this.lockPath]: intent.operation,
      [path + '.operation']: intent.operation,
    };
    const release = {
      $unset: { [path]: '', [this.lockPath]: '' },
      $inc: { [this.versionPath]: 1 },
    } as const;
    const abort = {
      ...release,
      $unset: {
        ...release.$unset,
        ...(receiptPath ? { [receiptPath]: '' } : {}),
      },
    };
    if (intent.ownerUser !== ownerUser) conflict('OWNER_MISMATCH', this.owner);
    for (const id of new Set([ownerUser, this.user])) {
      if (id === this.user && command?.provision) await command.provision();
      if (
        !(
          await this.records.users.updateOne(
            { _id: oid(id) },
            { $inc: { courseUseVersion: 1 } },
            { writeConcern: courseWriteConcern },
          )
        ).matchedCount
      ) {
        await this.records.profiles.updateOne(guard, abort, {
          writeConcern: courseWriteConcern,
        });
        conflict(
          id === ownerUser ? 'OWNER_USER_MISSING' : 'CLIENT_USER_MISSING',
          this.owner,
        );
      }
    }
    const fresh = await this.profile();
    if (
      !fresh ||
      fresh.manualIntents?.[this.user]?.operation !== intent.operation
    ) {
      if (
        fresh?.clients?.some(
          (e) =>
            rawId(e.clientEntryId) === intent.entryId &&
            rawId(e.user) === this.user,
        )
      )
        return true;
      conflict('OPENING_BUSY', this.owner);
    }
    if (rawId(fresh.user) !== ownerUser || (await this.activeCount(fresh))) {
      await this.records.profiles.updateOne(guard, abort, {
        writeConcern: courseWriteConcern,
      });
      conflict('CHOICE_STALE', this.owner);
    }
    const published = await this.records.profiles.updateOne(
      {
        ...guard,
        [this.versionPath]: this.generation(fresh),
        clients: fresh.clients ?? null,
      },
      {
        ...release,
        $push: {
          clients: {
            clientEntryId: intent.entryId,
            user: oid(this.user),
            descr,
          },
        },
        ...(receiptPath
          ? { $set: { [receiptPath]: { signature, entryId: intent.entryId } } }
          : {}),
      },
      { writeConcern: courseWriteConcern },
    );
    if (!published.matchedCount) {
      const latest = await this.profile();
      if (
        !latest?.clients?.some(
          (e) =>
            rawId(e.clientEntryId) === intent.entryId &&
            rawId(e.user) === this.user,
        )
      )
        conflict('OPENING_BUSY', this.owner);
    }
    return true;
  }
}
