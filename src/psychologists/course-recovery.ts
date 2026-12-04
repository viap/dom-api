import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  linkSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { mongo } from 'mongoose';
import {
  Receipt,
  ready,
  validateReceipt,
  runtimeInvariants,
} from './course-migration';
import {
  digest,
  domain,
  requireFact,
  snapshot,
  Snapshot,
} from './course-migration-snapshot';

export type RecoveryProof = {
  kind: 'course-recovery-v1';
  receiptSha256: string;
  archiveSha256: string;
  content: string;
};
export function portableDigest(data: Snapshot, key: string) {
  return digest(
    key,
    JSON.stringify(
      Object.keys(data.catalog)
        .sort()
        .map((name) => [
          name,
          data.catalog[name].split(':').slice(1),
          Object.entries(data.hashes[name]).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        ]),
    ),
  );
}

// Publish a complete signed envelope without replacing any existing name.
// Interruption can leave a private temporary link for the operator to remove.
export function publishRecovery(file: string, value: unknown, key: string) {
  requireFact(isAbsolute(file), 'RECOVERY_OUTPUT_PATH');
  const dir = dirname(file);
  const temp = join(dir, '.course-recovery-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      const data = JSON.stringify(value);
      writeFileSync(
        fd,
        JSON.stringify({ data, mac: digest(key, data) }) + '\n',
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, file);
    } catch (e) {
      requireFact(
        (e as NodeJS.ErrnoException).code !== 'EEXIST',
        'RECOVERY_OUTPUT_EXISTS',
      );
      throw e;
    }
    const directory = openSync(dir, 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    unlinkSync(temp);
  }
}

export async function checkArchive(file: string, authorized: string) {
  requireFact(/^[a-f0-9]{64}$/.test(authorized), 'RECOVERY_ARCHIVE_SHA256');
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  } catch {
    requireFact(false, 'RECOVERY_ARCHIVE_UNREADABLE');
  }
  requireFact(hash.digest('hex') === authorized, 'RECOVERY_ARCHIVE_MISMATCH');
  return authorized;
}

