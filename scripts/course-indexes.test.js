const { test } = require('node:test');
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const mongoose = require('mongoose');
const {
  psychologistSchema,
} = require('../dist/psychologists/schemas/psychologist.schema');
const {
  schemaTherapyRequest,
} = require('../dist/therapy-requests/schemas/therapy-request.schema');
const { idCollation } = require('../dist/psychologists/course-records');
const {
  verifyCourseIndexes,
} = require('../dist/psychologists/course-index-readiness');

test(
  'packaged course indexes coexist with simple indexes and serve unhinted mixed BSON queries',
  { skip: !process.env.MONGO_TEST_URL },
  async () => {
    const url = new URL(process.env.MONGO_TEST_URL);
    assert.equal(url.protocol, 'mongodb:');
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
    assert.ok(
      !url.username &&
        !url.password &&
        !url.search &&
        /^\/[a-z0-9_]+_test$/.test(url.pathname),
    );
    const id = () => new mongoose.Types.ObjectId();
    url.pathname += '_' + id();
    const conn = await mongoose
      .createConnection(url.href, { autoIndex: false, autoCreate: false })
      .asPromise();
    try {
      const profiles = conn.db.collection('psychologists'),
        requests = conn.db.collection('therapyrequests');
      const E = 'clients.clientEntryId',
        F = 'clients.therapyRequest',
        R = 'clientEntryId';
      for (const [col, path] of [
        [profiles, E],
        [profiles, F],
        [requests, R],
      ])
        await col.createIndex({ [path]: 1 }, { sparse: true });
      const rows = [],
        reqs = [],
        es = [],
        fs = [],
        owners = [];
      const rep = (v, i) =>
        [v, v.toString().toUpperCase(), v.toString()][i % 3];
      for (let i = 0; i < 4096; i++) {
        const e = id(),
          f = id(),
          owner = id();
        es.push(e);
        fs.push(f);
        owners.push(owner);
        rows.push({
          _id: owner,
          clients: [
            { clientEntryId: rep(e, i), therapyRequest: rep(f, i + 1) },
          ],
        });
        reqs.push({ _id: f, clientEntryId: rep(e, i + 2) });
      }
      rows[4095].clients.push({ ...rows[0].clients[0] });
      for (let i = 0; i < 256; i++)
        rows[4095].clients.push({ clientEntryId: id().toString() });
      await profiles.insertMany(rows);
      await requests.insertMany(reqs);
      const refs = (vs) => vs.flatMap((v) => [v, v.toString()]);
      const inRefs = (vs) => ({ $in: refs(vs) });
      const probes = [];
      const entry = (values) => ({ [E]: inRefs(values) }),
        forward = (values) => ({ [F]: inRefs(values) });
      const batch = (n) => ({
        $or: [entry(es.slice(0, n)), forward(fs.slice(0, n))],
      });
      const add = (label, col, filter, names, expected, unwind = false) =>
        probes.push({ label, col, filter, names, expected, unwind });
      for (let i = 0; i < 3; i++) {
        add(
          'entry-' + i,
          profiles,
          entry([es[i]]),
          ['course_entry_ci'],
          i ? 1 : 2,
          true,
        );
        add(
          'forward-' + i,
          profiles,
          forward([fs[i]]),
          ['course_forward_ci'],
          i ? 1 : 2,
          true,
        );
        add(
          'reverse-' + i,
          requests,
          { [R]: inRefs([es[i]]) },
          ['course_reverse_ci'],
          1,
        );
      }
      for (const n of [3, 128]) {
        add(
          'list-' + n,
          profiles,
          batch(n),
          ['course_entry_ci', 'course_forward_ci'],
          n + 1,
          true,
        );
        add(
          'reverse-list-' + n,
          requests,
          { [R]: inRefs(es.slice(0, n)) },
          ['course_reverse_ci'],
          n,
        );
      }
      add('entry-miss', profiles, entry([id()]), ['course_entry_ci'], 0, true);
      add(
        'owner',
        profiles,
        { _id: owners[0], ...entry([es[0]]) },
        ['_id_'],
        1,
      );
      const cursor = (p) =>
        p.unwind
          ? p.col.aggregate(
              [
                { $match: p.filter },
                { $unwind: '$clients' },
                { $match: p.filter },
                { $project: { _id: 1, clients: 1 } },
              ],
              { collation: idCollation },
            )
          : p.col.find(p.filter, {
              projection: { _id: 1 },
              collation: idCollation,
            });
      const results = async (p) =>
        (await cursor(p).toArray())
          .map((v) =>
            mongoose.mongo.BSON.EJSON.stringify(v, { relaxed: false }),
          )
          .sort();
      const previous = await Promise.all(probes.map(results));
      await assert.rejects(
        verifyCourseIndexes(conn.db),
        /COURSE_INDEX_INVALID:course_entry_ci/,
      );
      await conn
        .model('Psychologist', psychologistSchema, 'psychologists')
        .createIndexes();
      await conn
        .model('TherapyRequest', schemaTherapyRequest, 'therapyrequests')
        .createIndexes();
      const catalog = [];
      for (const [col, path, name] of [
        [profiles, E, 'course_entry_ci'],
        [profiles, F, 'course_forward_ci'],
        [requests, R, 'course_reverse_ci'],
      ]) {
        const all = await col.indexes(),
          ix = all.find((i) => i.name === name);
        assert.ok(all.some((i) => i.name === path + '_1' && !i.collation));
        assert.equal(ix.collation.locale, 'en');
        assert.equal(ix.collation.strength, 2);
        assert.equal(ix.sparse, true);
        assert.ok(!ix.unique);
        catalog.push(ix);
      }
      const pendingIndex = (await requests.indexes()).find(
        (i) => i.name === 'acceptance.owner_1_acceptance.userId_1',
      );
      assert.deepEqual(pendingIndex.key, {
        'acceptance.owner': 1,
        'acceptance.userId': 1,
      });
      assert.deepEqual(pendingIndex.partialFilterExpression, {
        acceptancePending: true,
      });
      catalog.push(pendingIndex);
      await verifyCourseIndexes(conn.db);
      const metrics = [];
      for (const [i, p] of probes.entries()) {
        const result = await results(p);
        assert.deepEqual(result, previous[i]);
        assert.equal(result.length, p.expected);
        const explain = await cursor(p).explain('executionStats'),
          cur = explain.stages?.find((s) => s.$cursor)?.$cursor ?? explain;
        const plan = JSON.stringify(cur.queryPlanner.winningPlan);
        for (const name of p.names)
          assert.ok(
            plan.includes('"indexName":"' + name + '"'),
            p.label + ' ' + plan,
          );
        const { totalDocsExamined, totalKeysExamined } = cur.executionStats;
        assert.ok(totalDocsExamined < 4096);
        metrics.push({
          probe: p.label,
          nReturned: result.length,
          totalKeysExamined,
          totalDocsExamined,
          winning: cur.queryPlanner.winningPlan,
          rejected: cur.queryPlanner.rejectedPlans,
          aggregation: explain.stages?.filter((s) => !s.$cursor),
        });
      }
      if (process.env.COURSE_EXPLAIN_OUTPUT)
        writeFileSync(
          process.env.COURSE_EXPLAIN_OUTPUT,
          JSON.stringify(
            {
              profiles: rows.length,
              requests: reqs.length,
              largestRoster: rows[4095].clients.length,
              catalog,
              metrics,
            },
            null,
            2,
          ) + '\n',
        );
      await requests.dropIndex(pendingIndex.name);
      await requests.createIndex(pendingIndex.key, {
        name: pendingIndex.name,
        partialFilterExpression: { acceptancePending: false },
      });
      await assert.rejects(
        verifyCourseIndexes(conn.db),
        /COURSE_INDEX_INVALID:acceptance.owner_1_acceptance.userId_1/,
      );
    } finally {
      await conn.dropDatabase();
      await conn.close();
    }
  },
);
