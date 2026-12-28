/* Offline operator tool. No HTTP route, no receipt or business data in output. */
const { hostname } = require('node:os');
const { createHash } = require('node:crypto');
const { MongoClient, ObjectId, BSON } = require('mongodb');

const slots = ['lifecycleOperation', 'writeAttempt', 'deliveryOperation'];
const projection = Object.fromEntries(slots.map((slot) => [slot, 1]));
const blocked = (slot, op) =>
  op?.uncertain === true &&
  (slot === 'lifecycleOperation' ||
    slot === 'deliveryOperation' ||
    (slot === 'writeAttempt' && op.phase === 'reserved' && !!op.owner?.token));

// Delivery lacks a generation and the editor's visibility generation can stay
// unchanged across owners. Bind confirmation to the complete observed snapshot.
const fingerprint = (op) =>
  createHash('sha256')
    .update(BSON.EJSON.stringify(op, { relaxed: false }))
    .digest('hex');

function describe(row) {
  return slots
    .filter((slot) => blocked(slot, row[slot]))
    .map((slot) => {
      const op = row[slot];
      const { key, generation, phase, owner, startedAt } = op;
      return {
        id: String(row._id),
        slot,
        key,
        ...(slot === 'deliveryOperation'
          ? { fingerprint: fingerprint(op), kind: op.kind }
          : slot === 'writeAttempt' && phase === 'reserved'
          ? { fingerprint: fingerprint(op), phase }
          : { generation, phase }),
        startedAt,
        host: owner?.host,
        pid: owner?.pid,
      };
    });
}

function stopped(owner) {
  if (
    owner?.host !== hostname() ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  )
    return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function resume(collection, args) {
  const [id, slot, key, generation, phase, ack] = args;
  const delivery = slot === 'deliveryOperation';
  const editor = slot === 'writeAttempt' && phase === 'reserved';
  if (
    args.length !== 6 ||
    !/^[a-f0-9]{24}$/.test(id) ||
    !slots.includes(slot) ||
    !key ||
    !phase ||
    !(delivery || editor
      ? /^[a-f0-9]{64}$/.test(generation)
      : /^[1-9][0-9]*$/.test(generation) &&
        Number.isSafeInteger(Number(generation))) ||
    ack !== '--confirmed-writers-and-db-drained'
  )
    throw new Error('Invalid resume arguments');
  const filter = {
    _id: new ObjectId(id),
    [slot + '.key']: key,
    ...(delivery
      ? { [slot + '.kind']: phase }
      : {
          ...(!editor ? { [slot + '.generation']: Number(generation) } : {}),
          [slot + '.phase']: phase,
        }),
    [slot + '.uncertain']: true,
  };
  const row = await collection.findOne(filter, { projection });
  const op = row?.[slot];
  if (!blocked(slot, op) || !stopped(op.owner)) return false;
  if ((delivery || editor) && fingerprint(op) !== generation) return false;
  // Compare the entire observed operation to avoid clearing a changed owner,
  // generation or payload. The startup worker will still have to claim it.
  const result = await collection.updateOne(
    { ...filter, [slot]: op },
    { $unset: { [slot + '.uncertain']: '' } },
  );
  return result.modifiedCount === 1;
}

function clientOptions(env = process.env) {
  const username = env.MONGO_INITDB_ROOT_USERNAME;
  const password = env.MONGO_INITDB_ROOT_PASSWORD;
  return {
    ...(username && password
      ? { auth: { username, password }, authSource: 'admin' }
      : {}),
    retryWrites: false,
    readPreference: 'primary',
    serverSelectionTimeoutMS: 5000,
  };
}

async function main([mode, ...args]) {
  const { MONGO_URL, MONGO_DBNAME } = process.env;
  if (!MONGO_URL || !MONGO_DBNAME || !['list', 'resume'].includes(mode))
    throw new Error('Expected MONGO_URL, MONGO_DBNAME and list or resume');
  const client = new MongoClient(MONGO_URL, clientOptions());
  try {
    const collection = client.db(MONGO_DBNAME).collection('applications');
    if (mode === 'list') {
      const filter = {
        $or: slots.map((slot) => ({ [slot + '.uncertain']: true })),
      };
      for await (const row of collection.find(filter, { projection }))
        for (const item of describe(row)) console.log(JSON.stringify(item));
    } else {
      const ok = await resume(collection, args);
      console.log(
        ok ? 'Ready for recovery' : 'Refused: verify fence and owner',
      );
      if (!ok) process.exitCode = 2;
    }
  } finally {
    await client.close();
  }
}
if (require.main === module)
  main(process.argv.slice(2)).catch(() => {
    console.error(
      'Operation not confirmed. Inspect the database before any retry.',
    );
    process.exitCode = 1;
  });
module.exports = { describe, resume, clientOptions };