type Identity = Receipt['target'];
type RecoveryInputs = {
  source: Receipt;
  receiptSha256: string;
  target: Identity;
  expectedUuids: string;
  archiveSha256?: string;
};
function checkRebindProvenance(source: Receipt, target: Identity) {
  const old = source.target;
  const nonblank = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  requireFact(
    nonblank(old?.deployment) &&
      nonblank(old?.database) &&
      typeof source.toolVersion === 'string' &&
      /^course-offline-v1:[a-f0-9]{64}$/.test(source.toolVersion) &&
      source.catalog &&
      Object.keys(source.catalog).length === domain.length &&
      domain.every(
        (n) =>
          typeof source.catalog[n] === 'string' &&
          /^[a-f0-9]{32}:[a-f0-9]{64}$/.test(source.catalog[n]),
      ) &&
      source.catalog.psychologists.split(':')[0] === old.profileUuid &&
      source.historical.every(
        (v, i, a) =>
          typeof v === 'string' &&
          /^[a-f0-9]{64}$/.test(v) &&
          (!i || a[i - 1] < v),
      ) &&
      (source.origin === 'offline-cutover'
        ? nonblank(old.release) && nonblank(old.backup)
        : old.release === undefined && old.backup === undefined),
    'REBIND_PROVENANCE',
  );
  requireFact(
    old.deployment !== target.deployment,
    'RECOVERY_TARGET_UNCHANGED',
  );
  requireFact(
    old.database === target.database && old.profileUuid === target.profileUuid,
    'TARGET_MISMATCH',
  );
}
async function checkRebindFence(db: mongo.Db, target: Identity) {
  const admin = db.admin();
  const host = await admin.command({ hostInfo: 1 });
  requireFact(host.system?.hostname === target.deployment, 'TARGET_DEPLOYMENT');
  const ttl = await admin.command({ getParameter: 1, ttlMonitorEnabled: 1 });
  requireFact(ttl.ttlMonitorEnabled === false, 'REBIND_TTL_FENCE');
}
export async function recover(
  db: mongo.Db,
  key: string,
  input: RecoveryInputs,
  output: string,
  operation:
    | { mode: 'rebind-host' }
    | { mode: 'recovery-proof' }
    | { mode: 'reattest'; proof: RecoveryProof },
) {
  const { source, target, receiptSha256, archiveSha256, expectedUuids } = input;
  validateReceipt(source);
  const hello = await db.admin().command({ hello: 1 });
  requireFact(
    !hello.setName &&
      hello.msg !== 'isdbgrid' &&
      hello.isWritablePrimary === true,
    'RECOVERY_TOPOLOGY',
  );
  if (operation.mode !== 'rebind-host')
    requireFact(
      archiveSha256 && /^[a-f0-9]{64}$/.test(archiveSha256),
      'RECOVERY_ARCHIVE_SHA256',
    );
  if (operation.mode === 'rebind-host') {
    checkRebindProvenance(source, target);
    await checkRebindFence(db, target);
  } else if (operation.mode === 'recovery-proof') {
    requireFact(
      source.target.deployment === target.deployment,
      'TARGET_MISMATCH',
    );
    await ready(db, key, source);
  } else {
    const p = operation.proof;
    requireFact(
      p?.kind === 'course-recovery-v1' &&
        p.receiptSha256 === receiptSha256 &&
        p.archiveSha256 === archiveSha256 &&
        /^[a-f0-9]{64}$/.test(p.content),
      'RECOVERY_PROVENANCE',
    );
  }

  async function inspect() {
    const data = await snapshot(db, key, 'recovery');
    const catalog = Object.fromEntries(
      domain.map((n) => [n, data.catalog[n].split(':').slice(0, 2).join(':')]),
    );
    requireFact(
      db.databaseName === target.database &&
        data.catalog.psychologists.split(':')[0] === target.profileUuid &&
        domain.map((n) => data.catalog[n].split(':')[0]).join(',') ===
          expectedUuids,
      'RECOVERY_TARGET_CATALOG',
    );
    requireFact(
      domain.every(
        (n) => catalog[n].split(':')[1] === source.catalog[n]?.split(':')[1],
      ),
      'RECOVERY_OPTIONS',
    );
    if (operation.mode !== 'reattest') {
      requireFact(
        domain.every((n) => catalog[n] === source.catalog[n]),
        'TARGET_MISMATCH',
      );
    }
    const result = runtimeInvariants(
      data,
      key,
      source.historical,
      operation.mode === 'rebind-host',
    );
    return {
      catalog,
      result,
      content: portableDigest(data, key),
      identity: JSON.stringify(data.catalog),
    };
  }
  const first = await inspect();
  if (operation.mode === 'reattest') {
    requireFact(
      first.content === operation.proof.content,
      'RECOVERY_CONTENT_MISMATCH',
    );
    requireFact(
      source.target.deployment !== target.deployment ||
        source.target.database !== target.database ||
        domain.some((n) => source.catalog[n] !== first.catalog[n]),
      'RECOVERY_TARGET_UNCHANGED',
    );
  }
  const last = await inspect();
  requireFact(
    first.content === last.content && first.identity === last.identity,
    'RECOVERY_SNAPSHOT_DRIFT',
  );
  // The operator holds the external writer and catalog fence through publication.
  if (operation.mode === 'recovery-proof') {
    const proof: RecoveryProof = {
      kind: 'course-recovery-v1',
      receiptSha256,
      archiveSha256,
      content: last.content,
    };
    publishRecovery(output, proof, key);
  } else if (operation.mode === 'rebind-host') {
    await checkRebindFence(db, target);
    publishRecovery(
      output,
      {
        ...source,
        target: { ...source.target, deployment: target.deployment },
      },
      key,
    );
  } else {
    const next: Receipt = {
      ...source,
      target: { ...source.target, ...target },
      catalog: last.catalog,
    };
    publishRecovery(output, next, key);
  }
  return { mode: operation.mode, ...last.result };
}
