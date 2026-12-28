import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { QueryFilter, Model, Types } from 'mongoose';
import ExcelJS from 'exceljs';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import {
  Psychologist,
  PsychologistDocument,
} from '@/psychologists/schemas/psychologist.schema';
import {
  TherapySession,
  TherapySessionDocument,
} from '@/therapy-sessions/schemas/therapy-session.schema';
import {
  TherapyRequestCategory,
  TherapyRequestClientGender,
} from './enums/therapy-request-analytics.enum';
import {
  TherapyRequest,
  TherapyRequestDocument,
} from './schemas/therapy-request.schema';
import {
  PaginatedResponse,
  AnalyticsGranularity,
  TherapyRequestAnalyticsMetricBreakdown,
  TherapyRequestAnalyticsMetricKey,
  TherapyRequestAnalyticsFiltersResponse,
  TherapyRequestAnalyticsLifecycleResponse,
  TherapyRequestAnalyticsPsychologistLifecycle,
  TherapyRequestAnalyticsQuery,
  TherapyRequestAnalyticsRequestDetails,
  TherapyRequestAnalyticsRequest,
  TherapyRequestAnalyticsRequestsResponse,
  TherapyRequestAnalyticsSummaryResponse,
  TherapyRequestAnalyticsTimeSeriesSummary,
  TherapyRequestAnalyticsWeeklySummary,
  TherapyRequestAnalyticsSessionsPerApplicationPoint,
  TherapyRequestAnalyticsLtvSummary,
  TherapyRequestAnalyticsLtvPoint,
  TherapyRequestAnalyticsWarningKey,
  TherapyRequestAnalyticsSessionMoney,
} from './types/therapy-request-analytics.types';

const dayMs = 1000 * 60 * 60 * 24;
const DEFAULT_REQUEST_LIMIT = 20;
const MAX_REQUEST_LIMIT = 1000;
const MAX_EXPORT_ROWS = 10_000;
// Unbounded analytics queries (export, lifecycle) give up after this.
const EXPORT_QUERY_MAX_TIME_MS = 15_000;
const MAX_TIME_SERIES_RANGE_DAYS = 52 * 7;
const LTV_RATES_TO_GEL = {
  gel: 1,
  usd: 2.6,
  eur: 3.04,
  rub: 0.03,
} as const;
const CONFIDENCE_THRESHOLD_CLIENTS = 5;
const DOCUMENTATION_UNAVAILABLE_REASON =
  'No independent source for completed sessions exists; recorded session rows are the only evidence a session happened.';
const SUPPORTED_KPI_WEIGHTS: Record<TherapyRequestAnalyticsMetricKey, number> =
  {
    retention: 0.3684,
    startRate: 0.2632,
    timeToFirstSession: 0.2105,
    regularity: 0.1579,
  };
const METRIC_DESCRIPTORS = {
  retention: {
    rawValueLabel: 'median capped sessions in first 10',
    formula: 'median(min(recordedSessionCount, 10)) / 10 * 100',
    explanation:
      'Uses the median capped recorded session count across accepted requests.',
  },
  startRate: {
    rawValueLabel: 'accepted requests with first session / accepted requests',
    formula:
      'acceptedRequestsWithAtLeastOneSession / allAcceptedRequests * 100',
    explanation:
      'Measures how many accepted requests have at least one linked session.',
  },
  timeToFirstSession: {
    rawValueLabel: 'median days from request creation to first session',
    formula: 'max(50, 100 - max(0, medianDaysToFirstSession - 1) * 5)',
    explanation:
      'Uses request creation time and the first linked session. Invalid negative delays are excluded.',
    unavailableReason:
      'No accepted request has a reliable first linked session.',
  },
  regularity: {
    rawValueLabel: 'median interval days between first 10 sessions',
    formula: 'max(0, 100 - abs(specialistMedianInterval - 7) * 10)',
    explanation:
      'Uses median calendar-day intervals between consecutive sessions in each request/client first 10 sessions.',
    unavailableReason: 'No accepted request has at least two linked sessions.',
  },
  documentation: {
    rawValueLabel: 'unavailable',
    formula:
      'Future metric: recordedRequiredSessions / min(actualCompletedSessions, 10)',
    explanation:
      'Documentation score is excluded from the current weighted score.',
    unavailableReason: DOCUMENTATION_UNAVAILABLE_REASON,
  },
} as const;

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  return undefined;
}

function parseRequestLimit(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
      ? Number(value)
      : DEFAULT_REQUEST_LIMIT;

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_REQUEST_LIMIT;
  }

  return Math.min(parsed, MAX_REQUEST_LIMIT);
}

function parseRequestOffset(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
      ? Number(value)
      : 0;

  if (!Number.isInteger(parsed) || parsed < 0) {
    return 0;
  }

  return parsed;
}

