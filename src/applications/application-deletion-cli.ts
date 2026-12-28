import { open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createConnection, mongo } from 'mongoose';
import { mongoRuntimeOptions } from '@/mongo-runtime-options';
import {
  DeletionJournal,
  EncryptedArchive,
  readPinned,
  requireJournal,
  sha,
  sourceIdentity,
} from './application-deletion-journal';
import {
  applyRestore,
  archiveDigest,
  attest,
  checkRestore,
  planDigest,
  RestoreInputs,
  RestorePlan,
  targetIdentity,
  verifyRestore,
} from './application-restore';

// Operator-controlled directory, outside the application, archive and DB.
// Never replace the original approval on a retry.
async function preserve(path: string, data: string) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
  const dir = await open(dirname(path), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
async function approvedPlan(path: string, digest: string) {
  const plan: RestorePlan = JSON.parse(await readFile(path, 'utf8'));
  requireJournal(planDigest(plan) === digest);
  return plan;
}
async function run(db: mongo.Db, command: string, args: string[]) {
  const journal = new DeletionJournal(db);
  const frozen = args.at(-1) === '--confirmed-frozen';
  if (frozen) args.pop();
  const exact = (n: number, write = false) =>
    requireJournal(args.length === n && write === frozen);
  switch (command) {
    case 'identity':
      exact(0);
      return { source: await sourceIdentity(db) };
    case 'initialize':
      exact(1, true);
      await journal.initialize(args[0]);
      break;
    case 'maintain':
      exact(0, true);
      await journal.maintenance();
      break;
    case 'gap-position':
      exact(0);
      return journal.gapPosition();
    case 'start-coverage': {
      exact(4, true);
      const [head, binding, incident, approval] = args;
      requireJournal((await archiveDigest(incident)) === approval);
      await journal.startCoverage(head, binding, approval);
      break;
    }
    case 'cancel-purge': {
      exact(5, true);
      const [head, binding, key, incident, approval] = args;
      requireJournal((await archiveDigest(incident)) === approval);
      await journal.cancelPurge(head, binding, key, approval);
      break;
    }
    case 'recover-journal':
      exact(4, true);
      await journal.recoverCopy(args[0], args[1], args[2], args[3]);
      break;
    case 'target':
      exact(0);
      return { target: await targetIdentity(db) };
    case 'position':
      exact(0);
      break;
    case 'capture': {
      exact(4, true);
      const [archive, start, end, path] = args;
      requireJournal(start.endsWith('Z') && end.endsWith('Z'));
      const proof = await attest(
        db,
        archive,
        Date.parse(start),
        Date.parse(end),
        await journal.checkpoint(),
        await journal.origin(),
      );
      requireJournal((await journal.checkpoint()).head === proof.head);
      const data = JSON.stringify(proof);
      await preserve(path, data);
      return {
        proof: sha(data),
        head: proof.head,
        archive: proof.archiveSha256,
      };
    }
    case 'check':
    case 'apply':
    case 'verify':
    case 'bind': {
      const initial = command === 'check' && args.length === 5;
      exact(initial ? 5 : 6, command === 'apply' || command === 'bind');
      const [archive, path, proofHash, target, head, digest] = args;
      const data = await readFile(path, 'utf8');
      requireJournal(
        sha(data) === proofHash && target === (await targetIdentity(db)),
      );
      const proof: RestoreInputs['proof'] = JSON.parse(data);
      requireJournal(typeof proof.namespace === 'string' && !!proof.namespace);
      const remote = new EncryptedArchive(proof.namespace);
      const x = {
        db,
        proof,
        archive,
        target,
        head,
        readJournal: () => readPinned(remote, head),
      };
      const file = path + '.' + target + '.plan';
      if (initial) {
        const { plan, remaining } = await checkRestore(x);
        return {
          plan: planDigest(plan),
          remaining,
          head,
          target,
          archive: proof.archiveSha256,
        };
      }
      let plan: RestorePlan;
      try {
        plan = await approvedPlan(file, digest);
      } catch (error) {
        if (command !== 'apply' || error?.code !== 'ENOENT') throw error;
        plan = (await checkRestore(x)).plan;
        requireJournal(planDigest(plan) === digest);
        await preserve(file, JSON.stringify(plan));
      }
      if (command === 'check')
        return {
          plan: digest,
          remaining: (await checkRestore(x, plan)).remaining,
        };
      if (command === 'apply')
        return { removed: await applyRestore(x, plan, digest) };
      const verified = await verifyRestore(x, plan, digest);
      if (command === 'verify') return verified;
      await journal.recoverCopy(
        proof.namespace,
        head,
        await sourceIdentity(db),
        proof.source,
      );
      break;
    }
    default:
      throw new Error('COMMAND_REQUIRED');
  }
  const snapshot = await journal.checkpoint();
  return {
    head: snapshot.head,
    source: snapshot.source,
    binding: await sourceIdentity(db),
    namespace: await journal.origin(),
    since: new Date(snapshot.since).toISOString(),
    unfinished: snapshot.unfinished,
  };
}
async function main() {
  const options = mongoRuntimeOptions();
  const uri = process.env.MONGO_URL;
  requireJournal(
    uri &&
      options.dbName &&
      !['admin', 'config', 'local'].includes(options.dbName),
  );
  const connection = createConnection(uri, {
    ...options,
    retryWrites: false,
    autoCreate: false,
    autoIndex: false,
  });
  try {
    await connection.asPromise();
    const result = await run(
      connection.db,
      process.argv[2],
      process.argv.slice(3),
    );
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await connection.close();
  }
}
if (require.main === module)
  void main().catch(() => {
    process.stderr.write('RESTORE_QUARANTINED\n');
    process.exitCode = 1;
  });
