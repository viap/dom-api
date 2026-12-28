import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { mongo, Types } from 'mongoose';
import { HttpException, Logger } from '@nestjs/common';
import {
  inboxApplication,
  publishedApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';

const instance = randomUUID();
const startedAt = new Date(Date.now() - process.uptime() * 1000);
const active = new Set<string>();
const owner = { host: hostname(), pid: process.pid, instance, startedAt };

export interface DeliveryOperation {
  key: string;
  kind: string;
  owner: typeof owner;
  command: Record<string, any>;
  startedAt: Date;
  uncertain?: boolean;
}

// Recovery failures must not hide later rows or prevent the API from starting.
// Diagnostics deliberately exclude payloads, identifiers and driver messages.
export async function isolateDeliveryRecovery(
  step: string,
  work: () => Promise<unknown>,
): Promise<void> {
  try {
    await work();
  } catch {
    new Logger('ApplicationDeliveryOperation').error(`${step}_failed`);
  }
}

// Shared by all connections in this process. A timer is never proof that a
// previous writer stopped; recovery cannot race a still-running callback.
export function deliveryOwnerStopped(operation: DeliveryOperation): boolean {
  if (!operation?.owner) return false;
  const previous = operation.owner;
  if (previous.host !== owner.host) return false;
  if (previous.pid === owner.pid) {
    if (previous.instance === instance) return !active.has(operation.key);
    return new Date(previous.startedAt) < startedAt;
  }
  try {
    process.kill(previous.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Both admission and takeover persist uncertain=true before running work.
// A missing acknowledgement cannot make that operation safe to replay.
function uncertainDeliveryWrite(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const failure = error as {
    name?: string;
    code?: number;
    writeConcernError?: unknown;
    writeConcernErrors?: unknown[];
    result?: { writeConcernError?: unknown };
  };
  return Boolean(
    /Mongo(Network|ServerSelection|OperationTimeout|WriteConcern)/.test(
      failure.name ?? '',
    ) ||
      failure.code === 64 ||
      failure.writeConcernError ||
      failure.writeConcernErrors?.length ||
      failure.result?.writeConcernError,
  );
}

async function releaseFailedDelivery(
  parents: mongo.Collection,
  id: Types.ObjectId,
  key: string,
  error: unknown,
) {
  if (uncertainDeliveryWrite(error)) return;
  await isolateDeliveryRecovery('delivery_recovery_release', async () => {
    const filter = { _id: id, 'deliveryOperation.key': key };
    if (error instanceof HttpException)
      await parents.updateOne(filter, { $unset: { deliveryOperation: '' } });
    else
      await parents.updateOne(filter, {
        $set: { 'deliveryOperation.uncertain': false },
      });
  });
}

export async function runDeliveryOperation<T>(
  db: mongo.Db,
  id: Types.ObjectId,
  kind: string,
  command: Record<string, any>,
  work: (operation: DeliveryOperation) => Promise<T>,
  options: { hidden?: boolean; expected?: Record<string, any> } = {},
): Promise<{ value: T } | null> {
  const operation: DeliveryOperation = {
    key: randomUUID(),
    kind,
    command,
    owner,
    startedAt: new Date(),
    uncertain: true,
  };
  active.add(operation.key);
  const parents = db.collection('applications');
  try {
    const admitted = await parents.updateOne(
      {
        _id: id,
        ...(options.hidden ? publishedApplication() : inboxApplication()),
        ...unownedApplication(),
        replyOperation: null,
        deliveryOperation: null,
        ...options.expected,
      },
      { $set: { deliveryOperation: operation } },
    );
    if (!admitted.matchedCount) return null;
    const value = await work(operation);
    await parents.updateOne(
      { _id: id, 'deliveryOperation.key': operation.key },
      {
        $unset: { deliveryOperation: '' },
      },
    );
    return { value };
  } catch (error) {
    await releaseFailedDelivery(parents, id, operation.key, error);
    throw error;
  } finally {
    active.delete(operation.key);
  }
}

export function deliveryRecoveryCursor(db: mongo.Db, kinds: string[]) {
  return db
    .collection('applications')
    .find({
      ...publishedApplication(),
      'deliveryOperation.kind': { $in: kinds },
      // Only offline, drained-owner recovery may clear uncertainty.
      'deliveryOperation.uncertain': { $ne: true },
    })
    .sort({ _id: 1 })
    .batchSize(100);
}

export async function recoverDeliveryOperations(
  db: mongo.Db,
  kinds: string[],
  recover: (
    row: mongo.Document,
    operation: DeliveryOperation,
  ) => Promise<void | false>,
): Promise<void> {
  const parents = db.collection('applications');
  const rows = deliveryRecoveryCursor(db, kinds);
  try {
    for await (const row of rows) {
      const previous = row.deliveryOperation as DeliveryOperation;
      if (!deliveryOwnerStopped(previous)) continue;
      const key = randomUUID();
      active.add(key);
      try {
        const takeover = await parents.updateOne(
          {
            _id: row._id,
            deliveryOperation: previous,
          },
          {
            $set: {
              'deliveryOperation.key': key,
              'deliveryOperation.owner': owner,
              'deliveryOperation.uncertain': true,
            },
          },
        );
        if (!takeover.matchedCount) continue;
        const operation = { ...previous, key, owner };
        const recovered = await recover(row, operation);
        if (recovered === false) continue;
        await parents.updateOne(
          {
            _id: row._id,
            deliveryOperation: { ...previous, key, owner, uncertain: true },
          },
          {
            $unset: { deliveryOperation: '' },
          },
        );
      } catch (error) {
        await releaseFailedDelivery(parents, row._id, key, error);
        new Logger('ApplicationDeliveryOperation').error(
          'delivery_recovery_failed',
        );
      } finally {
        active.delete(key);
      }
    }
  } finally {
    await rows.close();
  }
}