function toPaginatedResponse<T>(
  data: T[],
  total: number,
  limit: number,
  offset: number,
): PaginatedResponse<T> {
  return {
    data,
    total,
    page: Math.floor(offset / limit) + 1,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

function normalizeOffsetToTotal(
  offset: number,
  limit: number,
  total: number,
): number {
  if (total <= 0) {
    return 0;
  }

  const lastPageOffset = (Math.ceil(total / limit) - 1) * limit;
  return Math.min(offset, lastPageOffset);
}

function toId(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }

  if (typeof value === 'string') {
    return value;
  }

  const record = value as {
    _id?: { toString: () => string };
    toString?: () => string;
  };
  return record._id?.toString?.() || record.toString?.();
}

function toName(value: unknown): string {
  if (!value) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  const record = value as { name?: string; user?: { name?: string } };
  return record.name || record.user?.name || '';
}

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(
    2,
    '0',
  )}`;
}

function calendarDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * dayMs);
}

function utcDayStart(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function utcMondayStart(date: Date): Date {
  const start = utcDayStart(date);
  const day = start.getUTCDay();
  const offset = day === 0 ? -6 : 1 - day;
  return addUtcDays(start, offset);
}

function parseUtcDate(value?: string): Date | undefined {
  if (!value) {
    return undefined;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }

  return utcDayStart(date);
}

function normalizeGender(value?: string): TherapyRequestClientGender {
  return Object.values(TherapyRequestClientGender).includes(
    value as TherapyRequestClientGender,
  )
    ? (value as TherapyRequestClientGender)
    : TherapyRequestClientGender.Unknown;
}

function normalizeCategory(value?: string): TherapyRequestCategory {
  return Object.values(TherapyRequestCategory).includes(
    value as TherapyRequestCategory,
  )
    ? (value as TherapyRequestCategory)
    : TherapyRequestCategory.Unknown;
}

function normalizeReviewRequired(value?: boolean): boolean {
  return value !== false;
}

function daysBetween(from?: Date | number, to?: Date | number): number | null {
  if (!from || !to) {
    return null;
  }

  const fromDate = typeof from === 'number' ? new Date(from) : from;
  const toDate = typeof to === 'number' ? new Date(to) : to;
  const fromUtcDay = Date.UTC(
    fromDate.getUTCFullYear(),
    fromDate.getUTCMonth(),
    fromDate.getUTCDate(),
  );
  const toUtcDay = Date.UTC(
    toDate.getUTCFullYear(),
    toDate.getUTCMonth(),
    toDate.getUTCDate(),
  );
  return (toUtcDay - fromUtcDay) / dayMs;
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function median(values: number[]): number {
  if (!values.length) {
    return 0;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return round1((sorted[middle - 1] + sorted[middle]) / 2);
  }
  return sorted[middle];
}

type DateRangeFilter = {
  $gte?: Date;
  $lte?: Date;
  $lt?: Date;
};

type TimeSeriesPeriod = {
  start: Date;
  endExclusive: Date;
  effectiveStartDate: string;
  effectiveEndDate: string;
  source: TherapyRequestAnalyticsTimeSeriesSummary['period']['source'];
};

type TimeSeriesPeriodMetadata = Pick<
  TherapyRequestAnalyticsTimeSeriesSummary['period'],
  'effectiveStartDate' | 'effectiveEndDate' | 'source'
>;

type SummaryWithoutWeekly = Omit<
  TherapyRequestAnalyticsSummaryResponse,
  'timeSeries' | 'weekly'
>;

type ProjectedTherapyRequest = TherapyRequestAnalyticsRequest;

type SummaryInputRequest = Pick<
  ProjectedTherapyRequest,
  'createdAt' | 'clientGender' | 'requestCategory' | 'analyticsReviewRequired'
>;

type RequestSessionSummary = {
  firstSessionAt?: number;
  firstSessionPrice?: unknown;
  firstSessionCommission?: unknown;
  latestSessionAt?: number;
  linkedSessionCount: number;
  firstTenSessionDates: number[];
  invalidSessionDateCount: number;
};

// Audit-only compatibility for historical money; never rewrite persisted values.
function normalizeSessionMoney(
  raw: unknown,
): TherapyRequestAnalyticsSessionMoney | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const { value, currency } = raw as { value?: unknown; currency?: unknown };
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (
    currency == null ||
    (typeof currency === 'string' && currency.trim() === '')
  ) {
    return { value, currency: 'gel' };
  }
  if (
    currency === 'gel' ||
    currency === 'usd' ||
    currency === 'eur' ||
    currency === 'rub'
  ) {
    return { value, currency };
  }
  return null;
}

export function buildFiniteSessionDateExpression(field = '$dateTime') {
  return {
    $and: [
      {
        $in: [{ $type: field }, ['int', 'long', 'double', 'decimal']],
      },
      { $gt: [field, -Infinity] },
      { $lt: [field, Infinity] },
    ],
  };
}

export function buildEligibleCommissionExpression() {
  return {
    $and: [
      buildFiniteSessionDateExpression('$dateTime'),
      {
        $in: ['$commission.currency', ['gel', 'usd', 'eur', 'rub']],
      },
      {
        $in: [
          { $type: '$commission.value' },
          ['int', 'long', 'double', 'decimal'],
        ],
      },
      { $gte: ['$commission.value', 0] },
      { $lt: ['$commission.value', Infinity] },
    ],
  };
}

export function deriveExactMedianFromHistogram(histogram: number[]) {
  const counts = Array.from({ length: 10 }, (_, index) => {
    const value = histogram[index];
    return Number.isInteger(value) && value > 0 ? value : 0;
  });
  const sampleSize = counts.reduce((sum, count) => sum + count, 0);
  if (!sampleSize) {
    return { median: null, sampleSize: 0 };
  }

  const valueAtRank = (rank: number) => {
    let cumulative = 0;
    for (let index = 0; index < counts.length; index += 1) {
      cumulative += counts[index];
      if (cumulative >= rank) {
        return index + 1;
      }
    }
    return 10;
  };

  if (sampleSize % 2 === 1) {
    return { median: valueAtRank((sampleSize + 1) / 2), sampleSize };
  }

  return {
    median: round1(
      (valueAtRank(sampleSize / 2) + valueAtRank(sampleSize / 2 + 1)) / 2,
    ),
    sampleSize,
  };
}

export function buildSessionCountPipeline(requestIds: unknown[]) {
  const validDateExpression = buildFiniteSessionDateExpression();
  return [
    { $match: { therapyRequest: { $in: requestIds } } },
    {
      $group: {
        _id: '$therapyRequest',
        linkedSessionCount: { $sum: 1 },
        invalidSessionDateCount: {
          $sum: {
            $cond: [validDateExpression, 0, 1],
          },
        },
      },
    },
  ];
}

export function buildSessionDatePipeline(requestIds: unknown[]) {
  return [
    { $match: { therapyRequest: { $in: requestIds } } },
    { $sort: { therapyRequest: 1, dateTime: 1, _id: 1 } },
    { $match: { $expr: buildFiniteSessionDateExpression() } },
    {
      $group: {
        _id: '$therapyRequest',
        firstSessionAt: { $first: '$dateTime' },
        firstSessionPrice: { $first: '$price' },
        firstSessionCommission: { $first: '$commission' },
        latestSessionAt: { $last: '$dateTime' },
        firstTenSessionDates: {
          $firstN: { input: '$dateTime', n: 10 },
        },
      },
    },
  ];
}

type KpiRequestRow = TherapyRequestAnalyticsLifecycleResponse['requestRows'][0];

@Injectable()
export class TherapyRequestAnalyticsService {
  constructor(
    @InjectModel(TherapyRequest.name)
    private therapyRequestModel: Model<TherapyRequestDocument>,
    @InjectModel(TherapySession.name)
    private therapySessionModel: Model<TherapySessionDocument>,
    @InjectModel(Psychologist.name)
    private psychologistModel: Model<PsychologistDocument>,
  ) {}

  async getFilters(): Promise<TherapyRequestAnalyticsFiltersResponse> {
    const psychologists = await this.psychologistModel
      .find()
      .populate('user')
      .select('_id user')
      .exec();

    return {
      clientGenders: Object.values(TherapyRequestClientGender),
      requestCategories: Object.values(TherapyRequestCategory),
      psychologists: psychologists.map((psychologist) => ({
        id: psychologist._id.toString(),
        name: toName(psychologist),
      })),
    };
  }

  async getRequests(
    query: TherapyRequestAnalyticsQuery,
  ): Promise<TherapyRequestAnalyticsRequestsResponse> {
    const limit = parseRequestLimit(query.limit);
    const offset = parseRequestOffset(query.offset);
    const filter = this.buildRequestFilter(query);
    const total = await this.therapyRequestModel.countDocuments(filter).exec();
    const normalizedOffset = normalizeOffsetToTotal(offset, limit, total);
    const requests = await this.findRequests(query, {
      filter,
      limit,
      offset: normalizedOffset,
    });

    return toPaginatedResponse(requests, total, limit, normalizedOffset);
  }

  async getRequestDetails(
    therapyRequestId: string,
  ): Promise<TherapyRequestAnalyticsRequestDetails> {
    const validId = validateObjectId(therapyRequestId);
    if (!validId) {
      throw new NotFoundException('Invalid therapy request ID format');
    }

    const request = await this.therapyRequestModel
      .findById(validId)
      .select('_id descr contacts')
      .exec();

    if (!request) {
      throw new NotFoundException('Therapy request not found');
    }

    return {
      _id: request._id.toString(),
      descr: request.descr || '',
      contacts: (request.contacts || [])
        .filter((contact) => contact.hidden !== true)
        .map((contact) => ({
          ...(contact.id ? { id: contact.id } : {}),
          network: String(contact.network),
          username: contact.username,
          hidden: contact.hidden === true,
        })),
    };
  }

  async getSummary(
    query: TherapyRequestAnalyticsQuery,
  ): Promise<TherapyRequestAnalyticsSummaryResponse> {
    const granularity = this.parseGranularity(query.granularity);
    const [summaryRows, timeSeries] = await Promise.all([
      this.therapyRequestModel
        .aggregate([
          { $match: this.buildRequestFilter(query) },
          {
            $addFields: {
              _clientGender: {
                $ifNull: ['$clientGender', TherapyRequestClientGender.Unknown],
              },
              _requestCategory: {
                $ifNull: ['$requestCategory', TherapyRequestCategory.Unknown],
              },
              _analyticsReviewRequired: {
                $cond: [
                  { $eq: ['$analyticsReviewRequired', false] },
                  false,
                  true,
                ],
              },
              _month: {
                $dateToString: { format: '%Y-%m', date: '$createdAt' },
              },
            },
          },
          {
            $facet: {
              total: [{ $count: 'total' }],
              reviewRequired: [
                { $match: { _analyticsReviewRequired: true } },
                { $count: 'total' },
              ],
              monthlyTotals: [
                { $group: { _id: '$_month', total: { $sum: 1 } } },
                { $sort: { _id: 1 } },
              ],
              monthlyCategories: [
                {
                  $group: {
                    _id: { month: '$_month', category: '$_requestCategory' },
                    total: { $sum: 1 },
                  },
                },
              ],
              monthlyGenders: [
                {
                  $group: {
                    _id: { month: '$_month', gender: '$_clientGender' },
                    total: { $sum: 1 },
                  },
                },
              ],
              categoryBreakdown: [
                { $group: { _id: '$_requestCategory', total: { $sum: 1 } } },
              ],
              genderBreakdown: [
                { $group: { _id: '$_clientGender', total: { $sum: 1 } } },
              ],
            },
          },
        ])
        .exec(),
      this.buildTimeSeriesSummary(query, granularity),
    ]);
    const [result] = summaryRows;

    return {
      ...this.buildSummaryFromAggregation(result),
      timeSeries,
      ...(granularity === 'week'
        ? { weekly: this.buildWeeklyCompatibility(timeSeries) }
        : {}),
    };
  }

  async getLifecycle(
    query: TherapyRequestAnalyticsQuery,
  ): Promise<TherapyRequestAnalyticsLifecycleResponse> {
    const requests = await this.findLifecycleRequests(query);
    return this.buildKpiLifecycle(query, requests);
  }

  private async buildKpiLifecycle(
    query: TherapyRequestAnalyticsQuery,
    requests: ProjectedTherapyRequest[],
    options: { paginateRows?: boolean } = { paginateRows: true },
  ): Promise<TherapyRequestAnalyticsLifecycleResponse> {
    const requestIds = requests.map((request) => request._id);
    const [sessionCountRows, sessionDateRows] = requestIds.length
      ? await Promise.all([
          this.therapySessionModel
            .aggregate(buildSessionCountPipeline(requestIds) as any[])
            .exec(),
          this.therapySessionModel
            .aggregate(buildSessionDatePipeline(requestIds) as any[])
            .exec(),
        ])
      : [[], []];

    const sessionsByRequest = new Map<string, RequestSessionSummary>();
    for (const row of sessionCountRows) {
      const requestId = toId(row._id);
      if (requestId) {
        sessionsByRequest.set(requestId, {
          linkedSessionCount: row.linkedSessionCount || 0,
          firstTenSessionDates: [],
          invalidSessionDateCount: row.invalidSessionDateCount || 0,
        });
      }
    }
    for (const row of sessionDateRows) {
      const requestId = toId(row._id);
      if (!requestId) {
        continue;
      }

      const summary = sessionsByRequest.get(requestId) || {
        linkedSessionCount: 0,
        firstTenSessionDates: [],
        invalidSessionDateCount: 0,
      };
      const firstTenSessionDates = (
        (row.firstTenSessionDates || []) as unknown[]
      ).filter(isValidTimestamp);
      sessionsByRequest.set(requestId, {
        ...summary,
        firstSessionPrice: row.firstSessionPrice,
        firstSessionCommission: row.firstSessionCommission,
        firstSessionAt: isValidTimestamp(row.firstSessionAt)
          ? row.firstSessionAt
          : undefined,
        latestSessionAt: isValidTimestamp(row.latestSessionAt)
          ? row.latestSessionAt
          : undefined,
        firstTenSessionDates,
      });
    }

    const requestRows = requests.map((request) => {
      const requestSessions = sessionsByRequest.get(request._id.toString());
      const firstSessionAt = requestSessions?.firstSessionAt
        ? new Date(requestSessions.firstSessionAt)
        : undefined;
      const hasFirstSessionDate =
        firstSessionAt && Number.isFinite(firstSessionAt.getTime());
      const latestSessionAt = requestSessions?.latestSessionAt
        ? new Date(requestSessions.latestSessionAt)
        : undefined;
      const psychologistId = toId(request.psychologist);
      const linkedSessionCount = requestSessions?.linkedSessionCount || 0;
      const firstTenSessionDates = requestSessions?.firstTenSessionDates || [];
      const firstSessionDelayDays = daysBetween(
        request.createdAt,
        firstSessionAt,
      );
      const warnings: TherapyRequestAnalyticsWarningKey[] = [];
      if (requestSessions?.invalidSessionDateCount) {
        warnings.push('invalid_session_date_ignored');
      }
      if (
        firstSessionAt &&
        firstSessionDelayDays !== null &&
        firstSessionDelayDays < 0
      ) {
        warnings.push('first_session_before_request_creation');
      }

      const firstTenIntervals = firstTenSessionDates
        .slice(1)
        .map((dateTime, index) =>
          daysBetween(firstTenSessionDates[index], dateTime),
        )
        .filter((value): value is number => typeof value === 'number');

      return {
        requestId: request._id.toString(),
        psychologistId,
        psychologistName: toName(request.psychologist),
        clientName: request.name,
        requestCreatedAt: request.createdAt,
        firstSessionAt,
        firstSessionPrice: hasFirstSessionDate
          ? normalizeSessionMoney(requestSessions?.firstSessionPrice)
          : null,
        firstSessionCommission: hasFirstSessionDate
          ? normalizeSessionMoney(requestSessions?.firstSessionCommission)
          : null,
        latestSessionAt,
        firstSessionDelayDays:
          firstSessionDelayDays !== null && firstSessionDelayDays >= 0
            ? firstSessionDelayDays
            : null,
        firstTenSessionCount: firstTenSessionDates.length,
        firstTenMedianIntervalDays: firstTenIntervals.length
          ? median(firstTenIntervals)
          : null,
        linkedSessionCount,
        linkStatus: linkedSessionCount
          ? ('linked' as const)
          : ('no_sessions' as const),
        warnings,
      };
    });

    const rowsByPsychologist = new Map<string, typeof requestRows>();
    for (const row of requestRows) {
      if (!row.psychologistId) {
        continue;
      }

      const list = rowsByPsychologist.get(row.psychologistId) || [];
      list.push(row);
      rowsByPsychologist.set(row.psychologistId, list);
    }

    const specialists = Array.from(rowsByPsychologist.entries()).map(
      ([psychologistId, rows]) => this.buildSpecialistKpi(psychologistId, rows),
    );
    const scoredSpecialists = specialists.filter(
      (row) => row.scoreStatus === 'scored' && row.baseScore !== null,
    );
    const sortedScoredSpecialists = [...scoredSpecialists].sort((a, b) =>
      this.sortScoredSpecialists(a, b, 'desc'),
    );
    const insufficientDataPsychologists = specialists
      .filter((row) => row.scoreStatus === 'insufficient_data')
      .sort((a, b) => this.sortSpecialistsByName(a, b));

    const unlinkedSessionCount = await this.countUnlinkedSessions(query);
    const requestRowsTotal = requestRows.length;
    const rowLimit = parseRequestLimit(query.limit);
    const rowOffset = normalizeOffsetToTotal(
      parseRequestOffset(query.offset),
      rowLimit,
      requestRowsTotal,
    );
    const paginatedRequestRows =
      options.paginateRows === false
        ? requestRows
        : requestRows.slice(rowOffset, rowOffset + rowLimit);
    const topPsychologists = sortedScoredSpecialists.slice(0, 10);
    const bottomPsychologists =
      scoredSpecialists.length > 10
        ? [...scoredSpecialists]
            .sort((a, b) => this.sortScoredSpecialists(a, b, 'asc'))
            .filter(
              (row) =>
                !topPsychologists.some(
                  (topRow) => topRow.psychologistId === row.psychologistId,
                ),
            )
            .slice(0, 10)
        : [];

    return {
      allPsychologists: [
        ...sortedScoredSpecialists,
        ...insufficientDataPsychologists,
      ],
      topPsychologists,
      bottomPsychologists,
      insufficientDataPsychologists,
      requestRows: paginatedRequestRows,
      requestRowsTotal,
      unlinkedSessionCount,
      noSessionRequestCount: requestRows.filter(
        (row) => row.linkStatus === 'no_sessions',
      ).length,
      scoringModel: this.buildScoringModel(query),
    };
  }

  private buildSpecialistKpi(
    psychologistId: string,
    rows: KpiRequestRow[],
  ): TherapyRequestAnalyticsPsychologistLifecycle {
    const acceptedRequestCount = rows.length;
    const rowsWithLinkedSession = rows.filter(
      (row) => row.linkedSessionCount > 0,
    );
    const rowsWithReliableFirstSession = rows.filter(
      (row) => row.firstSessionAt && row.firstSessionDelayDays !== null,
    );
    const rowsWithTwoSessions = rows.filter(
      (row) => row.firstTenSessionCount >= 2,
    );
    const linkedSessionCount = rows.reduce(
      (sum, row) => sum + row.linkedSessionCount,
      0,
    );
    const noSessionCount = rows.filter(
      (row) => row.linkedSessionCount === 0,
    ).length;
    const clientsWithAtLeastOneSession = rowsWithLinkedSession.length;
    const confidenceCoefficient = round1(
      Math.min(clientsWithAtLeastOneSession / CONFIDENCE_THRESHOLD_CLIENTS, 1),
    );
    const confidenceLevel =
      clientsWithAtLeastOneSession >= CONFIDENCE_THRESHOLD_CLIENTS
        ? ('high' as const)
        : ('low' as const);

    const cappedSessionCounts = rows.map((row) =>
      Math.min(row.linkedSessionCount, 10),
    );
    const medianSessions = median(cappedSessionCounts);
    const retentionScore = round1((medianSessions / 10) * 100);
    const reachedSession2Count = rows.filter(
      (row) => row.linkedSessionCount >= 2,
    ).length;
    const reachedSession5Count = rows.filter(
      (row) => row.linkedSessionCount >= 5,
    ).length;
    const reachedSession10Count = rows.filter(
      (row) => row.linkedSessionCount >= 10,
    ).length;
    const retentionSupportingValues = {
      reachedSession2Count,
      reachedSession2Percent: round1(
        (reachedSession2Count / acceptedRequestCount) * 100,
      ),
      reachedSession5Count,
      reachedSession5Percent: round1(
        (reachedSession5Count / acceptedRequestCount) * 100,
      ),
      reachedSession10Count,
      reachedSession10Percent: round1(
        (reachedSession10Count / acceptedRequestCount) * 100,
      ),
    };

    const startRate = rowsWithLinkedSession.length / acceptedRequestCount;
    const startRateScore = round1(startRate * 100);

    const validFirstSessionDelays = rowsWithReliableFirstSession
      .map((row) => row.firstSessionDelayDays)
      .filter((value): value is number => typeof value === 'number');
    const medianDaysToFirstSession = validFirstSessionDelays.length
      ? median(validFirstSessionDelays)
      : null;
    const timeToFirstSessionScore =
      medianDaysToFirstSession === null
        ? null
        : round1(
            Math.max(50, 100 - Math.max(0, medianDaysToFirstSession - 1) * 5),
          );

    const clientMedianIntervals = rowsWithTwoSessions
      .map((row) => row.firstTenMedianIntervalDays)
      .filter((value): value is number => typeof value === 'number');
    const specialistMedianInterval = clientMedianIntervals.length
      ? median(clientMedianIntervals)
      : null;
    const regularityScore =
      specialistMedianInterval === null
        ? null
        : round1(
            Math.max(0, 100 - Math.abs(specialistMedianInterval - 7) * 10),
          );

    const metrics = {
      retention: this.buildMetric({
        status: acceptedRequestCount > 0 ? 'available' : 'unavailable',
        rawValue: acceptedRequestCount > 0 ? medianSessions : null,
        score: acceptedRequestCount > 0 ? retentionScore : null,
        metric: 'retention',
        sampleSize: acceptedRequestCount,
        supportingValues: retentionSupportingValues,
      }),
      startRate: this.buildMetric({
        status: acceptedRequestCount > 0 ? 'available' : 'unavailable',
        rawValue: acceptedRequestCount > 0 ? round1(startRate) : null,
        score: acceptedRequestCount > 0 ? startRateScore : null,
        metric: 'startRate',
        sampleSize: acceptedRequestCount,
      }),
      timeToFirstSession: this.buildMetric({
        status: medianDaysToFirstSession === null ? 'unavailable' : 'available',
        rawValue: medianDaysToFirstSession,
        score: timeToFirstSessionScore,
        metric: 'timeToFirstSession',
        sampleSize: rowsWithReliableFirstSession.length,
      }),
      regularity: this.buildMetric({
        status: specialistMedianInterval === null ? 'unavailable' : 'available',
        rawValue: specialistMedianInterval,
        score: regularityScore,
        metric: 'regularity',
        sampleSize: rowsWithTwoSessions.length,
      }),
      documentation: this.buildMetric({
        status: 'excluded',
        rawValue: null,
        score: null,
        metric: undefined,
        weight: 0,
        sampleSize: 0,
      }),
    };

    const missingMetrics = (
      Object.keys(
        SUPPORTED_KPI_WEIGHTS,
      ) as Array<TherapyRequestAnalyticsMetricKey>
    ).filter((metric) => metrics[metric].status !== 'available');
    const baseScore = missingMetrics.length
      ? null
      : round1(
          (
            Object.keys(
              SUPPORTED_KPI_WEIGHTS,
            ) as Array<TherapyRequestAnalyticsMetricKey>
          ).reduce(
            (sum, metric) => sum + (metrics[metric].contribution || 0),
            0,
          ),
        );

    return {
      psychologistId,
      psychologistName: rows[0]?.psychologistName || psychologistId,
      baseScore,
      scoreStatus: baseScore === null ? 'insufficient_data' : 'scored',
      confidenceCoefficient,
      confidenceLevel,
      clientsWithAtLeastOneSession,
      acceptedRequestCount,
      acceptedRequestsWithAtLeastOneSession: rowsWithLinkedSession.length,
      acceptedRequestsWithAtLeastTwoSessions: rowsWithTwoSessions.length,
      linkedSessionCount,
      noSessionCount,
      missingMetrics,
      warnings: Array.from(new Set(rows.flatMap((row) => row.warnings))),
      metrics,
    };
  }

  private buildMetric({
    status,
    rawValue,
    score,
    metric,
    weight,
    sampleSize,
    supportingValues,
  }: {
    status: TherapyRequestAnalyticsMetricBreakdown['status'];
    rawValue: number | null;
    score: number | null;
    metric?: TherapyRequestAnalyticsMetricKey;
    weight?: number;
    sampleSize: number;
    supportingValues?: Record<string, number>;
  }): TherapyRequestAnalyticsMetricBreakdown {
    const resolvedWeight =
      typeof weight === 'number'
        ? weight
        : metric
        ? SUPPORTED_KPI_WEIGHTS[metric]
        : 0;

    return {
      status,
      rawValue,
      score,
      weight: resolvedWeight,
      contribution:
        status === 'available' && score !== null
          ? round1(score * resolvedWeight)
          : null,
      sampleSize,
      ...(supportingValues ? { supportingValues } : {}),
    };
  }

  private sortScoredSpecialists(
    a: TherapyRequestAnalyticsPsychologistLifecycle,
    b: TherapyRequestAnalyticsPsychologistLifecycle,
    direction: 'asc' | 'desc',
  ): number {
    const scoreA = a.baseScore || 0;
    const scoreB = b.baseScore || 0;
    if (scoreA !== scoreB) {
      return direction === 'asc' ? scoreA - scoreB : scoreB - scoreA;
    }

    return this.sortSpecialistsByName(a, b);
  }

  private sortSpecialistsByName(
    a: TherapyRequestAnalyticsPsychologistLifecycle,
    b: TherapyRequestAnalyticsPsychologistLifecycle,
  ): number {
    return (
      a.psychologistName.localeCompare(b.psychologistName) ||
      a.psychologistId.localeCompare(b.psychologistId)
    );
  }

  private buildScoringModel(query: TherapyRequestAnalyticsQuery) {
    return {
      supportedWeights: SUPPORTED_KPI_WEIGHTS,
      excludedMetrics: [
        {
          metric: 'documentation' as const,
          reason: DOCUMENTATION_UNAVAILABLE_REASON,
        },
      ],
      metricDescriptors: METRIC_DESCRIPTORS,
      confidenceThresholdClients: CONFIDENCE_THRESHOLD_CLIENTS,
      period: {
        ...(query.startDate ? { startDate: query.startDate } : {}),
        ...(query.endDate ? { endDate: query.endDate } : {}),
        ...(query.month ? { month: query.month } : {}),
        timezone: 'UTC' as const,
      },
    };
  }

  async exportXlsx(query: TherapyRequestAnalyticsQuery): Promise<Buffer> {
    // The workbook is built in memory, so refuse exports that are too large
    // instead of silently truncating them.
    const [total, lifecycleTotal] = await Promise.all(
      [this.buildRequestFilter(query), this.buildLifecycleFilter(query)].map(
        (filter) =>
          this.therapyRequestModel
            .countDocuments(filter)
            .maxTimeMS(EXPORT_QUERY_MAX_TIME_MS)
            .exec(),
      ),
    );
    if (Math.max(total, lifecycleTotal) > MAX_EXPORT_ROWS) {
      throw new UnprocessableEntityException(
        `Export is limited to ${MAX_EXPORT_ROWS} requests; narrow the filters`,
      );
    }

    const [requests, kpiRequests] = await Promise.all([
      this.findRequests(query, { capped: false }),
      this.findLifecycleRequests(query),
    ]);
    const [summary, lifecycle] = await Promise.all([
      this.buildSummaryFromRequests(requests),
      this.buildKpiLifecycle(query, kpiRequests, { paginateRows: false }),
    ]);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'DOM Admin';
    workbook.created = new Date();

    const rawSheet = workbook.addWorksheet('Raw requests');
    rawSheet.columns = [
      { header: 'ID', key: 'id', width: 28 },
      { header: 'Created At', key: 'createdAt', width: 22 },
      { header: 'Month', key: 'month', width: 12 },
      { header: 'Name', key: 'name', width: 28 },
      { header: 'Description', key: 'descr', width: 48 },
      { header: 'Gender', key: 'gender', width: 14 },
      { header: 'Category', key: 'category', width: 16 },
      { header: 'Psychologist', key: 'psychologist', width: 28 },
      { header: 'Accepted', key: 'accepted', width: 12 },
      { header: 'Review Required', key: 'reviewRequired', width: 18 },
    ];
    requests.forEach((request) =>
      rawSheet.addRow({
        id: request._id.toString(),
        createdAt: request.createdAt?.toISOString?.() || '',
        month: monthKey(request.createdAt),
        name: request.name,
        descr: request.descr,
        gender: request.clientGender,
        category: request.requestCategory,
        psychologist: toName(request.psychologist),
        accepted: request.accepted,
        reviewRequired: request.analyticsReviewRequired,
      }),
    );

    const monthlySheet = workbook.addWorksheet('Monthly summary');
    monthlySheet.columns = [
      { header: 'Month', key: 'month', width: 12 },
      { header: 'Total', key: 'total', width: 10 },
      { header: 'By Category', key: 'byCategory', width: 44 },
      { header: 'By Gender', key: 'byGender', width: 44 },
    ];
    summary.monthly.forEach((row) =>
      monthlySheet.addRow({
        ...row,
        byCategory: JSON.stringify(row.byCategory),
        byGender: JSON.stringify(row.byGender),
      }),
    );

    const categorySheet = workbook.addWorksheet('Category breakdown');
    categorySheet.columns = [
      { header: 'Category', key: 'category', width: 18 },
      { header: 'Total', key: 'total', width: 10 },
    ];
    summary.categoryBreakdown.forEach((row) => categorySheet.addRow(row));

    const psychologistSheet = workbook.addWorksheet('Psychologist KPI scores');
    psychologistSheet.columns = [
      { header: 'Group', key: 'group', width: 18 },
      { header: 'Psychologist', key: 'psychologistName', width: 28 },
      { header: 'Base Score', key: 'baseScore', width: 14 },
      { header: 'Score Status', key: 'scoreStatus', width: 18 },
      {
        header: 'Confidence Coefficient',
        key: 'confidenceCoefficient',
        width: 24,
      },
      { header: 'Confidence Level', key: 'confidenceLevel', width: 20 },
      {
        header: 'Clients With First Session',
        key: 'clientsWithAtLeastOneSession',
        width: 28,
      },
      { header: 'Accepted Requests', key: 'acceptedRequestCount', width: 20 },
      {
        header: 'Requests With First Session',
        key: 'acceptedRequestsWithAtLeastOneSession',
        width: 28,
      },
      {
        header: 'Requests With 2+ Sessions',
        key: 'acceptedRequestsWithAtLeastTwoSessions',
        width: 28,
      },
      { header: 'Linked Sessions', key: 'linkedSessionCount', width: 18 },
      { header: 'No Session Count', key: 'noSessionCount', width: 18 },
      { header: 'Retention Raw', key: 'retentionRaw', width: 18 },
      { header: 'Retention Score', key: 'retentionScore', width: 18 },
      { header: 'Retention Weight', key: 'retentionWeight', width: 18 },
      {
        header: 'Retention Contribution',
        key: 'retentionContribution',
        width: 24,
      },
      { header: 'Start Rate Raw', key: 'startRateRaw', width: 18 },
      { header: 'Start Rate Score', key: 'startRateScore', width: 18 },
      { header: 'Start Rate Weight', key: 'startRateWeight', width: 20 },
      {
        header: 'Start Rate Contribution',
        key: 'startRateContribution',
        width: 26,
      },
      {
        header: 'Time To First Session Raw',
        key: 'timeToFirstSessionRaw',
        width: 28,
      },
      {
        header: 'Time To First Session Score',
        key: 'timeToFirstSessionScore',
        width: 30,
      },
      {
        header: 'Time To First Session Weight',
        key: 'timeToFirstSessionWeight',
        width: 30,
      },
      {
        header: 'Time To First Session Contribution',
        key: 'timeToFirstSessionContribution',
        width: 36,
      },
      { header: 'Regularity Raw', key: 'regularityRaw', width: 18 },
      { header: 'Regularity Score', key: 'regularityScore', width: 20 },
      { header: 'Regularity Weight', key: 'regularityWeight', width: 22 },
      {
        header: 'Regularity Contribution',
        key: 'regularityContribution',
        width: 26,
      },
      {
        header: 'Documentation Status',
        key: 'documentationStatus',
        width: 24,
      },
      {
        header: 'Documentation Reason',
        key: 'documentationReason',
        width: 64,
      },
      { header: 'Missing Metrics', key: 'missingMetrics', width: 30 },
      { header: 'Warnings', key: 'warnings', width: 40 },
    ];
    const addPsychologistRow = (
      group: string,
      row: TherapyRequestAnalyticsPsychologistLifecycle,
    ) =>
      psychologistSheet.addRow({
        group,
        ...row,
        retentionRaw: row.metrics.retention.rawValue,
        retentionScore: row.metrics.retention.score,
        retentionWeight: row.metrics.retention.weight,
        retentionContribution: row.metrics.retention.contribution,
        startRateRaw: row.metrics.startRate.rawValue,
        startRateScore: row.metrics.startRate.score,
        startRateWeight: row.metrics.startRate.weight,
        startRateContribution: row.metrics.startRate.contribution,
        timeToFirstSessionRaw: row.metrics.timeToFirstSession.rawValue,
        timeToFirstSessionScore: row.metrics.timeToFirstSession.score,
        timeToFirstSessionWeight: row.metrics.timeToFirstSession.weight,
        timeToFirstSessionContribution:
          row.metrics.timeToFirstSession.contribution,
        regularityRaw: row.metrics.regularity.rawValue,
        regularityScore: row.metrics.regularity.score,
        regularityWeight: row.metrics.regularity.weight,
        regularityContribution: row.metrics.regularity.contribution,
        documentationStatus: row.metrics.documentation.status,
        documentationReason:
          lifecycle.scoringModel.metricDescriptors.documentation
            .unavailableReason,
        missingMetrics: row.missingMetrics.join(', '),
        warnings: row.warnings.join(', '),
      });
    lifecycle.allPsychologists.forEach((row) =>
      addPsychologistRow(row.scoreStatus, row),
    );

    const requestLifecycleSheet = workbook.addWorksheet('KPI request audit');
    requestLifecycleSheet.columns = [
      { header: 'Request ID', key: 'requestId', width: 28 },
      { header: 'Psychologist', key: 'psychologistName', width: 28 },
      { header: 'Client', key: 'clientName', width: 24 },
      { header: 'Created At', key: 'requestCreatedAt', width: 22 },
      { header: 'First Session At', key: 'firstSessionAt', width: 22 },
      { header: 'First Session Price', key: 'firstSessionPrice', width: 22 },
      { header: 'Price Currency', key: 'priceCurrency', width: 18 },
      {
        header: 'First Session Commission',
        key: 'firstSessionCommission',
        width: 26,
      },
      { header: 'Commission Currency', key: 'commissionCurrency', width: 22 },
      { header: 'Latest Session At', key: 'latestSessionAt', width: 22 },
      { header: 'First Delay Days', key: 'firstSessionDelayDays', width: 18 },
      {
        header: 'All Sessions',
        key: 'linkedSessionCount',
        width: 18,
      },
      {
        header: 'First 10 Median Interval Days',
        key: 'firstTenMedianIntervalDays',
        width: 32,
      },
      { header: 'Link Status', key: 'linkStatus', width: 16 },
      { header: 'Warnings', key: 'warnings', width: 40 },
    ];
    lifecycle.requestRows.forEach((row) =>
      requestLifecycleSheet.addRow({
        ...row,
        firstSessionPrice: row.firstSessionPrice?.value,
        priceCurrency: row.firstSessionPrice?.currency,
        firstSessionCommission: row.firstSessionCommission?.value,
        commissionCurrency: row.firstSessionCommission?.currency,
        warnings: row.warnings.join(', '),
      }),
    );

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private async findRequests(
    query: TherapyRequestAnalyticsQuery,
    options: {
      capped?: boolean;
      filter?: QueryFilter<TherapyRequestDocument>;
      limit?: number;
      offset?: number;
    } = { capped: true },
  ): Promise<ProjectedTherapyRequest[]> {
    const requestQuery = this.therapyRequestModel
      .find(options.filter || this.buildRequestFilter(query))
      .select(
        '_id createdAt updatedAt name descr accepted clientGender requestCategory analyticsReviewRequired analyticsInference psychologist',
      )
      .populate({
        path: 'psychologist',
        select: '_id user',
        populate: {
          path: 'user',
          select: 'name',
          model: 'User',
        },
      })
      .sort({ createdAt: -1 });

    if (options.capped !== false) {
      requestQuery
        .skip(options.offset ?? parseRequestOffset(query.offset))
        .limit(options.limit ?? parseRequestLimit(query.limit));
    } else {
      requestQuery.maxTimeMS(EXPORT_QUERY_MAX_TIME_MS);
    }

    return requestQuery.exec() as Promise<ProjectedTherapyRequest[]>;
  }

  private buildLifecycleFilter(query: TherapyRequestAnalyticsQuery) {
    const lifecycleQuery = { ...query };
    delete lifecycleQuery.accepted;
    return {
      ...this.buildRequestFilter(lifecycleQuery),
      accepted: true,
    };
  }

  private async findLifecycleRequests(
    query: TherapyRequestAnalyticsQuery,
  ): Promise<ProjectedTherapyRequest[]> {
    return this.therapyRequestModel
      .find(this.buildLifecycleFilter(query))
      .select('_id createdAt name accepted psychologist')
      .populate({
        path: 'psychologist',
        select: '_id user',
        populate: {
          path: 'user',
          select: 'name',
          model: 'User',
        },
      })
      .sort({ createdAt: -1 })
      .maxTimeMS(EXPORT_QUERY_MAX_TIME_MS)
      .exec() as Promise<ProjectedTherapyRequest[]>;
  }

  private parseGranularity(value: unknown): AnalyticsGranularity {
    if (!value) {
      return 'week';
    }

    if (
      value === 'day' ||
      value === 'week' ||
      value === 'month' ||
      value === 'year'
    ) {
      return value;
    }

    throw new BadRequestException('Unsupported analytics granularity');
  }

  private async buildTimeSeriesSummary(
    query: TherapyRequestAnalyticsQuery,
    granularity: AnalyticsGranularity,
  ): Promise<TherapyRequestAnalyticsTimeSeriesSummary> {
    const boundedPeriod = this.deriveTimeSeriesPeriod(query);
    const [applicationRows, sessionRows] = await Promise.all([
      this.aggregateTimeSeriesApplications(query, boundedPeriod, granularity),
      this.aggregateTimeSeriesSessions(query, boundedPeriod, granularity),
    ]);
    const bucketKeys = boundedPeriod
      ? this.enumerateBucketKeys(boundedPeriod, granularity)
      : this.enumerateUnboundedBucketKeys(
          applicationRows,
          sessionRows,
          granularity,
        );
    const periodMetadata = boundedPeriod
      ? {
          effectiveStartDate: boundedPeriod.effectiveStartDate,
          effectiveEndDate: boundedPeriod.effectiveEndDate,
          source: boundedPeriod.source,
        }
      : this.deriveUnboundedPeriodMetadata(bucketKeys, granularity);

    return {
      granularity,
      applications: this.mergeTimeSeriesApplications(
        bucketKeys,
        applicationRows,
      ),
      sessions: this.mergeTimeSeriesSessions(bucketKeys, sessionRows),
      sessionsPerApplication: this.mergeSessionsPerApplication(
        bucketKeys,
        applicationRows,
      ),
      ltv: this.mergeLtv(bucketKeys, applicationRows),
      period: {
        groupingTimezone: 'UTC',
        ...periodMetadata,
      },
    };
  }

  private buildWeeklyCompatibility(
    timeSeries: TherapyRequestAnalyticsTimeSeriesSummary,
  ): TherapyRequestAnalyticsWeeklySummary {
    return {
      applications: timeSeries.applications.map((point) => ({
        weekStart: point.bucketStart,
        total: point.total,
        withSessions: point.withSessions,
        withoutSessions: point.withoutSessions,
      })),
      sessions: timeSeries.sessions.map((point) => ({
        weekStart: point.bucketStart,
        total: point.total,
      })),
      period: {
        groupingTimezone: 'UTC',
        weekStartsOn: 'monday',
        effectiveStartDate: timeSeries.period.effectiveStartDate,
        effectiveEndDate: timeSeries.period.effectiveEndDate,
        source: timeSeries.period.source,
      },
    };
  }

  private deriveTimeSeriesPeriod(
    query: TherapyRequestAnalyticsQuery,
  ): TimeSeriesPeriod | undefined {
    if (query.month && /^\d{4}-\d{2}$/.test(query.month)) {
      const [year, month] = query.month.split('-').map(Number);
      const start = new Date(Date.UTC(year, month - 1, 1));
      const endExclusive = new Date(Date.UTC(year, month, 1));
      return {
        start,
        endExclusive,
        effectiveStartDate: calendarDateKey(start),
        effectiveEndDate: calendarDateKey(addUtcDays(endExclusive, -1)),
        source: 'month',
      };
    }

    const explicitStart = parseUtcDate(query.startDate);
    const explicitEnd = parseUtcDate(query.endDate);
    if (explicitStart || explicitEnd) {
      const currentUtcDay = utcDayStart(new Date());
      const start = explicitStart
        ? explicitStart
        : addUtcDays(explicitEnd as Date, -(MAX_TIME_SERIES_RANGE_DAYS - 1));
      const maxEnd = addUtcDays(start, MAX_TIME_SERIES_RANGE_DAYS - 1);
      const requestedEnd = explicitEnd
        ? explicitEnd
        : new Date(Math.min(currentUtcDay.getTime(), maxEnd.getTime()));
      const end = new Date(Math.min(requestedEnd.getTime(), maxEnd.getTime()));
      const endExclusive = addUtcDays(end, 1);

      return {
        start,
        endExclusive,
        effectiveStartDate: calendarDateKey(start),
        effectiveEndDate: calendarDateKey(addUtcDays(endExclusive, -1)),
        source: 'range',
      };
    }

    return undefined;
  }

  private bucketStart(date: Date, granularity: AnalyticsGranularity): Date {
    if (granularity === 'week') {
      return utcMondayStart(date);
    }

    if (granularity === 'month') {
      return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
    }

    if (granularity === 'year') {
      return new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    }

    return utcDayStart(date);
  }

  private addBucket(date: Date, granularity: AnalyticsGranularity): Date {
    if (granularity === 'week') {
      return addUtcDays(date, 7);
    }

    if (granularity === 'month') {
      return new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
      );
    }

    if (granularity === 'year') {
      return new Date(Date.UTC(date.getUTCFullYear() + 1, 0, 1));
    }

    return addUtcDays(date, 1);
  }

  private enumerateBucketKeys(
    period: TimeSeriesPeriod,
    granularity: AnalyticsGranularity,
  ): string[] {
    if (period.endExclusive <= period.start) {
      return [];
    }

    const keys: string[] = [];
    const lastBucketStart = this.bucketStart(
      addUtcDays(period.endExclusive, -1),
      granularity,
    );
    for (
      let cursor = this.bucketStart(period.start, granularity);
      cursor <= lastBucketStart;
      cursor = this.addBucket(cursor, granularity)
    ) {
      keys.push(calendarDateKey(cursor));
    }

    return keys;
  }

  private enumerateUnboundedBucketKeys(
    applicationRows: Array<{ _id: string }>,
    sessionRows: Array<{ _id: string }>,
    granularity: AnalyticsGranularity,
  ): string[] {
    const bucketStarts = Array.from(
      new Set(
        [...applicationRows, ...sessionRows]
          .map((row) => row._id)
          .filter((value): value is string => Boolean(value)),
      ),
    ).sort();
    if (!bucketStarts.length) {
      return [];
    }

    const firstBucket = parseUtcDate(bucketStarts[0]);
    const lastBucket = parseUtcDate(bucketStarts[bucketStarts.length - 1]);
    if (!firstBucket || !lastBucket) {
      return [];
    }

    const keys: string[] = [];
    for (
      let cursor = this.bucketStart(firstBucket, granularity);
      cursor <= lastBucket;
      cursor = this.addBucket(cursor, granularity)
    ) {
      keys.push(calendarDateKey(cursor));
    }

    return keys;
  }

  private deriveUnboundedPeriodMetadata(
    bucketKeys: string[],
    granularity: AnalyticsGranularity,
  ): TimeSeriesPeriodMetadata {
    if (!bucketKeys.length) {
      return {
        effectiveStartDate: null,
        effectiveEndDate: null,
        source: 'default',
      };
    }

    const firstBucket = parseUtcDate(bucketKeys[0]);
    const lastBucket = parseUtcDate(bucketKeys[bucketKeys.length - 1]);
    if (!firstBucket || !lastBucket) {
      return {
        effectiveStartDate: null,
        effectiveEndDate: null,
        source: 'default',
      };
    }

    return {
      effectiveStartDate: calendarDateKey(firstBucket),
      effectiveEndDate: calendarDateKey(
        addUtcDays(this.addBucket(lastBucket, granularity), -1),
      ),
      source: 'default',
    };
  }

  private getTherapyRequestCollectionName(): string {
    return this.therapyRequestModel.collection?.name || 'therapyrequests';
  }

  private getTherapySessionCollectionName(): string {
    return this.therapySessionModel.collection?.name || 'therapysessions';
  }

  private bucketDateExpression(
    dateExpression: unknown,
    granularity: AnalyticsGranularity,
  ) {
    const unit = granularity === 'week' ? 'week' : granularity;

    return {
      $dateToString: {
        format: '%Y-%m-%d',
        timezone: 'UTC',
        date: {
          $dateTrunc: {
            date: dateExpression,
            unit,
            timezone: 'UTC',
            ...(granularity === 'week' ? { startOfWeek: 'monday' } : {}),
          },
        },
      },
    };
  }

  private async aggregateTimeSeriesApplications(
    query: TherapyRequestAnalyticsQuery,
    period: TimeSeriesPeriod | undefined,
    granularity: AnalyticsGranularity,
  ): Promise<
    Array<{
      _id: string;
      total: number;
      withSessions: number;
      withoutSessions: number;
      eligibleRevenue?: number;
      eligibleApplicationCount?: number;
    }>
  > {
    const requestFilter = {
      ...this.buildRequestFilter(query, { includeDateFilters: false }),
      ...(period
        ? {
            createdAt: {
              $gte: period.start,
              $lt: period.endExclusive,
            },
          }
        : {}),
    };

    return this.therapyRequestModel
      .aggregate([
        { $match: requestFilter },
        {
          $lookup: {
            from: this.getTherapySessionCollectionName(),
            let: { requestId: '$_id' },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ['$therapyRequest', '$$requestId'] },
                },
              },
              { $limit: 1 },
              { $project: { _id: 1 } },
            ],
            as: '_linkedSession',
          },
        },
        {
          $lookup: {
            from: this.getTherapySessionCollectionName(),
            let: { requestId: '$_id' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ['$therapyRequest', '$$requestId'] },
                      buildEligibleCommissionExpression(),
                    ],
                  },
                },
              },
              { $sort: { dateTime: 1, _id: 1 } },
              { $limit: 10 },
              {
                $project: {
                  _id: 1,
                  dateTime: 1,
                  commissionCurrency: '$commission.currency',
                  commissionValue: '$commission.value',
                },
              },
            ],
            as: '_eligibleSessions',
          },
        },
        {
          $addFields: {
            _bucketStart: this.bucketDateExpression('$createdAt', granularity),
            _hasLinkedSession: { $gt: [{ $size: '$_linkedSession' }, 0] },
            _eligibleSessionCount: { $size: '$_eligibleSessions' },
            _eligibleRevenue: {
              $reduce: {
                input: '$_eligibleSessions',
                initialValue: 0,
                in: {
                  $add: [
                    '$$value',
                    {
                      $multiply: [
                        '$$this.commissionValue',
                        {
                          $switch: {
                            branches: [
                              {
                                case: {
                                  $eq: ['$$this.commissionCurrency', 'gel'],
                                },
                                then: LTV_RATES_TO_GEL.gel,
                              },
                              {
                                case: {
                                  $eq: ['$$this.commissionCurrency', 'usd'],
                                },
                                then: LTV_RATES_TO_GEL.usd,
                              },
                              {
                                case: {
                                  $eq: ['$$this.commissionCurrency', 'eur'],
                                },
                                then: LTV_RATES_TO_GEL.eur,
                              },
                              {
                                case: {
                                  $eq: ['$$this.commissionCurrency', 'rub'],
                                },
                                then: LTV_RATES_TO_GEL.rub,
                              },
                            ],
                            default: 0,
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        {
          $group: {
            _id: '$_bucketStart',
            total: { $sum: 1 },
            withSessions: {
              $sum: { $cond: ['$_hasLinkedSession', 1, 0] },
            },
            withoutSessions: {
              $sum: { $cond: ['$_hasLinkedSession', 0, 1] },
            },
            sessionCount1: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 1] }, 1, 0] },
            },
            sessionCount2: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 2] }, 1, 0] },
            },
            sessionCount3: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 3] }, 1, 0] },
            },
            sessionCount4: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 4] }, 1, 0] },
            },
            sessionCount5: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 5] }, 1, 0] },
            },
            sessionCount6: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 6] }, 1, 0] },
            },
            sessionCount7: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 7] }, 1, 0] },
            },
            sessionCount8: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 8] }, 1, 0] },
            },
            sessionCount9: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 9] }, 1, 0] },
            },
            sessionCount10: {
              $sum: { $cond: [{ $eq: ['$_eligibleSessionCount', 10] }, 1, 0] },
            },
            eligibleRevenue: { $sum: '$_eligibleRevenue' },
            eligibleApplicationCount: {
              $sum: { $cond: [{ $gt: ['$_eligibleSessionCount', 0] }, 1, 0] },
            },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .exec();
  }

  private async aggregateTimeSeriesSessions(
    query: TherapyRequestAnalyticsQuery,
    period: TimeSeriesPeriod | undefined,
    granularity: AnalyticsGranularity,
  ): Promise<Array<{ _id: string; total: number }>> {
    const requestFilter = this.buildRequestFilter(query, {
      includeDateFilters: false,
    });

    const sessionMatch = {
      therapyRequest: { $exists: true, $ne: null },
      ...(period
        ? {
            dateTime: {
              $gte: period.start.getTime(),
              $lt: period.endExclusive.getTime(),
            },
          }
        : {}),
    };

    return this.therapySessionModel
      .aggregate([
        { $match: sessionMatch },
        { $match: { $expr: buildFiniteSessionDateExpression() } },
        {
          $lookup: {
            from: this.getTherapyRequestCollectionName(),
            let: { requestId: '$therapyRequest' },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ['$_id', '$$requestId'] },
                },
              },
              { $match: requestFilter },
              { $project: { _id: 1 } },
            ],
            as: '_request',
          },
        },
        { $match: { '_request.0': { $exists: true } } },
        {
          $addFields: {
            _bucketStart: this.bucketDateExpression(
              { $toDate: '$dateTime' },
              granularity,
            ),
          },
        },
        {
          $group: {
            _id: '$_bucketStart',
            total: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .exec();
  }

  private mergeTimeSeriesApplications(
    bucketKeys: string[],
    rows: Array<{
      _id: string;
      total?: number;
      withSessions?: number;
    }>,
  ): TherapyRequestAnalyticsTimeSeriesSummary['applications'] {
    const rowsByBucket = new Map(rows.map((row) => [row._id, row]));

    return bucketKeys.map((bucketStart) => {
      const row = rowsByBucket.get(bucketStart);
      const total = row?.total || 0;
      const withSessions = row?.withSessions || 0;
      return {
        bucketStart,
        total,
        withSessions,
        withoutSessions: Math.max(0, total - withSessions),
      };
    });
  }

  private mergeTimeSeriesSessions(
    bucketKeys: string[],
    rows: Array<{ _id: string; total?: number }>,
  ): TherapyRequestAnalyticsTimeSeriesSummary['sessions'] {
    const rowsByBucket = new Map(rows.map((row) => [row._id, row]));

    return bucketKeys.map((bucketStart) => ({
      bucketStart,
      total: rowsByBucket.get(bucketStart)?.total || 0,
    }));
  }

  private mergeSessionsPerApplication(
    bucketKeys: string[],
    rows: Array<{
      _id: string;
      sessionCount1?: number;
      sessionCount2?: number;
      sessionCount3?: number;
      sessionCount4?: number;
      sessionCount5?: number;
      sessionCount6?: number;
      sessionCount7?: number;
      sessionCount8?: number;
      sessionCount9?: number;
      sessionCount10?: number;
    }>,
  ): TherapyRequestAnalyticsSessionsPerApplicationPoint[] {
    const rowsByBucket = new Map(rows.map((row) => [row._id, row]));

    return bucketKeys.map((bucketStart) => {
      const row = rowsByBucket.get(bucketStart);
      const histogram = [
        row?.sessionCount1 || 0,
        row?.sessionCount2 || 0,
        row?.sessionCount3 || 0,
        row?.sessionCount4 || 0,
        row?.sessionCount5 || 0,
        row?.sessionCount6 || 0,
        row?.sessionCount7 || 0,
        row?.sessionCount8 || 0,
        row?.sessionCount9 || 0,
        row?.sessionCount10 || 0,
      ];
      return { bucketStart, ...deriveExactMedianFromHistogram(histogram) };
    });
  }

  private mergeLtv(
    bucketKeys: string[],
    rows: Array<{
      _id: string;
      total?: number;
      eligibleRevenue?: number;
      eligibleApplicationCount?: number;
    }>,
  ): TherapyRequestAnalyticsLtvSummary {
    const rowsByBucket = new Map(rows.map((row) => [row._id, row]));
    const makePoint = (
      total: number,
      applicationsIncluded: number,
      applicationsWithEligibleSessions: number,
    ) => ({
      mean: applicationsIncluded
        ? roundMoney(total / applicationsIncluded)
        : null,
      total: roundMoney(total),
      applicationsIncluded,
      applicationsWithEligibleSessions,
    });

    const points: TherapyRequestAnalyticsLtvPoint[] = bucketKeys.map(
      (bucketStart) => {
        const row = rowsByBucket.get(bucketStart);
        const total = row?.total || 0;
        const eligibleRevenue = row?.eligibleRevenue || 0;
        const eligibleApplications = row?.eligibleApplicationCount || 0;
        return {
          bucketStart,
          acquired: makePoint(eligibleRevenue, total, eligibleApplications),
          activated: makePoint(
            eligibleRevenue,
            eligibleApplications,
            eligibleApplications,
          ),
        };
      },
    );

    return {
      currency: 'gel',
      conversion: {
        method: 'fixed_approximate',
        ratesToGel: { ...LTV_RATES_TO_GEL },
      },
      points,
    };
  }

  private buildSummaryFromAggregation(result?: {
    total?: Array<{ total: number }>;
    reviewRequired?: Array<{ total: number }>;
    monthlyTotals?: Array<{ _id: string; total: number }>;
    monthlyCategories?: Array<{
      _id: { month: string; category: string };
      total: number;
    }>;
    monthlyGenders?: Array<{
      _id: { month: string; gender: string };
      total: number;
    }>;
    categoryBreakdown?: Array<{ _id: string; total: number }>;
    genderBreakdown?: Array<{ _id: string; total: number }>;
  }): SummaryWithoutWeekly {
    const monthlyMap = new Map<
      string,
      {
        month: string;
        total: number;
        byCategory: Record<string, number>;
        byGender: Record<string, number>;
      }
    >();

    for (const row of result?.monthlyTotals || []) {
      monthlyMap.set(row._id, {
        month: row._id,
        total: row.total,
        byCategory: {},
        byGender: {},
      });
    }

    for (const row of result?.monthlyCategories || []) {
      const month = row._id.month;
      const entry = monthlyMap.get(month) || {
        month,
        total: 0,
        byCategory: {},
        byGender: {},
      };
      entry.byCategory[normalizeCategory(row._id.category)] = row.total;
      monthlyMap.set(month, entry);
    }

    for (const row of result?.monthlyGenders || []) {
      const month = row._id.month;
      const entry = monthlyMap.get(month) || {
        month,
        total: 0,
        byCategory: {},
        byGender: {},
      };
      entry.byGender[normalizeGender(row._id.gender)] = row.total;
      monthlyMap.set(month, entry);
    }

    return {
      totalRequests: result?.total?.[0]?.total || 0,
      reviewRequiredCount: result?.reviewRequired?.[0]?.total || 0,
      monthly: Array.from(monthlyMap.values()).sort((a, b) =>
        a.month.localeCompare(b.month),
      ),
      categoryBreakdown: Object.values(TherapyRequestCategory).map(
        (category) => ({
          category,
          total:
            result?.categoryBreakdown?.find(
              (row) => normalizeCategory(row._id) === category,
            )?.total || 0,
        }),
      ),
      genderBreakdown: Object.values(TherapyRequestClientGender).map(
        (gender) => ({
          gender,
          total:
            result?.genderBreakdown?.find(
              (row) => normalizeGender(row._id) === gender,
            )?.total || 0,
        }),
      ),
    };
  }

  private buildSummaryFromRequests(
    requests: SummaryInputRequest[],
  ): SummaryWithoutWeekly {
    const monthlyMap = new Map<
      string,
      {
        month: string;
        total: number;
        byCategory: Record<string, number>;
        byGender: Record<string, number>;
      }
    >();

    for (const request of requests) {
      const month = monthKey(request.createdAt);
      const category = normalizeCategory(request.requestCategory);
      const gender = normalizeGender(request.clientGender);
      if (!monthlyMap.has(month)) {
        monthlyMap.set(month, {
          month,
          total: 0,
          byCategory: {},
          byGender: {},
        });
      }

      const entry = monthlyMap.get(month);
      entry.total += 1;
      entry.byCategory[category] = (entry.byCategory[category] || 0) + 1;
      entry.byGender[gender] = (entry.byGender[gender] || 0) + 1;
    }

    return {
      totalRequests: requests.length,
      reviewRequiredCount: requests.filter((request) =>
        normalizeReviewRequired(request.analyticsReviewRequired),
      ).length,
      monthly: Array.from(monthlyMap.values()).sort((a, b) =>
        a.month.localeCompare(b.month),
      ),
      categoryBreakdown: Object.values(TherapyRequestCategory).map(
        (category) => ({
          category,
          total: requests.filter(
            (request) =>
              normalizeCategory(request.requestCategory) === category,
          ).length,
        }),
      ),
      genderBreakdown: Object.values(TherapyRequestClientGender).map(
        (gender) => ({
          gender,
          total: requests.filter(
            (request) => normalizeGender(request.clientGender) === gender,
          ).length,
        }),
      ),
    };
  }

  private buildRequestFilter(
    query: TherapyRequestAnalyticsQuery,
    options: { includeDateFilters?: boolean } = { includeDateFilters: true },
  ): QueryFilter<TherapyRequestDocument> {
    const filter: QueryFilter<TherapyRequestDocument> = {};

    if (options.includeDateFilters !== false) {
      const dateRange = this.parseDateRange(query);
      if (dateRange) {
        filter.createdAt = dateRange;
      }
    }

    const clientGender = query.clientGender as TherapyRequestClientGender;
    if (Object.values(TherapyRequestClientGender).includes(clientGender)) {
      filter.clientGender =
        clientGender === TherapyRequestClientGender.Unknown
          ? { $in: [TherapyRequestClientGender.Unknown, null] }
          : clientGender;
    }

    const requestCategory = query.requestCategory as TherapyRequestCategory;
    if (Object.values(TherapyRequestCategory).includes(requestCategory)) {
      filter.requestCategory =
        requestCategory === TherapyRequestCategory.Unknown
          ? { $in: [TherapyRequestCategory.Unknown, null] }
          : requestCategory;
    }

    const psychologist = validateObjectId(query.psychologist);
    if (psychologist) {
      filter.psychologist = new Types.ObjectId(psychologist);
    }

    const accepted = parseBoolean(query.accepted);
    if (typeof accepted === 'boolean') {
      filter.accepted = accepted;
    }

    const analyticsReviewRequired = parseBoolean(query.analyticsReviewRequired);
    if (typeof analyticsReviewRequired === 'boolean') {
      filter.analyticsReviewRequired = analyticsReviewRequired
        ? { $ne: false }
        : false;
    }

    return filter;
  }

  private parseDateRange(
    query: TherapyRequestAnalyticsQuery,
  ): DateRangeFilter | undefined {
    if (query.month && /^\d{4}-\d{2}$/.test(query.month)) {
      const [year, month] = query.month.split('-').map(Number);
      const from = new Date(Date.UTC(year, month - 1, 1));
      const to = new Date(Date.UTC(year, month, 1));
      return { $gte: from, $lt: to };
    }

    const range: { $gte?: Date; $lte?: Date } = {};
    if (query.startDate) {
      const start = new Date(query.startDate);
      if (!Number.isNaN(start.getTime())) {
        range.$gte = start;
      }
    }

    if (query.endDate) {
      const end = new Date(query.endDate);
      if (!Number.isNaN(end.getTime())) {
        end.setUTCHours(23, 59, 59, 999);
        range.$lte = end;
      }
    }

    return Object.keys(range).length ? range : undefined;
  }

  private async countUnlinkedSessions(query: TherapyRequestAnalyticsQuery) {
    const sessionFilter: QueryFilter<TherapySessionDocument> = {
      therapyRequest: { $exists: false },
    };
    const dateRange = this.parseDateRange(query);
    if (dateRange) {
      sessionFilter.dateTime = {};
      if (dateRange.$gte) {
        sessionFilter.dateTime.$gte = dateRange.$gte.getTime();
      }
      if (dateRange.$lte) {
        sessionFilter.dateTime.$lte = dateRange.$lte.getTime();
      }
      if (dateRange.$lt) {
        sessionFilter.dateTime.$lt = dateRange.$lt.getTime();
      }
    }

    return this.therapySessionModel.countDocuments(sessionFilter).exec();
  }
}
