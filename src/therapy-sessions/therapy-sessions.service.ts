import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Error as MongooseError, Model, Types } from 'mongoose';
import { SessionAdmission } from '@/psychologists/session-admission';
import {
  isLegacyCourseSchema,
  requirePreparedCourseSchema,
} from '@/psychologists/course-runtime';
import { Price } from '@/common/schemas/price.schema';
import groupBy from '@/common/utils/group-by';
import {
  sanitizeDateRange,
  validateObjectId,
} from '@/common/utils/mongo-sanitizer';
import {
  CourseRecords,
  courseWriteConcern,
  idCollation,
  conflict,
  refs,
  rawId,
  oid,
  sessionPersonFilter,
} from '@/psychologists/course-records';
import { Currencies } from '@/psychologists/enums/currencies.enum';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import {
  TherapyRequest,
  TherapyRequestDocument,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { UsersService } from '@/users/users.service';
import { CreateTherapySessionDto } from './dto/create-therapy-session.dto';
import { TherapySessionsControllerStatistic } from './dto/therapy-sessions-statistic.dto';
import { UpdateTherapySessionDto } from './dto/update-therapy-session.dto';
import {
  TherapySession,
  TherapySessionDocument,
} from './schemas/therapy-session.schema';

const submodels = [
  'psychologist',
  'client',
  'therapyRequest',
  {
    path: 'psychologist',
    select: 'user currency sessionDurations education isInTheClub',
    populate: {
      path: 'user',
      model: 'User',
    },
  },
];

const oneDay = 1000 * 60 * 60 * 24;

type StoredTherapySession = Omit<
  TherapySession,
  'psychologist' | 'client' | 'therapyRequest'
> & {
  psychologist: Types.ObjectId | string;
  client: Types.ObjectId | string;
  therapyRequest?: Types.ObjectId | string;
};

function hasOwn(object: object, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, field);
}

function sessionHistoryDate(value: unknown): number | null {
  const time = value instanceof Date ? value.getTime() : value;
  if (typeof time !== 'number') return null;

  const millis = new Date(time).getTime();
  return Number.isFinite(millis) ? millis : null;
}

@Injectable()
export class TherapySessionsService {
  constructor(
    @InjectModel(TherapySession.name)
    private therapySessionModel: Model<
      StoredTherapySession,
      object,
      object,
      object,
      TherapySessionDocument
    >,
    @InjectModel(TherapyRequest.name)
    private therapyRequestModel: Model<TherapyRequestDocument>,
    private psychologistsService: PsychologistsService,
    private usersService: UsersService,
  ) {}

  async getAll(
    from?: number,
    to?: number,
  ): Promise<Array<TherapySessionDocument>> {
    const sanitizedDates = sanitizeDateRange(from, to);
    if (sanitizedDates.from && sanitizedDates.to) {
      return this.therapySessionModel
        .find({
          $and: [
            { dateTime: { $gte: sanitizedDates.from } },
            { dateTime: { $lte: sanitizedDates.to } },
          ],
        })
        .populate(submodels)
        .exec();
    } else {
      return this.therapySessionModel.find().populate(submodels).exec();
    }
  }

