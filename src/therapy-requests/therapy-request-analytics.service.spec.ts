import {
  TherapyRequestAnalyticsService,
  buildEligibleCommissionExpression,
  buildFiniteSessionDateExpression,
  buildSessionCountPipeline,
  buildSessionDatePipeline,
  deriveExactMedianFromHistogram,
} from './therapy-request-analytics.service';
import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import ExcelJS from 'exceljs';
import mongoose from 'mongoose';

function chain(result: unknown) {
  return {
    populate: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    maxTimeMS: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(result),
  };
}

function aggregateChain(result: unknown) {
  return {
    exec: jest.fn().mockResolvedValue(result),
  };
}

function countChain(result: number) {
  return {
    maxTimeMS: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(result),
  };
}

const id = (value: string) => ({
  toString: () => value,
});

describe('TherapyRequestAnalyticsService', () => {
  const mongoBackedIt =
    process.env.MONGO_URL && process.env.MONGO_DBNAME ? it : it.skip;

  it('builds finite-date session aggregation expressions that reject NaN', () => {
    expect(buildFiniteSessionDateExpression()).toEqual({
      $and: [
        {
          $in: [{ $type: '$dateTime' }, ['int', 'long', 'double', 'decimal']],
        },
        { $gt: ['$dateTime', -Infinity] },
        { $lt: ['$dateTime', Infinity] },
      ],
    });
    expect(JSON.stringify(buildFiniteSessionDateExpression())).not.toContain(
      '$eq',
    );

    const countPipeline = buildSessionCountPipeline(['request-1']);
    const datePipeline = buildSessionDatePipeline(['request-1']);
    expect(countPipeline).toContainEqual({
      $group: expect.objectContaining({
        invalidSessionDateCount: {
          $sum: {
            $cond: [buildFiniteSessionDateExpression(), 0, 1],
          },
        },
      }),
    });
    expect(datePipeline).toContainEqual({
      $sort: { therapyRequest: 1, dateTime: 1, _id: 1 },
    });
    expect(datePipeline).toContainEqual({
      $match: { $expr: buildFiniteSessionDateExpression() },
    });
  });

  mongoBackedIt(
    'preserves first-session money through real Mongo selection, lifecycle pagination and Excel',
    async () => {
      const connection = await mongoose
        .createConnection(process.env.MONGO_URL as string, {
          dbName: process.env.MONGO_DBNAME,
          user: process.env.MONGO_INITDB_ROOT_USERNAME,
          pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
        })
        .asPromise();
      const collection = connection.db.collection(
        `therapy_session_audit_money_${Date.now()}`,
      );
      const dateTime = Date.parse('2026-12-02T12:00:00Z');
      const money = (value: number, currency = 'gel') => ({ value, currency });
      const cases: Array<{
        name: string;
        price?: unknown;
        commission?: unknown;
        expected: [number | null, string | null, number | null, string | null];
        dateTime?: number;
        noSessions?: boolean;
      }> = [
        { name: 'tie', price: money(120), expected: [120, 'gel', null, null] },
        {
          name: 'zero-date',
          dateTime: 0,
          price: money(100),
          commission: money(50),
          expected: [null, null, null, null],
        },
        {
          name: 'invalid-date',
          dateTime: NaN,
          price: money(999),
          commission: money(999),
          expected: [150, 'gel', 75, 'gel'],
        },
        {
          name: 'no-sessions',
          noSessions: true,
          expected: [null, null, null, null],
        },
        {
          name: 'rounded-price',
          price: money(119.99),
          commission: money(59),
          expected: [119.99, 'gel', 59, 'gel'],
        },
        {
          name: 'partial',
          price: money(100),
          commission: money(25),
          expected: [100, 'gel', 25, 'gel'],
        },
        {
          name: 'zero',
          price: money(0),
          commission: money(0),
          expected: [0, 'gel', 0, 'gel'],
        },
        {
          name: 'different',
          price: money(120),
          commission: money(0, 'usd'),
          expected: [120, 'gel', 0, 'usd'],
        },
        {
          name: 'eur-rub',
          price: money(100, 'eur'),
          commission: money(25, 'rub'),
          expected: [100, 'eur', 25, 'rub'],
        },
        { name: 'no-money', expected: [null, null, null, null] },
        {
          name: 'zero-without-currency',
          price: { value: 0 },
          commission: { value: 0 },
          expected: [0, 'gel', 0, 'gel'],
        },
      ];
      for (const currency of [undefined, null, '', '  ']) {
        cases.push(
          {
            name: `price-currency-${String(currency)}`,
            price: { value: 0, currency },
            commission: money(25, 'usd'),
            expected: [0, 'gel', 25, 'usd'],
          },
          {
            name: `commission-currency-${String(currency)}`,
            price: money(100, 'usd'),
            commission: { value: 25, currency },
            expected: [100, 'usd', 25, 'gel'],
          },
        );
      }
      for (const invalid of [
        undefined,
        null,
        { currency: 'usd' },
        { value: null },
        { value: '12' },
        money(NaN),
        money(Infinity),
        money(-Infinity),
        money(10, 'gbp'),
      ]) {
        cases.push(
          {
            name: `invalid-price-${cases.length}`,
            price: invalid,
            commission: money(60),
            expected: [null, null, 60, 'gel'],
          },
          {
            name: `invalid-commission-${cases.length}`,
            price: money(150),
            commission: invalid,
            expected: [150, 'gel', null, null],
          },
        );
      }
      // Keep the shared precision fixture beyond the default first page.
      cases.push({
        name: 'precision',
        price: money(40.799),
        commission: money(20.3995),
        expected: [40.799, 'gel', 20.3995, 'gel'],
      });
      const requests = cases.map((entry) => ({
        _id: new mongoose.Types.ObjectId(),
        name: entry.name,
        createdAt: new Date('2026-12-01T12:00:00Z'),
        accepted: true,
        psychologist: { _id: id('psychologist-1'), user: { name: 'Dr One' } },
      }));
      const find = jest.fn().mockReturnValue(chain(requests));
      const service = new TherapyRequestAnalyticsService(
        { find, countDocuments: () => countChain(requests.length) } as any,
        {
          aggregate: (pipeline: unknown[]) => ({
            exec: () => collection.aggregate(pipeline as any[]).toArray(),
          }),
          countDocuments: () => countChain(0),
        } as any,
        {} as any,
      );
      try {
        const sessions = cases.flatMap((entry, index) => {
          if (entry.noSessions) return [];
          const firstId = new mongoose.Types.ObjectId();
          const secondId = new mongoose.Types.ObjectId();
          const therapyRequest = requests[index]._id;
          // Reverse insertion, equal timestamps: _id must break the tie.
          return [
            {
              _id: secondId,
              therapyRequest,
              dateTime,
              price: money(150),
              commission: money(75),
            },
            {
              _id: firstId,
              therapyRequest,
              dateTime: entry.dateTime ?? dateTime,
              price: entry.price,
              commission: entry.commission,
            },
          ];
        });
        sessions.push({
          _id: new mongoose.Types.ObjectId(),
          therapyRequest: new mongoose.Types.ObjectId(),
          dateTime: dateTime - 1,
          price: money(999),
          commission: money(999),
        });
        await collection.insertMany(sessions, { ignoreUndefined: true });
        const before = await collection.find().sort({ _id: 1 }).toArray();
        const all = await service.getLifecycle({ limit: '1000' });
        expect(all.requestRowsTotal).toBe(cases.length);
        expect(all.noSessionRequestCount).toBe(1);
        const rows = new Map(
          all.requestRows.map((row) => [row.requestId, row]),
        );
        for (const [index, entry] of cases.entries()) {
          const row = rows.get(requests[index]._id.toString());
          expect(row).toBeDefined();
          const [price, priceCurrency, commission, commissionCurrency] =
            entry.expected;
          expect(row.firstSessionPrice).toEqual(
            price === null ? null : { value: price, currency: priceCurrency },
          );
          expect(row.firstSessionCommission).toEqual(
            commission === null
              ? null
              : { value: commission, currency: commissionCurrency },
          );
          expect(row.firstSessionAt).toEqual(
            entry.noSessions || entry.dateTime === 0
              ? undefined
              : new Date(dateTime),
          );
          expect(row.warnings).toEqual(
            Number.isNaN(entry.dateTime)
              ? ['invalid_session_date_ignored']
              : [],
          );
        }
        const firstPage = await service.getLifecycle({});
        const secondPage = await service.getLifecycle({ offset: '20' });
        expect(firstPage.requestRows).toHaveLength(20);
        expect(secondPage.requestRows.map((row) => row.requestId)).toContain(
          requests.at(-1)._id.toString(),
        );
        expect(secondPage.allPsychologists).toEqual(all.allPsychologists);
        expect(find).toHaveBeenCalledWith({ accepted: true });

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(
          await service.exportXlsx({ limit: '1', offset: '20' }),
        );
        const sheet = workbook.getWorksheet('KPI request audit');
        const columns = new Map<string, number>();
        sheet
          .getRow(1)
          .eachCell((cell, index) => columns.set(String(cell.value), index));
        const headers = [
          'First Session Price',
          'Price Currency',
          'First Session Commission',
          'Commission Currency',
        ];
        headers.forEach((header) => expect(columns.has(header)).toBe(true));
        const exported = new Map<string, ExcelJS.Row>();
        sheet.eachRow((row, number) => {
          if (number > 1)
            exported.set(
              String(row.getCell(columns.get('Request ID')).value),
              row,
            );
        });
        expect(exported.size).toBe(cases.length);
        cases.forEach((entry, index) => {
          const row = exported.get(requests[index]._id.toString());
          expect(
            headers.map((header) => row.getCell(columns.get(header)).value),
          ).toEqual(entry.expected);
          for (const column of [0, 2]) {
            if (entry.expected[column] !== null) {
              expect(row.getCell(columns.get(headers[column])).type).toBe(
                ExcelJS.ValueType.Number,
              );
            }
          }
        });
        expect(await collection.find().sort({ _id: 1 }).toArray()).toEqual(
          before,
        );
      } finally {
        await collection.drop().catch(() => undefined);
        await connection.close();
      }
    },
  );

  it.each([undefined, NaN, Infinity, 0, 8.64e15 + 1])(
    'suppresses both amounts when the computed first date is unusable (%s)',
    async (firstSessionAt) => {
      const service = new TherapyRequestAnalyticsService(
        {
          find: () =>
            chain([
              {
                _id: id('request-1'),
                createdAt: new Date('2026-01-01'),
                name: 'Client',
              },
            ]),
        } as any,
        {
          aggregate: jest
            .fn()
            .mockReturnValueOnce(
              aggregateChain([{ _id: id('request-1'), linkedSessionCount: 1 }]),
            )
            .mockReturnValueOnce(
              aggregateChain([
                {
                  _id: id('request-1'),
                  firstSessionAt,
                  firstSessionPrice: { value: 120, currency: 'gel' },
                  firstSessionCommission: { value: 60, currency: 'gel' },
                },
              ]),
            ),
          countDocuments: () => countChain(0),
        } as any,
        {} as any,
      );
      const result = await service.getLifecycle({});
      expect(result.requestRows[0]).toMatchObject({
        firstSessionPrice: null,
        firstSessionCommission: null,
      });
    },
  );

  it('derives an exact median from the bounded 1..10 histogram', () => {
    expect(deriveExactMedianFromHistogram([0, 2, 0, 1])).toEqual({
      median: 2,
      sampleSize: 3,
    });
    expect(deriveExactMedianFromHistogram([1, 0, 0, 1])).toEqual({
      median: 2.5,
      sampleSize: 2,
    });
    expect(
      deriveExactMedianFromHistogram([0, 0, 0, 0, 0, 0, 0, 0, 0, 4]),
    ).toEqual({ median: 10, sampleSize: 4 });
    expect(deriveExactMedianFromHistogram([])).toEqual({
      median: null,
      sampleSize: 0,
    });
  });

  it('uses finite non-negative persisted commission for analytics eligibility while keeping zero valid', () => {
    expect(buildEligibleCommissionExpression()).toEqual({
      $and: [
        buildFiniteSessionDateExpression('$dateTime'),
        { $in: ['$commission.currency', ['gel', 'usd', 'eur', 'rub']] },
        {
          $in: [
            { $type: '$commission.value' },
            ['int', 'long', 'double', 'decimal'],
          ],
        },
        { $gte: ['$commission.value', 0] },
        { $lt: ['$commission.value', Infinity] },
      ],
    });
  });

  mongoBackedIt(
    'rejects NaN session dates in a live Mongo aggregation',
    async () => {
      const connection = await mongoose
        .createConnection(process.env.MONGO_URL as string, {
          dbName: process.env.MONGO_DBNAME,
          user: process.env.MONGO_INITDB_ROOT_USERNAME,
          pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
        })
        .asPromise();
      const collection = connection.db.collection(
        `therapy_session_nan_test_${Date.now()}`,
      );
      const therapyRequest = new mongoose.Types.ObjectId();

      try {
        await collection.insertMany([
          { therapyRequest, dateTime: 100 },
          { therapyRequest, dateTime: Number.NaN },
          { therapyRequest, dateTime: 200 },
        ]);

        const countRows = await collection
          .aggregate(buildSessionCountPipeline([therapyRequest]) as any[])
          .toArray();
        const dateRows = await collection
          .aggregate(buildSessionDatePipeline([therapyRequest]) as any[])
          .toArray();

        expect(countRows).toEqual([
          expect.objectContaining({
            _id: therapyRequest,
            linkedSessionCount: 3,
            invalidSessionDateCount: 1,
          }),
        ]);
        expect(dateRows).toEqual([
          expect.objectContaining({
            _id: therapyRequest,
            firstSessionAt: 100,
            latestSessionAt: 200,
            firstTenSessionDates: [100, 200],
          }),
        ]);
      } finally {
        await collection.drop().catch(() => undefined);
        await connection.close();
      }
    },
  );

  mongoBackedIt(
    'runs the cohort commission pipeline with deterministic first-ten eligibility',
    async () => {
      const connection = await mongoose
        .createConnection(process.env.MONGO_URL as string, {
          dbName: process.env.MONGO_DBNAME,
          user: process.env.MONGO_INITDB_ROOT_USERNAME,
          pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
        })
        .asPromise();
      const requestName = `therapy_request_cohort_test_${Date.now()}`;
      const sessionName = `therapy_session_cohort_test_${Date.now()}`;
      const requestCollection = connection.db.collection(requestName);
      const sessionCollection = connection.db.collection(sessionName);
      const requestId = new mongoose.Types.ObjectId();

      try {
        await requestCollection.insertOne({
          _id: requestId,
          createdAt: new Date('2026-01-05T12:00:00Z'),
          clientGender: 'female',
        });
        await sessionCollection.insertMany(
          Array.from({ length: 11 }, (_, index) => ({
            _id: new mongoose.Types.ObjectId(
              `0000000000000000000000${String(index + 1).padStart(2, '0')}`,
            ),
            therapyRequest: requestId,
            dateTime: Date.parse('2026-01-06T12:00:00Z'),
            commission: {
              currency: ['gel', 'usd', 'eur', 'rub'][index] || 'gel',
              value: index + 1,
            },
          })),
        );

        const service = new TherapyRequestAnalyticsService(
          {
            aggregate: (pipeline: unknown[]) => ({
              exec: () =>
                requestCollection.aggregate(pipeline as any[]).toArray(),
            }),
            collection: { name: requestName },
          } as any,
          { collection: { name: sessionName } } as any,
          {} as any,
        );

        const rows = await (service as any).aggregateTimeSeriesApplications(
          {},
          {
            start: new Date('2026-01-05T00:00:00Z'),
            endExclusive: new Date('2026-01-06T00:00:00Z'),
          },
          'week',
        );

        expect(rows).toEqual([
          expect.objectContaining({
            _id: '2026-01-05',
            total: 1,
            withSessions: 1,
            sessionCount10: 1,
            eligibleRevenue: 60.44,
            eligibleApplicationCount: 1,
          }),
        ]);
      } finally {
        await requestCollection.drop().catch(() => undefined);
        await sessionCollection.drop().catch(() => undefined);
        await connection.close();
      }
    },
  );

  mongoBackedIt(
    'aggregates cohort samples, excludes negative/invalid commissions, keeps zero valid, and shares LTV denominators',
    async () => {
      const connection = await mongoose
        .createConnection(process.env.MONGO_URL as string, {
          dbName: process.env.MONGO_DBNAME,
          user: process.env.MONGO_INITDB_ROOT_USERNAME,
          pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
        })
        .asPromise();
      const requestName = `therapy_request_cohort_edge_test_${Date.now()}`;
      const sessionName = `therapy_session_cohort_edge_test_${Date.now()}`;
      const requestCollection = connection.db.collection(requestName);
      const sessionCollection = connection.db.collection(sessionName);
      const requestIds = [
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
      ];
      const sessionDate = Date.parse('2026-03-01T12:00:00Z');

      try {
        await requestCollection.insertMany(
          requestIds.map((_id, index) => ({
            _id,
            createdAt: new Date(`2026-01-0${5 + index}T12:00:00Z`),
          })),
        );
        await sessionCollection.insertMany([
          {
            _id: new mongoose.Types.ObjectId('000000000000000000000001'),
            therapyRequest: requestIds[0],
            dateTime: sessionDate,
            commission: { currency: 'rub', value: 15 },
          },
          {
            _id: new mongoose.Types.ObjectId('000000000000000000000002'),
            therapyRequest: requestIds[0],
            dateTime: sessionDate,
            commission: { currency: 'gel', value: 0 },
          },
          ...[1, 2, 3, 4].map((value) => ({
            _id: new mongoose.Types.ObjectId(
              `00000000000000000000000${value + 2}`,
            ),
            therapyRequest: requestIds[1],
            dateTime: sessionDate,
            commission: { currency: 'gel', value },
          })),
          {
            _id: new mongoose.Types.ObjectId('000000000000000000000007'),
            therapyRequest: requestIds[2],
            dateTime: sessionDate,
            commission: { currency: 'gel', value: -10 },
          },
          {
            _id: new mongoose.Types.ObjectId('000000000000000000000008'),
            therapyRequest: requestIds[2],
            dateTime: Number.NaN,
            commission: { currency: 'gel', value: 10 },
          },
          {
            _id: new mongoose.Types.ObjectId('000000000000000000000009'),
            therapyRequest: requestIds[2],
            dateTime: sessionDate,
          },
        ]);

        const service = new TherapyRequestAnalyticsService(
          {
            aggregate: (pipeline: unknown[]) => ({
              exec: () =>
                requestCollection.aggregate(pipeline as any[]).toArray(),
            }),
            collection: { name: requestName },
          } as any,
          { collection: { name: sessionName } } as any,
          {} as any,
        );
        const rows = await (service as any).aggregateTimeSeriesApplications(
          {},
          {
            start: new Date('2026-01-05T00:00:00Z'),
            endExclusive: new Date('2026-01-12T00:00:00Z'),
          },
          'week',
        );

        expect(rows).toEqual([
          expect.objectContaining({
            _id: '2026-01-05',
            total: 3,
            eligibleRevenue: 10.45,
            eligibleApplicationCount: 2,
            sessionCount2: 1,
            sessionCount4: 1,
          }),
        ]);
        const ltv = (service as any).mergeLtv(['2026-01-05'], rows);
        expect(ltv.points[0]).toEqual({
          bucketStart: '2026-01-05',
          acquired: {
            mean: 3.48,
            total: 10.45,
            applicationsIncluded: 3,
            applicationsWithEligibleSessions: 2,
          },
          activated: {
            mean: 5.23,
            total: 10.45,
            applicationsIncluded: 2,
            applicationsWithEligibleSessions: 2,
          },
        });
        expect(
          (service as any).mergeSessionsPerApplication(['2026-01-05'], rows),
        ).toEqual([{ bucketStart: '2026-01-05', median: 3, sampleSize: 2 }]);
      } finally {
        await requestCollection.drop().catch(() => undefined);
        await sessionCollection.drop().catch(() => undefined);
        await connection.close();
      }
    },
  );

  mongoBackedIt(
    'includes all historical psychologist requests in bucket-aware unbounded cohorts',
    async () => {
      const connection = await mongoose
        .createConnection(process.env.MONGO_URL as string, {
          dbName: process.env.MONGO_DBNAME,
          user: process.env.MONGO_INITDB_ROOT_USERNAME,
          pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
        })
        .asPromise();
      const requestName = `therapy_request_unbounded_cohort_test_${Date.now()}`;
      const sessionName = `therapy_session_unbounded_cohort_test_${Date.now()}`;
      const requestCollection = connection.db.collection(requestName);
      const sessionCollection = connection.db.collection(sessionName);
      const psychologistId = new mongoose.Types.ObjectId();
      const requests = [
        {
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date('2024-12-15T12:00:00Z'),
          sessionCount: 6,
          sessionDate: new Date('2024-12-16T12:00:00Z'),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date('2025-06-15T12:00:00Z'),
          sessionCount: 10,
          sessionDate: new Date('2025-06-16T12:00:00Z'),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          createdAt: new Date('2025-09-15T12:00:00Z'),
          sessionCount: 10,
          sessionDate: new Date('2025-09-16T12:00:00Z'),
        },
      ];

      try {
        await requestCollection.insertMany(
          requests.map(({ _id, createdAt }) => ({
            _id,
            createdAt,
            psychologist: psychologistId,
          })),
        );
        await sessionCollection.insertMany(
          requests.flatMap(({ _id, sessionCount, sessionDate }) =>
            Array.from({ length: sessionCount }, () => ({
              _id: new mongoose.Types.ObjectId(),
              therapyRequest: _id,
              dateTime: sessionDate.getTime(),
              commission: { currency: 'gel', value: 1 },
            })),
          ),
        );

        const service = new TherapyRequestAnalyticsService(
          {
            aggregate: (pipeline: unknown[]) => ({
              exec: () =>
                requestCollection.aggregate(pipeline as any[]).toArray(),
            }),
            collection: { name: requestName },
          } as any,
          {
            aggregate: (pipeline: unknown[]) => ({
              exec: () =>
                sessionCollection.aggregate(pipeline as any[]).toArray(),
            }),
            collection: { name: sessionName },
          } as any,
          {} as any,
        );

        const expectations = [
          {
            granularity: 'day' as const,
            applicationBuckets: [
              { bucketStart: '2024-12-15', total: 1 },
              { bucketStart: '2025-06-15', total: 1 },
              { bucketStart: '2025-09-15', total: 1 },
            ],
            sessionBuckets: [
              { bucketStart: '2024-12-16', total: 6 },
              { bucketStart: '2025-06-16', total: 10 },
              { bucketStart: '2025-09-16', total: 10 },
            ],
            sessionsPerApplication: [
              { bucketStart: '2024-12-15', median: 6, sampleSize: 1 },
              { bucketStart: '2025-06-15', median: 10, sampleSize: 1 },
              { bucketStart: '2025-09-15', median: 10, sampleSize: 1 },
            ],
            period: ['2024-12-15', '2025-09-16'],
          },
          {
            granularity: 'week' as const,
            applicationBuckets: [
              { bucketStart: '2024-12-09', total: 1 },
              { bucketStart: '2025-06-09', total: 1 },
              { bucketStart: '2025-09-15', total: 1 },
            ],
            sessionBuckets: [
              { bucketStart: '2024-12-16', total: 6 },
              { bucketStart: '2025-06-16', total: 10 },
              { bucketStart: '2025-09-15', total: 10 },
            ],
            sessionsPerApplication: [
              { bucketStart: '2024-12-09', median: 6, sampleSize: 1 },
              { bucketStart: '2025-06-09', median: 10, sampleSize: 1 },
              { bucketStart: '2025-09-15', median: 10, sampleSize: 1 },
            ],
            period: ['2024-12-09', '2025-09-21'],
          },
          {
            granularity: 'month' as const,
            applicationBuckets: [
              { bucketStart: '2024-12-01', total: 1 },
              { bucketStart: '2025-06-01', total: 1 },
              { bucketStart: '2025-09-01', total: 1 },
            ],
            sessionBuckets: [
              { bucketStart: '2024-12-01', total: 6 },
              { bucketStart: '2025-06-01', total: 10 },
              { bucketStart: '2025-09-01', total: 10 },
            ],
            sessionsPerApplication: [
              { bucketStart: '2024-12-01', median: 6, sampleSize: 1 },
              { bucketStart: '2025-06-01', median: 10, sampleSize: 1 },
              { bucketStart: '2025-09-01', median: 10, sampleSize: 1 },
            ],
            period: ['2024-12-01', '2025-09-30'],
          },
          {
            granularity: 'year' as const,
            applicationBuckets: [
              { bucketStart: '2024-01-01', total: 1 },
              { bucketStart: '2025-01-01', total: 2 },
            ],
            sessionBuckets: [
              { bucketStart: '2024-01-01', total: 6 },
              { bucketStart: '2025-01-01', total: 20 },
            ],
            sessionsPerApplication: [
              { bucketStart: '2024-01-01', median: 6, sampleSize: 1 },
              { bucketStart: '2025-01-01', median: 10, sampleSize: 2 },
            ],
            period: ['2024-01-01', '2025-12-31'],
          },
        ];

        for (const expectation of expectations) {
          const result = await service.getSummary({
            psychologist: psychologistId.toHexString(),
            granularity: expectation.granularity,
          });

          expect(result.totalRequests).toBe(3);
          expect(
            result.timeSeries.applications
              .filter((point) => point.total > 0)
              .map(({ bucketStart, total }) => ({ bucketStart, total })),
          ).toEqual(expectation.applicationBuckets);
          expect(
            result.timeSeries.sessions
              .filter((point) => point.total > 0)
              .map(({ bucketStart, total }) => ({ bucketStart, total })),
          ).toEqual(expectation.sessionBuckets);
          expect(
            result.timeSeries.sessionsPerApplication
              .filter((point) => point.sampleSize > 0)
              .map(({ bucketStart, median, sampleSize }) => ({
                bucketStart,
                median,
                sampleSize,
              })),
          ).toEqual(expectation.sessionsPerApplication);
          const timeSeriesKeys = [
            result.timeSeries.applications.map((point) => point.bucketStart),
            result.timeSeries.sessions.map((point) => point.bucketStart),
            result.timeSeries.sessionsPerApplication.map(
              (point) => point.bucketStart,
            ),
            result.timeSeries.ltv.points.map((point) => point.bucketStart),
          ];
          timeSeriesKeys.slice(1).forEach((keys) => {
            expect(keys).toEqual(timeSeriesKeys[0]);
          });
          expect(result.timeSeries.period).toEqual({
            groupingTimezone: 'UTC',
            effectiveStartDate: expectation.period[0],
            effectiveEndDate: expectation.period[1],
            source: 'default',
          });
        }
      } finally {
        await requestCollection.drop().catch(() => undefined);
        await sessionCollection.drop().catch(() => undefined);
        await connection.close();
      }
    },
  );

  it('returns summary from aggregation with legacy-safe review defaults', async () => {
    const aggregate = jest.fn().mockReturnValue(
      aggregateChain([
        {
          total: [{ total: 2 }],
          reviewRequired: [{ total: 1 }],
          monthlyTotals: [{ _id: '2026-01', total: 2 }],
          monthlyCategories: [
            {
              _id: { month: '2026-01', category: 'individual' },
              total: 1,
            },
            { _id: { month: '2026-01', category: 'unknown' }, total: 1 },
          ],
          monthlyGenders: [
            { _id: { month: '2026-01', gender: 'female' }, total: 1 },
            { _id: { month: '2026-01', gender: 'unknown' }, total: 1 },
          ],
          categoryBreakdown: [
            { _id: 'individual', total: 1 },
            { _id: 'unknown', total: 1 },
          ],
          genderBreakdown: [
            { _id: 'female', total: 1 },
            { _id: 'unknown', total: 1 },
          ],
        },
      ]),
    );
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate,
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({
      analyticsReviewRequired: 'true',
    });

    expect(aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          $match: {
            analyticsReviewRequired: { $ne: false },
          },
        },
      ]),
    );
    expect(result).toMatchObject({
      totalRequests: 2,
      reviewRequiredCount: 1,
      monthly: [
        {
          month: '2026-01',
          total: 2,
          byCategory: { individual: 1, unknown: 1 },
          byGender: { female: 1, unknown: 1 },
        },
      ],
    });
    expect(result.weekly.period.groupingTimezone).toBe('UTC');
    expect(result.weekly.applications).toHaveLength(0);
    expect(result.weekly.applications).toHaveLength(
      result.weekly.sessions.length,
    );
    expect(result.timeSeries.granularity).toBe('week');
    expect(
      result.timeSeries.applications.map((row) => row.bucketStart),
    ).toEqual(result.weekly.applications.map((row) => row.weekStart));
  });

  it('rejects unsupported summary granularities', async () => {
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([{}])),
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    await expect(
      service.getSummary({ granularity: 'quarter' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns ordered zero-filled weekly applications and sessions for a selected month', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(
        aggregateChain([
          {
            total: [{ total: 3 }],
            reviewRequired: [],
            monthlyTotals: [],
            monthlyCategories: [],
            monthlyGenders: [],
            categoryBreakdown: [],
            genderBreakdown: [],
          },
        ]),
      )
      .mockReturnValueOnce(
        aggregateChain([
          {
            _id: '2025-12-29',
            total: 2,
            withSessions: 1,
            withoutSessions: 1,
          },
          {
            _id: '2026-01-05',
            total: 1,
            withSessions: 1,
            withoutSessions: 0,
          },
        ]),
      );
    const sessionAggregate = jest.fn().mockReturnValue(
      aggregateChain([
        { _id: '2025-12-29', total: 1 },
        { _id: '2026-01-05', total: 2 },
      ]),
    );
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: sessionAggregate,
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({ month: '2026-01' });

    expect(result.weekly.period).toEqual({
      groupingTimezone: 'UTC',
      weekStartsOn: 'monday',
      effectiveStartDate: '2026-01-01',
      effectiveEndDate: '2026-01-31',
      source: 'month',
    });
    expect(result.timeSeries).toMatchObject({
      granularity: 'week',
      period: {
        groupingTimezone: 'UTC',
        effectiveStartDate: '2026-01-01',
        effectiveEndDate: '2026-01-31',
        source: 'month',
      },
    });
    expect(result.weekly.applications.map((row) => row.weekStart)).toEqual([
      '2025-12-29',
      '2026-01-05',
      '2026-01-12',
      '2026-01-19',
      '2026-01-26',
    ]);
    expect(result.weekly.sessions.map((row) => row.weekStart)).toEqual(
      result.weekly.applications.map((row) => row.weekStart),
    );
    expect(
      result.timeSeries.applications.map((row) => row.bucketStart),
    ).toEqual(result.weekly.applications.map((row) => row.weekStart));
    expect(result.timeSeries.sessions.map((row) => row.bucketStart)).toEqual(
      result.weekly.sessions.map((row) => row.weekStart),
    );
    expect(result.weekly.applications[0]).toEqual({
      weekStart: '2025-12-29',
      total: 2,
      withSessions: 1,
      withoutSessions: 1,
    });
    expect(result.weekly.applications[1]).toEqual({
      weekStart: '2026-01-05',
      total: 1,
      withSessions: 1,
      withoutSessions: 0,
    });
    expect(
      result.weekly.applications.every(
        (row) => row.total === row.withSessions + row.withoutSessions,
      ),
    ).toBe(true);
    expect(result.weekly.sessions[1]).toEqual({
      weekStart: '2026-01-05',
      total: 2,
    });
    expect(result.weekly.sessions[2]).toEqual({
      weekStart: '2026-01-12',
      total: 0,
    });
  });

  it('merges cohort histogram and both LTV denominators without changing old series', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(aggregateChain([{}]))
      .mockReturnValueOnce(
        aggregateChain([
          {
            _id: '2026-01-05',
            total: 4,
            withSessions: 3,
            withoutSessions: 1,
            sessionCount1: 1,
            sessionCount2: 2,
            sessionCount4: 1,
            eligibleRevenue: 100,
            eligibleApplicationCount: 3,
          },
        ]),
      );
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({
      startDate: '2026-01-05',
      endDate: '2026-01-05',
      granularity: 'week',
    });

    expect(result.timeSeries.applications[0]).toEqual({
      bucketStart: '2026-01-05',
      total: 4,
      withSessions: 3,
      withoutSessions: 1,
    });
    expect(result.timeSeries.sessionsPerApplication[0]).toEqual({
      bucketStart: '2026-01-05',
      median: 2,
      sampleSize: 4,
    });
    expect(result.timeSeries.ltv.points[0]).toEqual({
      bucketStart: '2026-01-05',
      acquired: {
        mean: 25,
        total: 100,
        applicationsIncluded: 4,
        applicationsWithEligibleSessions: 3,
      },
      activated: {
        mean: 33.33,
        total: 100,
        applicationsIncluded: 3,
        applicationsWithEligibleSessions: 3,
      },
    });
    expect(result.timeSeries.ltv.conversion).toEqual({
      method: 'fixed_approximate',
      ratesToGel: { gel: 1, usd: 2.6, eur: 3.04, rub: 0.03 },
    });

    const pipeline = requestAggregate.mock.calls[1][0];
    expect(pipeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          $lookup: expect.objectContaining({
            as: '_eligibleSessions',
            pipeline: expect.arrayContaining([
              { $sort: { dateTime: 1, _id: 1 } },
              { $limit: 10 },
            ]),
          }),
        }),
      ]),
    );
  });

  it('derives one continuous shared domain from unbounded request and session buckets', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(
        aggregateChain([
          {
            total: [{ total: 2 }],
            reviewRequired: [],
            monthlyTotals: [],
            monthlyCategories: [],
            monthlyGenders: [],
            categoryBreakdown: [],
            genderBreakdown: [],
          },
        ]),
      )
      .mockReturnValueOnce(
        aggregateChain([
          { _id: '2024-12-01', total: 1, withSessions: 1 },
          { _id: '2025-03-01', total: 1, withSessions: 1 },
        ]),
      );
    const sessionAggregate = jest
      .fn()
      .mockReturnValue(aggregateChain([{ _id: '2025-01-01', total: 2 }]));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: sessionAggregate,
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({ granularity: 'month' });
    const expectedKeys = [
      '2024-12-01',
      '2025-01-01',
      '2025-02-01',
      '2025-03-01',
    ];

    expect(
      result.timeSeries.applications.map((row) => row.bucketStart),
    ).toEqual(expectedKeys);
    expect(result.timeSeries.sessions.map((row) => row.bucketStart)).toEqual(
      expectedKeys,
    );
    expect(
      result.timeSeries.sessionsPerApplication.map((row) => row.bucketStart),
    ).toEqual(expectedKeys);
    expect(result.timeSeries.ltv.points.map((row) => row.bucketStart)).toEqual(
      expectedKeys,
    );
    expect(result.timeSeries.applications[1]).toEqual({
      bucketStart: '2025-01-01',
      total: 0,
      withSessions: 0,
      withoutSessions: 0,
    });
    expect(result.timeSeries.period).toEqual({
      groupingTimezone: 'UTC',
      effectiveStartDate: '2024-12-01',
      effectiveEndDate: '2025-03-31',
      source: 'default',
    });

    expect(requestAggregate.mock.calls[1][0][0]).toEqual({
      $match: {},
    });
    expect(sessionAggregate.mock.calls[0][0][0]).toEqual({
      $match: { therapyRequest: { $exists: true, $ne: null } },
    });
  });

  it('aggregates a same-bucket [10, 10, 6] sample with exact median and LTV denominators', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(aggregateChain([{}]))
      .mockReturnValueOnce(
        aggregateChain([
          {
            _id: '2025-01-01',
            total: 3,
            withSessions: 3,
            sessionCount6: 1,
            sessionCount10: 2,
            eligibleRevenue: 26,
            eligibleApplicationCount: 3,
          },
        ]),
      );
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({ granularity: 'year' });

    expect(result.timeSeries.sessionsPerApplication).toEqual([
      { bucketStart: '2025-01-01', median: 10, sampleSize: 3 },
    ]);
    expect(result.timeSeries.ltv.points[0].acquired).toMatchObject({
      applicationsIncluded: 3,
      applicationsWithEligibleSessions: 3,
    });
    expect(result.timeSeries.ltv.points[0].activated).toMatchObject({
      applicationsIncluded: 3,
      applicationsWithEligibleSessions: 3,
    });
  });

  it('returns ordered zero-filled daily applications and sessions for a selected month', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(aggregateChain([{}]))
      .mockReturnValueOnce(
        aggregateChain([
          {
            _id: '2026-02-01',
            total: 2,
            withSessions: 1,
            withoutSessions: 1,
          },
          {
            _id: '2026-02-29',
            total: 1,
            withSessions: 0,
            withoutSessions: 1,
          },
        ]),
      );
    const sessionAggregate = jest
      .fn()
      .mockReturnValue(aggregateChain([{ _id: '2026-02-28', total: 3 }]));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: sessionAggregate,
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({
      month: '2026-02',
      granularity: 'day',
    });

    expect(result.weekly).toBeUndefined();
    expect(result.timeSeries.granularity).toBe('day');
    expect(result.timeSeries.period).toEqual({
      groupingTimezone: 'UTC',
      effectiveStartDate: '2026-02-01',
      effectiveEndDate: '2026-02-28',
      source: 'month',
    });
    expect(result.timeSeries.applications).toHaveLength(28);
    expect(result.timeSeries.applications[0]).toEqual({
      bucketStart: '2026-02-01',
      total: 2,
      withSessions: 1,
      withoutSessions: 1,
    });
    expect(result.timeSeries.applications[27]).toEqual({
      bucketStart: '2026-02-28',
      total: 0,
      withSessions: 0,
      withoutSessions: 0,
    });
    expect(result.timeSeries.sessions[27]).toEqual({
      bucketStart: '2026-02-28',
      total: 3,
    });

    const applicationPipeline = requestAggregate.mock.calls[1][0];
    expect(applicationPipeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          $addFields: expect.objectContaining({
            _bucketStart: expect.objectContaining({
              $dateToString: expect.objectContaining({
                date: expect.objectContaining({
                  $dateTrunc: expect.objectContaining({ unit: 'day' }),
                }),
              }),
            }),
          }),
        }),
      ]),
    );
  });

  it('caps explicit time-series date ranges to the default 52-week span', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(aggregateChain([{}]))
      .mockReturnValueOnce(aggregateChain([]));
    const sessionAggregate = jest.fn().mockReturnValue(aggregateChain([]));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: sessionAggregate,
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getSummary({
      startDate: '2020-01-01',
      endDate: '2026-08-07',
      granularity: 'day',
    });

    expect(result.timeSeries.period).toEqual({
      groupingTimezone: 'UTC',
      effectiveStartDate: '2020-01-01',
      effectiveEndDate: '2020-12-29',
      source: 'range',
    });
    expect(result.timeSeries.applications).toHaveLength(364);
    expect(result.timeSeries.sessions).toHaveLength(364);
    expect(result.timeSeries.applications[0].bucketStart).toBe('2020-01-01');
    expect(result.timeSeries.applications[363].bucketStart).toBe('2020-12-29');

    expect(requestAggregate.mock.calls[1][0][0].$match.createdAt).toEqual({
      $gte: new Date('2020-01-01T00:00:00.000Z'),
      $lt: new Date('2020-12-30T00:00:00.000Z'),
    });
    expect(sessionAggregate.mock.calls[0][0][0].$match.dateTime).toEqual({
      $gte: new Date('2020-01-01T00:00:00.000Z').getTime(),
      $lt: new Date('2020-12-30T00:00:00.000Z').getTime(),
    });
  });

  it('returns month and year buckets without local-time date shifts', async () => {
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(aggregateChain([{}]))
          .mockReturnValueOnce(aggregateChain([]))
          .mockReturnValueOnce(aggregateChain([{}]))
          .mockReturnValueOnce(aggregateChain([])),
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    const monthly = await service.getSummary({
      startDate: '2026-01-15',
      endDate: '2026-03-02',
      granularity: 'month',
    });
    const yearly = await service.getSummary({
      startDate: '2025-12-31',
      endDate: '2026-01-01',
      granularity: 'year',
    });

    expect(
      monthly.timeSeries.applications.map((row) => row.bucketStart),
    ).toEqual(['2026-01-01', '2026-02-01', '2026-03-01']);
    expect(
      yearly.timeSeries.applications.map((row) => row.bucketStart),
    ).toEqual(['2025-01-01', '2026-01-01']);
  });

  it('returns empty unbounded analytics with nullable period boundaries', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-06T12:00:00Z'));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(aggregateChain([{}]))
          .mockReturnValueOnce(aggregateChain([])),
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    try {
      const result = await service.getSummary({});

      expect(result.weekly.period).toMatchObject({
        effectiveStartDate: null,
        effectiveEndDate: null,
        source: 'default',
      });
      expect(result.weekly.applications).toHaveLength(0);
      expect(result.weekly.sessions.map((row) => row.weekStart)).toEqual(
        result.weekly.applications.map((row) => row.weekStart),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('applies request dates only to weekly applications and non-date request filters to weekly sessions', async () => {
    const requestAggregate = jest
      .fn()
      .mockReturnValueOnce(aggregateChain([{}]))
      .mockReturnValueOnce(aggregateChain([]));
    const sessionAggregate = jest.fn().mockReturnValue(aggregateChain([]));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: requestAggregate,
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: sessionAggregate,
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    await service.getSummary({
      startDate: '2026-01-07',
      endDate: '2026-01-20',
      clientGender: 'female',
      accepted: 'true',
    });

    const applicationPipeline = requestAggregate.mock.calls[1][0];
    expect(applicationPipeline[0]).toEqual({
      $match: {
        clientGender: 'female',
        accepted: true,
        createdAt: {
          $gte: new Date('2026-01-07T00:00:00.000Z'),
          $lt: new Date('2026-01-21T00:00:00.000Z'),
        },
      },
    });
    expect(applicationPipeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          $lookup: expect.objectContaining({
            from: 'therapysessions',
            pipeline: expect.arrayContaining([{ $limit: 1 }]),
          }),
        }),
      ]),
    );

    const sessionPipeline = sessionAggregate.mock.calls[0][0];
    expect(sessionPipeline[0]).toEqual({
      $match: {
        therapyRequest: { $exists: true, $ne: null },
        dateTime: {
          $gte: new Date('2026-01-07T00:00:00.000Z').getTime(),
          $lt: new Date('2026-01-21T00:00:00.000Z').getTime(),
        },
      },
    });
    expect(sessionPipeline).toEqual(
      expect.arrayContaining([
        { $match: { $expr: buildFiniteSessionDateExpression() } },
      ]),
    );
    expect(sessionPipeline[2].$lookup.pipeline).toEqual([
      {
        $match: {
          $expr: { $eq: ['$_id', '$$requestId'] },
        },
      },
      { $match: { clientGender: 'female', accepted: true } },
      { $project: { _id: 1 } },
    ]);
  });

  it('bounds open weekly ranges with the current UTC date or 52 weeks from the provided side', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-06T12:00:00Z'));
    const service = new TherapyRequestAnalyticsService(
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(aggregateChain([{}]))
          .mockReturnValueOnce(aggregateChain([])),
        distinct: jest.fn(),
        collection: { name: 'therapyrequests' },
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        collection: { name: 'therapysessions' },
      } as any,
      { find: jest.fn() } as any,
    );

    try {
      const result = await service.getSummary({ startDate: '2026-01-07' });

      expect(result.weekly.period).toMatchObject({
        effectiveStartDate: '2026-01-07',
        effectiveEndDate: '2026-08-06',
        source: 'range',
      });
      expect(result.weekly.applications[0].weekStart).toBe('2026-01-05');
      expect(result.weekly.applications.at(-1)?.weekStart).toBe('2026-08-03');
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns paginated request-level list responses with projected fields', async () => {
    const rows = [{ _id: id('request-1') }];
    const findChain = chain(rows);
    const find = jest.fn().mockReturnValue(findChain);
    const countDocuments = jest.fn().mockReturnValue(countChain(42));
    const service = new TherapyRequestAnalyticsService(
      {
        find,
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments,
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getRequests({
      clientGender: 'unknown',
      requestCategory: 'unknown',
      analyticsReviewRequired: 'true',
      limit: '20',
      offset: '40',
    });

    expect(find).toHaveBeenCalledWith({
      clientGender: { $in: ['unknown', null] },
      requestCategory: { $in: ['unknown', null] },
      analyticsReviewRequired: { $ne: false },
    });
    expect(findChain.select).toHaveBeenCalledWith(
      '_id createdAt updatedAt name descr accepted clientGender requestCategory analyticsReviewRequired analyticsInference psychologist',
    );
    expect(findChain.skip).toHaveBeenCalledWith(40);
    expect(findChain.limit).toHaveBeenCalledWith(20);
    expect(countDocuments).toHaveBeenCalledWith({
      clientGender: { $in: ['unknown', null] },
      requestCategory: { $in: ['unknown', null] },
      analyticsReviewRequired: { $ne: false },
    });
    expect(result).toEqual({
      data: rows,
      total: 42,
      page: 3,
      limit: 20,
      totalPages: 3,
    });
  });

  it('returns request detail context with description and projected contacts', async () => {
    const detail = {
      _id: id('507f1f77bcf86cd799439011'),
      descr: 'Client asks for help with family conflict',
      contacts: [
        {
          id: 'telegram',
          network: 'telegram',
          username: '@client',
          hidden: false,
        },
        {
          id: 'phone',
          network: 'phone',
          username: '+995 555 12 34 56',
          hidden: true,
        },
      ],
    };
    const findByIdChain = chain(detail);
    const findById = jest.fn().mockReturnValue(findByIdChain);
    const service = new TherapyRequestAnalyticsService(
      {
        findById,
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getRequestDetails('507f1f77bcf86cd799439011');

    expect(findById).toHaveBeenCalledWith('507f1f77bcf86cd799439011');
    expect(findByIdChain.select).toHaveBeenCalledWith('_id descr contacts');
    expect(result).toEqual({
      _id: '507f1f77bcf86cd799439011',
      descr: 'Client asks for help with family conflict',
      contacts: [
        {
          id: 'telegram',
          network: 'telegram',
          username: '@client',
          hidden: false,
        },
      ],
    });
  });

  it('rejects invalid request detail ids', async () => {
    const service = new TherapyRequestAnalyticsService(
      {
        findById: jest.fn(),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    await expect(service.getRequestDetails('not-an-id')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects missing request detail documents', async () => {
    const service = new TherapyRequestAnalyticsService(
      {
        findById: jest.fn().mockReturnValue(chain(null)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    await expect(
      service.getRequestDetails('507f1f77bcf86cd799439011'),
    ).rejects.toThrow(NotFoundException);
  });

  it('uses 20 as the default request page size', async () => {
    const findChain = chain([]);
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(findChain),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    await service.getRequests({});

    expect(findChain.skip).toHaveBeenCalledWith(0);
    expect(findChain.limit).toHaveBeenCalledWith(20);
  });

  it('honors a resolved zero request offset instead of falling back to the raw query', async () => {
    const findChain = chain([]);
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(findChain),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    await (service as any).findRequests(
      { offset: '40', limit: '20' },
      { filter: {}, offset: 0, limit: 20 },
    );

    expect(findChain.skip).toHaveBeenCalledWith(0);
    expect(findChain.limit).toHaveBeenCalledWith(20);
  });

  it('normalizes oversized request offsets to the last available page', async () => {
    const findChain = chain([]);
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(findChain),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(42)),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getRequests({
      limit: '20',
      offset: '50000000',
    });

    expect(findChain.skip).toHaveBeenCalledWith(40);
    expect(result).toEqual({
      data: [],
      total: 42,
      page: 3,
      limit: 20,
      totalPages: 3,
    });
  });

  it('returns psychologist rankings, paginated rows, and total lifecycle row count', async () => {
    const psychologist = {
      _id: id('psychologist-1'),
      user: { name: 'Dr One' },
    };
    const requests = [
      {
        _id: id('request-1'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        name: 'Client One',
        psychologist,
      },
      {
        _id: id('request-2'),
        createdAt: new Date('2026-01-10T00:00:00Z'),
        name: 'Client Two',
        psychologist,
      },
      {
        _id: id('request-3'),
        createdAt: new Date('2026-01-12T00:00:00Z'),
        name: 'Client Three',
        psychologist,
      },
    ];
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(chain(requests)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                linkedSessionCount: 2,
                invalidSessionDateCount: 0,
              },
            ]),
          )
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                firstSessionAt: new Date('2026-01-11T00:00:00Z').getTime(),
                latestSessionAt: new Date('2026-01-21T00:00:00Z').getTime(),
                firstTenSessionDates: [
                  new Date('2026-01-11T00:00:00Z').getTime(),
                  new Date('2026-01-21T00:00:00Z').getTime(),
                ],
              },
            ]),
          ),
        countDocuments: jest.fn().mockReturnValue(countChain(3)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({
      limit: '1',
      offset: '1',
    });

    expect(result.topPsychologists).toHaveLength(1);
    expect(result.allPsychologists).toEqual(result.topPsychologists);
    expect(result.bottomPsychologists).toEqual([]);
    expect(result.topPsychologists[0]).toMatchObject({
      psychologistName: 'Dr One',
      baseScore: 31.5,
      scoreStatus: 'scored',
      confidenceCoefficient: 0.2,
      confidenceLevel: 'low',
      acceptedRequestCount: 3,
      acceptedRequestsWithAtLeastOneSession: 1,
      acceptedRequestsWithAtLeastTwoSessions: 1,
      linkedSessionCount: 2,
      noSessionCount: 2,
      missingMetrics: [],
      metrics: {
        retention: expect.objectContaining({
          rawValue: 0,
          score: 0,
          sampleSize: 3,
        }),
        startRate: expect.objectContaining({
          rawValue: 0.3,
          score: 33.3,
          sampleSize: 3,
        }),
        timeToFirstSession: expect.objectContaining({
          rawValue: 10,
          score: 55,
          sampleSize: 1,
        }),
        regularity: expect.objectContaining({
          rawValue: 10,
          score: 70,
          sampleSize: 1,
        }),
        documentation: expect.objectContaining({
          status: 'excluded',
          score: null,
        }),
      },
    });
    expect(result.requestRowsTotal).toBe(3);
    expect(result.requestRows).toEqual([
      expect.objectContaining({
        requestId: 'request-2',
        firstTenSessionCount: 0,
        firstTenMedianIntervalDays: null,
        linkStatus: 'no_sessions',
      }),
    ]);
    expect(result.unlinkedSessionCount).toBe(3);
    expect(result.scoringModel.supportedWeights).toMatchObject({
      retention: 0.3684,
      startRate: 0.2632,
      timeToFirstSession: 0.2105,
      regularity: 0.1579,
    });
    const contributionTotal = Object.values(result.topPsychologists[0].metrics)
      .map((metric) => metric.contribution || 0)
      .reduce((sum, contribution) => sum + contribution, 0);
    expect(result.topPsychologists[0].baseScore).toBe(
      Math.round(contributionTotal * 10) / 10,
    );
  });

  it('returns all scored psychologists without top and bottom truncation', async () => {
    const requests = Array.from({ length: 12 }, (_, index) => {
      const ordinal = String(index + 1).padStart(2, '0');

      return {
        _id: id(`request-${ordinal}`),
        createdAt: new Date(`2026-01-${ordinal}T00:00:00Z`),
        name: `Client ${ordinal}`,
        psychologist: {
          _id: id(`psychologist-${ordinal}`),
          user: { name: `Dr ${ordinal}` },
        },
      };
    });
    const sessionCountRows = requests.map((request) => ({
      _id: request._id,
      linkedSessionCount: 2,
      invalidSessionDateCount: 0,
    }));
    const sessionDateRows = requests.map((request, index) => {
      const day = String(index + 1).padStart(2, '0');

      return {
        _id: request._id,
        firstSessionAt: new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        latestSessionAt: new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        firstTenSessionDates: [
          new Date(`2026-02-${day}T00:00:00Z`).getTime(),
          new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        ],
      };
    });
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(chain(requests)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(aggregateChain(sessionCountRows))
          .mockReturnValueOnce(aggregateChain(sessionDateRows)),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({});

    expect(result.topPsychologists).toHaveLength(10);
    expect(result.bottomPsychologists).toHaveLength(2);
    expect(result.insufficientDataPsychologists).toHaveLength(0);
    expect(result.allPsychologists).toHaveLength(12);
    expect(result.allPsychologists.map((row) => row.psychologistName)).toEqual(
      requests.map((request) => request.psychologist.user.name),
    );
  });

  it('counts misdated linked sessions for start rate but excludes them from delay metrics', async () => {
    const psychologist = {
      _id: id('psychologist-1'),
      user: { name: 'Dr One' },
    };
    const requests = [
      {
        _id: id('request-1'),
        createdAt: new Date('2026-01-10T00:00:00Z'),
        name: 'Client One',
        psychologist,
      },
      {
        _id: id('request-2'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        name: 'Client Two',
        psychologist,
      },
    ];
    const find = jest.fn().mockReturnValue(chain(requests));
    const service = new TherapyRequestAnalyticsService(
      {
        find,
        countDocuments: jest.fn().mockReturnValue(countChain(requests.length)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                linkedSessionCount: 1,
                invalidSessionDateCount: 0,
              },
              {
                _id: id('request-2'),
                linkedSessionCount: 2,
                invalidSessionDateCount: 0,
              },
            ]),
          )
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                firstSessionAt: new Date('2026-01-05T00:00:00Z').getTime(),
                latestSessionAt: new Date('2026-01-05T00:00:00Z').getTime(),
                firstTenSessionDates: [
                  new Date('2026-01-05T00:00:00Z').getTime(),
                ],
              },
              {
                _id: id('request-2'),
                firstSessionAt: new Date('2026-01-02T00:00:00Z').getTime(),
                latestSessionAt: new Date('2026-01-09T00:00:00Z').getTime(),
                firstTenSessionDates: [
                  new Date('2026-01-02T00:00:00Z').getTime(),
                  new Date('2026-01-09T00:00:00Z').getTime(),
                ],
              },
            ]),
          ),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({
      accepted: 'false',
      clientGender: 'female',
    });

    expect(find).toHaveBeenCalledWith({
      clientGender: 'female',
      accepted: true,
    });
    expect(result.topPsychologists[0]).toMatchObject({
      clientsWithAtLeastOneSession: 2,
      acceptedRequestsWithAtLeastOneSession: 2,
      confidenceCoefficient: 0.4,
      metrics: {
        startRate: expect.objectContaining({
          rawValue: 1,
          score: 100,
          sampleSize: 2,
        }),
        timeToFirstSession: expect.objectContaining({
          rawValue: 1,
          score: 100,
          sampleSize: 1,
        }),
      },
    });
    expect(result.requestRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: 'request-1',
          firstSessionDelayDays: null,
          linkStatus: 'linked',
          warnings: ['first_session_before_request_creation'],
        }),
      ]),
    );
  });

  it('does not warn when the first session is earlier in time on the same UTC date as request creation', async () => {
    const psychologist = {
      _id: id('psychologist-1'),
      user: { name: 'Dr One' },
    };
    const requests = [
      {
        _id: id('request-1'),
        createdAt: new Date('2026-01-10T18:00:00Z'),
        name: 'Client One',
        psychologist,
      },
    ];
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(chain(requests)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                linkedSessionCount: 1,
                invalidSessionDateCount: 0,
              },
            ]),
          )
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                firstSessionAt: new Date('2026-01-10T09:00:00Z').getTime(),
                latestSessionAt: new Date('2026-01-10T09:00:00Z').getTime(),
                firstTenSessionDates: [
                  new Date('2026-01-10T09:00:00Z').getTime(),
                ],
              },
            ]),
          ),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({});

    expect(result.requestRows).toEqual([
      expect.objectContaining({
        requestId: 'request-1',
        firstSessionDelayDays: 0,
        linkStatus: 'linked',
        warnings: [],
      }),
    ]);
  });

  it('keeps valid session dates bounded while warning about invalid linked dates', async () => {
    const psychologist = {
      _id: id('psychologist-1'),
      user: { name: 'Dr One' },
    };
    const requests = [
      {
        _id: id('request-1'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        name: 'Client One',
        psychologist,
      },
    ];
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(chain(requests)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                linkedSessionCount: 3,
                invalidSessionDateCount: 1,
              },
            ]),
          )
          .mockReturnValueOnce(
            aggregateChain([
              {
                _id: id('request-1'),
                firstSessionAt: new Date('2026-01-02T00:00:00Z').getTime(),
                latestSessionAt: new Date('2026-01-09T00:00:00Z').getTime(),
                firstTenSessionDates: [
                  new Date('2026-01-02T00:00:00Z').getTime(),
                  new Date('2026-01-09T00:00:00Z').getTime(),
                ],
              },
            ]),
          ),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({});

    expect(result.requestRows).toEqual([
      expect.objectContaining({
        requestId: 'request-1',
        firstSessionDelayDays: 1,
        firstTenSessionCount: 2,
        firstTenMedianIntervalDays: 7,
        latestSessionAt: new Date('2026-01-09T00:00:00Z'),
        linkedSessionCount: 3,
        warnings: ['invalid_session_date_ignored'],
      }),
    ]);
  });

  it('normalizes oversized lifecycle row offsets to the last available page', async () => {
    const requests = [
      {
        _id: id('request-1'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        name: 'Client One',
        psychologist: {
          _id: id('psychologist-1'),
          user: { name: 'Dr One' },
        },
      },
      {
        _id: id('request-2'),
        createdAt: new Date('2026-01-02T00:00:00Z'),
        name: 'Client Two',
        psychologist: {
          _id: id('psychologist-1'),
          user: { name: 'Dr One' },
        },
      },
      {
        _id: id('request-3'),
        createdAt: new Date('2026-01-03T00:00:00Z'),
        name: 'Client Three',
        psychologist: {
          _id: id('psychologist-1'),
          user: { name: 'Dr One' },
        },
      },
    ];
    const service = new TherapyRequestAnalyticsService(
      {
        find: jest.fn().mockReturnValue(chain(requests)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const result = await service.getLifecycle({
      limit: '2',
      offset: '50000000',
    });

    expect(result.requestRowsTotal).toBe(3);
    expect(result.topPsychologists).toHaveLength(0);
    expect(result.allPsychologists).toEqual([
      expect.objectContaining({
        psychologistName: 'Dr One',
        baseScore: null,
        missingMetrics: ['timeToFirstSession', 'regularity'],
      }),
    ]);
    expect(result.insufficientDataPsychologists).toEqual([
      expect.objectContaining({
        psychologistName: 'Dr One',
        baseScore: null,
        missingMetrics: ['timeToFirstSession', 'regularity'],
      }),
    ]);
    expect(result.requestRows).toEqual([
      expect.objectContaining({
        requestId: 'request-3',
      }),
    ]);
  });

  it('exports an xlsx workbook buffer with every KPI psychologist row', async () => {
    const requests = Array.from({ length: 21 }, (_, index) => {
      const ordinal = String(index + 1).padStart(2, '0');

      return {
        _id: id(`request-${ordinal}`),
        createdAt: new Date(`2026-01-${ordinal}T00:00:00Z`),
        updatedAt: new Date(`2026-01-${ordinal}T00:00:00Z`),
        name: `Client ${ordinal}`,
        descr: `Description ${ordinal}`,
        accepted: true,
        clientGender: 'unknown',
        requestCategory: 'individual',
        analyticsReviewRequired: false,
        analyticsInference: {},
        psychologist: {
          _id: id(`psychologist-${ordinal}`),
          user: { name: `Dr ${ordinal}` },
        },
      };
    });
    const sessionCountRows = requests.map((request) => ({
      _id: request._id,
      linkedSessionCount: 2,
      invalidSessionDateCount: 0,
    }));
    const sessionDateRows = requests.map((request, index) => {
      const day = String(index + 1).padStart(2, '0');

      return {
        _id: request._id,
        firstSessionPrice: { value: 40.799, currency: 'gel' },
        firstSessionCommission: { value: 20.3995, currency: 'gel' },
        firstSessionAt: new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        latestSessionAt: new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        firstTenSessionDates: [
          new Date(`2026-02-${day}T00:00:00Z`).getTime(),
          new Date(`2026-02-${day}T00:00:00Z`).getTime(),
        ],
      };
    });
    const find = jest.fn().mockReturnValue(chain(requests));
    const service = new TherapyRequestAnalyticsService(
      {
        find,
        countDocuments: jest.fn().mockReturnValue(countChain(requests.length)),
        aggregate: jest.fn().mockReturnValue(aggregateChain([])),
        distinct: jest.fn(),
      } as any,
      {
        aggregate: jest
          .fn()
          .mockReturnValueOnce(aggregateChain(sessionCountRows))
          .mockReturnValueOnce(aggregateChain(sessionDateRows))
          .mockReturnValueOnce(aggregateChain(sessionCountRows))
          .mockReturnValueOnce(aggregateChain(sessionDateRows)),
        countDocuments: jest.fn().mockReturnValue(countChain(0)),
      } as any,
      { find: jest.fn() } as any,
    );

    const lifecycle = await service.getLifecycle({ offset: '20' });
    expect(lifecycle.requestRows[0]).toMatchObject({
      requestId: 'request-21',
      firstSessionPrice: { value: 40.799, currency: 'gel' },
      firstSessionCommission: { value: 20.3995, currency: 'gel' },
    });
    const buffer = await service.exportXlsx({});

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.subarray(0, 2).toString()).toBe('PK');
    expect(find).toHaveBeenCalledTimes(3);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const auditSheet = workbook.getWorksheet('KPI request audit');
    const columns = new Map<string, number>();
    auditSheet
      .getRow(1)
      .eachCell((cell, index) => columns.set(String(cell.value), index));
    const lastRequest = auditSheet
      .getRows(2, 21)
      .find(
        (row) => row.getCell(columns.get('Request ID')).value === 'request-21',
      );
    expect(lastRequest).toBeDefined();
    for (const [header, expected] of [
      ['First Session Price', 40.799],
      ['First Session Commission', 20.3995],
    ] as const) {
      const cell = lastRequest.getCell(columns.get(header));
      expect(cell.value).toBe(expected);
      expect(cell.type).toBe(ExcelJS.ValueType.Number);
    }
    expect(lastRequest.getCell(columns.get('Price Currency')).value).toBe(
      'gel',
    );
    expect(lastRequest.getCell(columns.get('Commission Currency')).value).toBe(
      'gel',
    );
    const psychologistSheet = workbook.getWorksheet('Psychologist KPI scores');
    expect(psychologistSheet).toBeDefined();
    const psychologistRows: Array<{
      group: ExcelJS.CellValue;
      psychologistName: ExcelJS.CellValue;
    }> = [];
    psychologistSheet?.eachRow((row, rowNumber) => {
      if (rowNumber === 1) {
        return;
      }

      psychologistRows.push({
        group: row.getCell(1).value,
        psychologistName: row.getCell(2).value,
      });
    });
    expect(psychologistRows).toContainEqual({
      group: 'scored',
      psychologistName: 'Dr 11',
    });
    expect(psychologistRows).toHaveLength(21);
  });

  it('allows the exact export count limit for both request cohorts', async () => {
    const find = jest.fn().mockReturnValue(chain([]));
    const service = new TherapyRequestAnalyticsService(
      { find, countDocuments: () => countChain(10_000) } as any,
      { countDocuments: () => countChain(0) } as any,
      {} as any,
    );
    const buffer = await service.exportXlsx({});
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('refuses exports when the lifecycle rows exceed the limit', async () => {
    const find = jest.fn();
    const service = new TherapyRequestAnalyticsService(
      {
        find,
        countDocuments: jest
          .fn()
          .mockReturnValueOnce(countChain(10))
          .mockReturnValueOnce(countChain(10_001)),
      } as any,
      {} as any,
      { find: jest.fn() } as any,
    );

    await expect(service.exportXlsx({})).rejects.toThrow(
      UnprocessableEntityException,
    );
    expect(find).not.toHaveBeenCalled();
  });
});