  async getById(id: string): Promise<TherapySessionDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }
    return this.therapySessionModel
      .findById(validId)
      .populate(submodels)
      .exec();
  }

  async getHistorySession(id: string) {
    const session = await this.getById(id);
    if (!session) return null;

    return {
      ...session.toJSON(),
      // An unstored timestamp can be defaulted to the current time on read.
      dateTime: session.$isDefault('dateTime')
        ? null
        : sessionHistoryDate(session.dateTime),
    };
  }

  async getStatisticForPeriod(
    from: number,
    to: number,
    psychologistId?: string,
  ): Promise<Array<TherapySessionsControllerStatistic>> {
    const sessionIndex = (session: TherapySession) =>
      `${session.psychologist._id}-${session.client._id}`;

    const calcPrices = (prices: Array<Price>) => {
      const aggregatedPrices: Partial<Record<Currencies, number>> =
        prices.reduce((acc, cur) => {
          if (acc[cur.currency]) {
            acc[cur.currency] = acc[cur.currency] + cur.value;
          } else {
            acc[cur.currency] = cur.value;
          }
          return acc;
        }, {});

      return Object.entries(aggregatedPrices).map(([currency, price]) => {
        return {
          currency,
          value: price,
        } as Price;
      });
    };

    const sessions = psychologistId
      ? await this.getAllForPsychologist(psychologistId, from, to)
      : await this.getAll(from, to);

    const sessionNumbers: { [key: string]: number } = {};

    const groupedSessions = Object.values(
      groupBy(sessions, (session) => sessionIndex(session)),
    );

    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      sessionNumbers[sessionIndex(session)] =
        await this.therapySessionModel.countDocuments({
          $and: [
            { psychologist: session.psychologist._id },
            { client: session.client._id },
          ],
        });
    }

    return groupedSessions.map((sessionGroup) => {
      const session = sessionGroup[sessionGroup.length - 1];
      return {
        psychologist: session.psychologist,
        client: session.client,
        from: new Date(from).toLocaleDateString('ru'),
        to: new Date(to).toLocaleDateString('ru'),
        price: calcPrices(sessionGroup.map((s) => s.price)),
        commission: calcPrices(sessionGroup.map((s) => s.commission)),
        countForPeriod: sessionGroup.length,
        countAll: sessionNumbers[sessionIndex(session)] || 0,
      } as TherapySessionsControllerStatistic;
    });
  }

  async getAllForPsychologist(
    psychologistId: string,
    from?: number,
    to?: number,
  ): Promise<Array<TherapySessionDocument>> {
    try {
      const validId = validateObjectId(psychologistId);
      if (!validId) {
        return [];
      }

      const sanitizedDates = sanitizeDateRange(from, to);
      if (sanitizedDates.from && sanitizedDates.to) {
        return await this.therapySessionModel
          .find({
            $and: [
              { psychologist: validId },
              { dateTime: { $gte: sanitizedDates.from } },
              { dateTime: { $lte: sanitizedDates.to } },
            ],
          })
          .populate(submodels)
          .exec();
      } else {
        return await this.therapySessionModel
          .find({ psychologist: validId })
          .populate(submodels)
          .exec();
      }
    } catch {
      return [];
    }
  }

  async getAllForPsychologistAndClient(
    psychologistId: string,
    clientId: string,
  ): Promise<Array<TherapySessionDocument>> {
    try {
      const validPsychologistId = validateObjectId(psychologistId);
      const validClientId = validateObjectId(clientId);

      if (!validPsychologistId || !validClientId) {
        return [];
      }

      return await this.therapySessionModel
        .find({ psychologist: validPsychologistId, client: validClientId })
        .populate(submodels)
        .exec();
    } catch {
      return [];
    }
  }

  async getHistoryForPsychologistAndClient(
    psychologistId: string,
    clientId: string,
  ) {
    const owner = rawId(psychologistId);
    const client = rawId(clientId);
    if (!owner || !client) return [];

    const sessions = await new CourseRecords(
      this.therapySessionModel.db.db,
    ).sessions
      .find(sessionPersonFilter(owner, client), {
        projection: { dateTime: 1 },
        collation: idCollation,
      })
      .toArray();
    return sessions
      .map(({ _id, dateTime }) => ({
        _id: String(_id),
        dateTime: sessionHistoryDate(dateTime),
      }))
      .sort(
        (a, b) =>
          (b.dateTime ?? -Infinity) - (a.dateTime ?? -Infinity) ||
          a._id.localeCompare(b._id),
      );
  }

  async create(
    createData: CreateTherapySessionDto,
  ): Promise<TherapySessionDocument> {
    const psychologist = await this.psychologistsService.getById(
      createData.psychologist,
    );

    if (!psychologist) throw new BadRequestException('Invalid psychologist');
    return this.createFor(String(psychologist._id), createData);
  }

  async createFor(
    psychologistId: string,
    createData: CreateTherapySessionDto,
  ): Promise<TherapySessionDocument> {
    const client = await this.usersService.getById(createData.client);
    if (!client) throw new BadRequestException('Invalid client');
    if (isLegacyCourseSchema()) {
      if (createData.clientEntryId) requirePreparedCourseSchema();
      return this.therapySessionModel.create({
        ...createData,
        dateTime: createData.dateTime ?? Date.now(),
        psychologist: psychologistId,
        client: client._id,
        therapyRequest: await this.legacyRequestLink(
          psychologistId,
          String(client._id),
          createData.therapyRequest,
        ),
      });
    }
    const pin = new SessionAdmission(
      new CourseRecords(this.therapyRequestModel.db.db),
      psychologistId,
      createData.client,
    );
    let inserting = false;
    try {
      const course = await this.admit(
        psychologistId,
        createData.client,
        createData.clientEntryId,
        createData.therapyRequest,
        pin,
      );
      inserting = true;
      const data = {
        ...createData,
        _id: pin.id,
        dateTime: createData.dateTime ?? Date.now(),
        psychologist: psychologistId,
        client: client._id,
        ...course,
      };
      const session = course.therapyRequest
        ? await this.therapySessionModel.create(data)
        : (
            await this.therapySessionModel.create([data], courseWriteConcern)
          )[0];
      try {
        await pin.release();
      } catch {
        Logger.warn(
          {
            code: 'SESSION_MARKER_RELEASE_UNCONFIRMED',
            sessionId: pin.id.toHexString(),
          },
          TherapySessionsService.name,
        );
      }
      return session;
    } catch (error) {
      if (!inserting || error instanceof MongooseError.ValidationError)
        await pin.release();
      else await pin.releaseIfSaved();
      throw error;
    }
  }

  private async admit(
    owner: string,
    user: string,
    entryId?: string,
    requestId?: string,
    pin?: SessionAdmission,
  ) {
    const profile = await this.psychologistsService.getById(owner, false);
    const records = new CourseRecords(this.therapyRequestModel.db.db);
    const pending = await records.pendingFor(rawId(owner), rawId(user));
    if (
      pending &&
      ((!entryId && !requestId) ||
        rawId(pending.acceptance.entryId) === rawId(entryId) ||
        rawId(pending._id) === rawId(requestId))
    )
      conflict('ACCEPTANCE_PENDING', owner);
    const roster = (profile?.clients ?? []).filter(
      (e) => rawId(e.user) === rawId(user),
    );
    const matches = roster.filter(
      (e) =>
        (!entryId || rawId(e.clientEntryId) === rawId(entryId)) &&
        (!requestId || rawId(e.therapyRequest) === rawId(requestId)),
    );
    if (!matches.length && requestId) {
      const requested = await records.requests.findOne(
        { _id: oid(requestId) },
        { projection: { acceptancePending: 1 } },
      );
      if (requested?.acceptancePending) conflict('ACCEPTANCE_PENDING', owner);
    }
    if (matches.length !== 1)
      conflict(matches.length ? 'ENTRY_AMBIGUOUS' : 'COURSE_MISMATCH', owner);
    const selected = matches[0];
    const resolved = await records.entries(
      'clientEntryId',
      rawId(selected.clientEntryId) || conflict('ENTRY_ID_INVALID', owner),
    );
    const entry = resolved.find(
      (row) => rawId(row.owner) === rawId(owner),
    )?.entry;
    if (
      !entry ||
      rawId(entry.user) !== rawId(user) ||
      rawId(entry.therapyRequest) !== rawId(selected.therapyRequest)
    )
      conflict('COURSE_MISMATCH', owner);
    const unfinished = await records.pendingFor(rawId(owner), rawId(user));
    if (
      unfinished &&
      ((!entryId && !requestId) ||
        rawId(unfinished.acceptance.entryId) === rawId(entry.clientEntryId))
    )
      conflict('ACCEPTANCE_PENDING', owner);
    if ((await records.checkEntry(rawId(owner), entry, owner)).archived)
      conflict('COURSE_ARCHIVED', owner);
    // This read is the admission boundary. Recheck the authoritative document:
    // a manual archive changes the array element, a paired archive its request.
    const linked = rawId(entry.therapyRequest);
    if (!linked && pin) await pin.register(rawId(entry.clientEntryId));
    const stillOpen = linked
      ? await records.requests.findOne(
          {
            _id: oid(linked),
            psychologist: { $in: refs(owner) },
            clientEntryId: { $in: refs(rawId(entry.clientEntryId)) },
            accepted: true,
            acceptancePending: { $ne: true },
            status: { $ne: 'archived' },
          },
          { projection: { _id: 1 }, collation: idCollation },
        )
      : await records.profiles.findOne(
          {
            _id: oid(owner),
            clients: {
              $elemMatch: {
                clientEntryId: entry.clientEntryId,
                user: entry.user,
                therapyRequest: null,
                status: { $ne: 'archived' },
              },
            },
          },
          { projection: { _id: 1 }, collation: idCollation },
        );
    if (!stillOpen) conflict('COURSE_ARCHIVED', owner);
    return {
      clientEntryId: rawId(entry.clientEntryId),
      therapyRequest: linked ?? undefined,
    };
  }

  async update(
    id: string,
    updateData: UpdateTherapySessionDto,
  ): Promise<TherapySessionDocument> {
    if (!validateObjectId(id)) return null;
    if (isLegacyCourseSchema()) {
      if (hasOwn(updateData, 'clientEntryId')) requirePreparedCourseSchema();
      const current = await this.getById(id);
      if (!current) return null;
      const patch = { ...updateData };
      if (patch.therapyRequest) {
        patch.therapyRequest = await this.legacyRequestLink(
          rawId(current.psychologist?._id),
          rawId(current.client?._id),
          patch.therapyRequest,
        );
      }
      await this.therapySessionModel.findByIdAndUpdate(id, patch);
      return this.getById(id);
    }
    const records = new CourseRecords(this.therapyRequestModel.db.db);
    const current = await records.sessions.findOne({ _id: oid(id) });
    if (!current) return null;
    const request = rawId(current.therapyRequest),
      entry = rawId(current.clientEntryId);
    const nextRequest = hasOwn(updateData, 'therapyRequest')
      ? rawId(updateData.therapyRequest)
      : request;
    if (
      hasOwn(updateData, 'clientEntryId') &&
      rawId(updateData.clientEntryId) !== entry
    )
      conflict('SESSION_RELINK', id);
    if (
      entry &&
      (hasOwn(updateData, 'clientEntryId') ||
        hasOwn(updateData, 'therapyRequest'))
    ) {
      const links = await records.entries('clientEntryId', entry);
      const linked = links[0]?.entry;
      if (
        links.length !== 1 ||
        rawId(links[0].owner) !== rawId(current.psychologist) ||
        rawId(linked.user) !== rawId(current.client) ||
        (hasOwn(updateData, 'therapyRequest') &&
          nextRequest !== rawId(linked.therapyRequest))
      )
        conflict('SESSION_RELINK', id);
    }
    if (nextRequest !== request) {
      if (entry || nextRequest || !request) conflict('SESSION_RELINK', id);
      await this.admit(
        rawId(current.psychologist),
        rawId(current.client),
        undefined,
        request,
      );
    }
    const patch = { ...updateData };
    delete patch.clientEntryId;
    if (hasOwn(patch, 'therapyRequest') && nextRequest === request)
      delete patch.therapyRequest;
    if (Object.keys(patch).length) {
      const saved = await records.sessions.updateOne(
        {
          _id: current._id,
          clientEntryId: current.clientEntryId ?? null,
          therapyRequest: current.therapyRequest ?? null,
        },
        { $set: { ...patch, updatedAt: new Date() } },
      );
      if (!saved.matchedCount) conflict('SESSION_RELINK', id);
    }
    return this.getById(id);
  }

  private async legacyRequestLink(
    owner: string,
    user: string,
    requestId?: string,
  ) {
    const profile = await this.psychologistsService.getById(owner, false);
    const matches = new Set(
      (profile?.clients ?? [])
        .filter((entry) => rawId(entry.user) === user)
        .map((entry) => rawId(entry.therapyRequest))
        .filter(Boolean),
    );
    const inferred = matches.size === 1 ? [...matches][0] : undefined;
    if (!requestId) return inferred;
    const request = await this.therapyRequestModel.findById(requestId).exec();
    if (
      !request ||
      (request.psychologist && rawId(request.psychologist) !== owner) ||
      (rawId(request.user) !== user && inferred !== rawId(requestId))
    ) {
      throw new BadRequestException('Invalid therapy request link');
    }
    return requestId;
  }

  async remove(id: string): Promise<boolean> {
    const therapySession = await this.getById(id);
    if (
      therapySession &&
      Date.now() - therapySession.createdAt.getTime() < oneDay * 7
    ) {
      const result = await therapySession.deleteOne();
      return result.deletedCount === 1;
    }

    return false;
  }

  // NOTICE: start onece to set dateTime values for all sessions
  async migration_addDateTime() {
    await this.therapySessionModel
      .updateMany({}, { $unset: { date: 1 } })
      .exec();

    return true;
  }
}
