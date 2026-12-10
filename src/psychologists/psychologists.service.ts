import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SocialNetworks } from '@/common/enums/social-networks.enum';
import { addItems } from '@/common/utils/add-items';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { removeItems } from '@/common/utils/remove-item';
import { Role } from '@/roles/enums/roles.enum';
import { CourseArchive, CourseActor, courseVersion } from './course-archive';
import { deletionGuard, hasSavedSession } from './session-admission';
import { CourseOpening, manualDigest } from './course-opening';
import {
  CourseRecords,
  conflict,
  idCollation,
  oid,
  rawId,
  refs,
  sessionPersonFilter,
} from './course-records';
import {
  isLegacyCourseSchema,
  requirePreparedCourseSchema,
  withLegacyRosterWrite,
} from './course-runtime';
import { TherapyRequestDocument } from '@/therapy-requests/schemas/therapy-request.schema';
import { UsersService } from '@/users/users.service';
import { CreateNewClientDto } from './dto/create-new-client.dto';
import { CreatePsychologistDto } from './dto/create-psychologist.dto';
import { EditMyClientDto } from './dto/edit-my-client.dto';
import { UpdatePsychologistDto } from './dto/update-psychologist.dto';
import {
  Psychologist,
  PsychologistDocument,
} from './schemas/psychologist.schema';

const directoryProfileFields =
  'user currency sessionDurations education isInTheClub __v';
const directoryUserFields = 'name';

const submodels = ['user', 'clients.user', 'clients.therapyRequest'];

@Injectable()
export class PsychologistsService {
  constructor(
    @InjectModel(Psychologist.name)
    private psychologistModel: Model<Psychologist>,
    private userService: UsersService,
  ) {}

  // Directory responses never include clients: they carry client contacts and
  // therapy request texts. Clients are served only via /psychologists/me/clients.
  async getAll(): Promise<Array<PsychologistDocument>> {
    const psychologists = await this.psychologistModel
      .find()
      .select(directoryProfileFields)
      .populate({
        path: 'user',
        select: directoryUserFields,
        // users without the psychologist role are not populated (null)
        match: { roles: Role.Psychologist },
      })
      .exec();

    return psychologists.filter((psychologist) => !!psychologist.user);
  }

  async getDirectoryEntry(id: string): Promise<PsychologistDocument | null> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }

    const psychologist = await this.psychologistModel
      .findById(validId)
      .select(directoryProfileFields)
      .populate({
        path: 'user',
        select: directoryUserFields,
        match: { roles: Role.Psychologist },
      })
      .exec();

    // Same rule as the list: profiles of users without the role are hidden.
    return psychologist?.user ? psychologist : null;
  }

  async getProfileByUserId(
    userId: string,
  ): Promise<PsychologistDocument | null> {
    return this.psychologistModel
      .findOne({ user: userId })
      .select(directoryProfileFields)
      .populate('user')
      .exec();
  }

  async getById(
    id: string,
    populated = true,
  ): Promise<PsychologistDocument | null> {
    if (!validateObjectId(String(id))) return null;
    return this.psychologistModel
      .findById(id)
      .populate(populated ? submodels : undefined)
      .exec();
  }

  async getByUserId(userId: string): Promise<PsychologistDocument | null> {
    return this.psychologistModel
      .findOne({ user: userId })
      .populate(submodels)
      .exec();
  }

  async getClients(psychologistId: string, archived = false) {
    if (!validateObjectId(String(psychologistId))) return [];
    if (isLegacyCourseSchema()) {
      if (archived) return [];
      const profile = await this.getById(psychologistId);
      return profile?.clients.filter((client) => client.user) ?? [];
    }
    const profile = await this.psychologistModel
      .findById(psychologistId)
      .exec();
    if (!profile) return [];
    const rawCards = profile.clients.map((e) => ({
      id: rawId(e.clientEntryId),
      request: rawId(e.therapyRequest),
      hasRequest: e.therapyRequest != null,
    }));
    const counts = await this.records().listLinkCounts(
      rawCards.map((c) => c.request),
      rawCards.map((c) => c.id),
    );
    await profile.populate(submodels);
    const pending = await this.records()
      .requests.find(
        { 'acceptance.owner': String(profile._id), acceptancePending: true },
        { projection: { 'acceptance.entryId': 1 } },
      )
      .toArray();
    const reserved = new Set(pending.map((r) => r.acceptance.entryId));
    return profile.toObject().clients.flatMap((client, index) => {
      if (
        !client.user ||
        ((client.therapyRequest || client).status === 'archived') !== archived
      )
        return [];
      const pending = reserved.has(rawId(client.clientEntryId));
      const request = client.therapyRequest,
        raw = rawCards[index];
      const broken =
        counts.entryCase(raw.id, !raw.hasRequest) ??
        (raw.hasRequest && !request
          ? 'REQUEST_MISSING'
          : request && !pending
          ? counts.requestCase(
              raw.request,
              rawId(request.clientEntryId),
              psychologistId,
              request.accepted,
            )
          : null);
      return [
        {
          ...client,
          ...(broken ? { caseCode: broken } : {}),
          transitionedAt: (request || client).transitionedAt ?? null,
          status: archived ? 'archived' : 'active',
          acceptancePending: pending,
          expectedVersion:
            pending || broken || !client.clientEntryId
              ? undefined
              : courseVersion(
                  request ? 'pair' : 'manual',
                  psychologistId,
                  rawId(request?._id),
                  rawId(client.clientEntryId),
                  request ? request.courseRevision : client.revision,
                ),
          allowedActions: pending
            ? ['continueAcceptance']
            : broken
            ? []
            : [archived ? 'restore' : 'archive'],
        },
      ];
    });
  }

  archive() {
    requirePreparedCourseSchema();
    return new CourseArchive(this.records());
  }

  async clientDetail(owner: string, entryId: string, actor: CourseActor) {
    requirePreparedCourseSchema();
    if (!rawId(entryId)) throw new NotFoundException();
    const profile = await this.psychologistModel
      .findById(owner)
      .populate(submodels)
      .exec();
    const card = profile
      ?.toObject()
      .clients.find((c) => rawId(c.clientEntryId) === rawId(entryId));
    if (!card) throw new NotFoundException();
    const user = rawId(card.user?._id);
    const records = this.records();
    const person = user && sessionPersonFilter(owner, user);
    let detail;
    try {
      detail = await this.archive().detail({ owner, entryId }, actor);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      const code = (error.getResponse() as { code: string }).code;
      return {
        ...card,
        status:
          (card.therapyRequest || card).status === 'archived'
            ? 'archived'
            : 'active',
        caseCode: code,
        acceptancePending: code === 'ACCEPTANCE_PENDING',
        allowedActions:
          code === 'ACCEPTANCE_PENDING' ? ['continueAcceptance'] : [],
        ...(person && {
          personSessionCount: await records.sessions.countDocuments(person, {
            collation: idCollation,
          }),
        }),
      };
    }
    if (!person) throw new NotFoundException();
    const filters: Record<string, unknown>[] = [
      { clientEntryId: { $in: refs(entryId) } },
    ];
    if (detail.therapyRequestId)
      filters.push({
        clientEntryId: null,
        therapyRequest: { $in: refs(detail.therapyRequestId) },
      });
    const [sessions, totals, personSessionCount] = await Promise.all([
      records.sessions
        .find(
          { ...person, $or: filters },
          {
            projection: {
              dateTime: 1,
              duration: 1,
              price: 1,
              commission: 1,
              descr: 1,
              clientEntryId: 1,
              therapyRequest: 1,
            },
          },
        )
        .sort({ dateTime: 1, _id: 1 })
        .toArray(),
      records.sessions
        .aggregate<{ minutes: number }>([
          { $match: person },
          { $group: { _id: null, minutes: { $sum: '$duration' } } },
        ])
        .toArray(),
      records.sessions.countDocuments(person, { collation: idCollation }),
    ]);
    return {
      ...card,
      ...detail,
      sessions,
      personSessionCount,
      personHours: (totals[0]?.minutes ?? 0) / 60,
    };
  }

  async create(
    createData: CreatePsychologistDto,
  ): Promise<PsychologistDocument> {
    const psychologist = await this.psychologistModel
      .findOne({ user: createData.userId })
      .populate(submodels)
      .exec();

    const user = await this.userService.getById(createData.userId);

    if (!user) {
      throw new Error('User is not found');
    }

    if (psychologist) {
      if (!user.roles.includes(Role.Psychologist)) {
        user.roles = addItems<Role>(user.roles, [Role.Psychologist]);
        await user.save();
      }
      return psychologist;
    }

    const newPsychologist = await this.psychologistModel.create({
      user: user._id,
    });

    user.roles = addItems<Role>(user.roles, [Role.Psychologist]);
    await user.save();

    return newPsychologist.populate(submodels);
  }

  async update(
    id: string,
    updateData: UpdatePsychologistDto,
  ): Promise<PsychologistDocument> {
    await this.psychologistModel.findByIdAndUpdate(id, updateData);
    return this.getById(id);
  }

  private records() {
    return new CourseRecords(this.psychologistModel.db.db);
  }

  async addClientFromUser(
    psychologistId: string,
    userId: string,
    request?: TherapyRequestDocument,
  ): Promise<boolean> {
    if (
      !validateObjectId(psychologistId) ||
      !(await this.userService.getById(userId))
    )
      return false;
    if (isLegacyCourseSchema())
      return this.addLegacyClient(psychologistId, userId, '', request, true);
    return new CourseOpening(this.records(), psychologistId, userId).addManual(
      '',
      true,
    );
  }

  async addNewClient(
    psychologistId: string,
    newClient: CreateNewClientDto,
    request?: TherapyRequestDocument,
  ): Promise<boolean> {
    if (!(await this.getById(psychologistId, false))) return false;
    const contacts = (newClient.contacts ?? []).map(
      ({ network, username, hidden }) => ({ network, username, hidden }),
    );
    const username = contacts.find(
      (c) => c.network === SocialNetworks.Telegram,
    )?.username;
    const existing =
      username && (await this.userService.getByTelegramUserName(username));
    if (isLegacyCourseSchema()) {
      if (newClient.operationId) requirePreparedCourseSchema();
      const user =
        existing ||
        (await this.userService.create({
          name: newClient.name,
          contacts: contacts.length ? contacts : undefined,
        }));
      return this.addLegacyClient(
        psychologistId,
        String(user._id),
        newClient.descr || user.descr || '',
        request,
        false,
      );
    }
    const signature = manualDigest([
      newClient.name,
      newClient.descr ?? '',
      contacts,
    ]);
    const key = manualDigest([
      rawId(psychologistId),
      newClient.operationId ?? signature,
    ]);
    // A stable command identity reserves a new account ID. It never attaches to
    // an existing account merely because the command produced the same hash.
    const reserved = manualDigest(['manual-account', key]).slice(0, 24);
    const userId = existing ? String(existing._id) : reserved;
    const records = this.records();
    const provision =
      userId !== reserved
        ? undefined
        : async () => {
            const prior = await records.users.findOne(
              { _id: oid(reserved) },
              { projection: { manualCreationKey: 1 } },
            );
            if (prior) {
              if (prior.manualCreationKey !== key)
                conflict('IDENTITY_UNCONFIRMED', psychologistId);
              return;
            }
            try {
              await this.userService.create(
                {
                  name: newClient.name,
                  contacts: contacts.length ? contacts : undefined,
                },
                { id: reserved, key },
              );
            } catch (error) {
              if (
                !(await records.users.findOne({
                  _id: oid(reserved),
                  manualCreationKey: key,
                }))
              )
                throw error;
            }
          };
    return new CourseOpening(records, psychologistId, userId).addManual(
      newClient.descr || existing?.descr || '',
      false,
      { key, signature, explicit: !!newClient.operationId, provision },
    );
  }

  private async addLegacyClient(
    owner: string,
    user: string,
    descr: string,
    request: TherapyRequestDocument | undefined,
    uniqueUser: boolean,
  ) {
    return withLegacyRosterWrite(async () => {
      const records = this.records();
      const filter = { _id: oid(owner) };
      const profile = await records.profiles.findOne(filter, {
        projection: { user: 1 },
      });
      if (
        !(await records.ownerExists(profile)) ||
        !(await records.users.findOne(
          { _id: oid(user) },
          { projection: { _id: 1 } },
        ))
      )
        return false;
      const result = await records.profiles.updateOne(
        uniqueUser
          ? { ...filter, 'clients.user': { $nin: refs(user) } }
          : filter,
        {
          $push: {
            clients: {
              user: oid(user),
              descr,
              ...(request ? { therapyRequest: request._id } : {}),
            },
          },
        },
      );
      return !!(
        result.matchedCount ||
        (uniqueUser &&
          (await records.profiles.findOne(filter, { projection: { _id: 1 } })))
      );
    });
  }

  private async mutateClient(
    owner: string,
    user: string,
    edit?: EditMyClientDto,
    entryId?: string,
  ) {
    if (!validateObjectId(user))
      throw new BadRequestException('Invalid user id');
    const records = this.records();
    const opening = new CourseOpening(records, String(owner), user);
    const profile = await opening.profile();
    if (!profile) return false;
    if (!(await records.ownerExists(profile)))
      conflict('OWNER_USER_MISSING', String(owner));
    await opening.assertAvailable(profile, String(owner));
    const matching = opening
      .entries(profile)
      .filter((row) => !entryId || rawId(row.clientEntryId) === rawId(entryId));
    if (!matching.length) return false;
    if (matching.length !== 1) conflict('ENTRY_AMBIGUOUS', String(owner));
    const [entry] = matching;
    {
      const { archived, state } = await records.checkEntry(
        String(owner),
        entry,
        String(owner),
      );
      if (archived || (!edit && state === 'pair'))
        conflict('COURSE_PROTECTED', String(owner));
    }
    const protection = edit
      ? {}
      : deletionGuard(profile, rawId(entry.clientEntryId));
    if (!edit && (await hasSavedSession(records, opening.owner, [entry])))
      conflict('COURSE_PROTECTED', owner);
    const condition = {
      ...protection,
      ...opening.guard(opening.generation(profile)),
      clients: profile.clients,
    };
    const change = edit
      ? {
          $set: {
            ['clients.' + profile.clients.indexOf(entry) + '.descr']:
              edit.descr,
          },
        }
      : {
          $pull: {
            clients: {
              clientEntryId: entry.clientEntryId,
            },
          },
        };
    const result = await records.profiles.updateOne(condition, {
      ...change,
      $inc: { [opening.versionPath]: 1 },
    });
    if (!result.matchedCount) conflict('CHOICE_STALE', String(owner));
    return true;
  }
  async mutateEntry(owner: string, entryId: string, edit?: EditMyClientDto) {
    requirePreparedCourseSchema();
    if (!rawId(entryId)) throw new NotFoundException();
    const rows = await this.records().entries('clientEntryId', entryId);
    const row = rows.find((r) => rawId(r.owner) === rawId(owner));
    if (!row) throw new NotFoundException();
    return this.mutateClient(owner, rawId(row.entry.user), edit, entryId);
  }
  async deleteClient(owner: string, user: string) {
    if (isLegacyCourseSchema()) {
      if (!validateObjectId(user))
        throw new BadRequestException('Invalid user id');
      const records = this.records();
      const profile = { _id: oid(String(owner)) };
      const matching = { user: { $in: refs(rawId(user)) } };
      const linked = {
        $elemMatch: { ...matching, therapyRequest: { $ne: null } },
      };
      const result = await records.profiles.updateOne(
        { ...profile, clients: { $not: linked } },
        { $pull: { clients: matching } },
        { collation: idCollation },
      );
      if (
        !result.matchedCount &&
        (await records.profiles.findOne(
          { ...profile, clients: linked },
          { projection: { _id: 1 }, collation: idCollation },
        ))
      )
        conflict('COURSE_PROTECTED', user);
      return result.modifiedCount > 0;
    }
    return this.mutateClient(owner, user);
  }
  async editPsychologistClient(
    owner: string,
    user: string,
    edit: EditMyClientDto,
  ) {
    if (isLegacyCourseSchema()) {
      if (!validateObjectId(user))
        throw new BadRequestException('Invalid user id');
      await this.records().profiles.updateOne(
        { _id: oid(String(owner)) },
        { $set: { 'clients.$[entry].descr': edit.descr } },
        { arrayFilters: [{ 'entry.user': { $in: refs(user) } }] },
      );
      return true;
    }
    return this.mutateClient(owner, user, edit);
  }

  async delete(id: string): Promise<boolean> {
    if (!validateObjectId(id)) return false;
    const legacy = isLegacyCourseSchema();
    const records = this.records();
    if (
      await records.requests.findOne(
        legacy
          ? { psychologist: { $in: refs(rawId(id)) } }
          : { 'acceptance.owner': rawId(id), acceptancePending: true },
        {
          projection: { _id: 1 },
          ...(legacy ? { collation: idCollation } : {}),
        },
      )
    )
      conflict('COURSE_PROTECTED', id);
    const current = await records.profiles.findOne({ _id: oid(id) });
    if (!current) return false;
    const guard = deletionGuard(current);
    const cards = current.clients ?? [];
    if (
      !Array.isArray(cards) ||
      cards.some(
        (card) =>
          !card ||
          (!legacy && !rawId(card.clientEntryId)) ||
          !rawId(card.user) ||
          card.therapyRequest != null ||
          card.status === 'archived' ||
          (card.history != null &&
            (!Array.isArray(card.history) || card.history.length)),
      ) ||
      (await hasSavedSession(records, id, cards))
    )
      conflict('COURSE_PROTECTED', id);
    const profile = await records.profiles.findOneAndDelete({
      _id: oid(id),
      user: current.user,
      ...guard,
      clients: current.clients ?? null,
      $or: [{ courseLocks: null }, { courseLocks: {} }],
    });
    if (!profile.value) {
      if (
        await records.profiles.findOne(
          { _id: oid(id) },
          { projection: { _id: 1 } },
        )
      )
        conflict('COURSE_PROTECTED', id);
      return false;
    }
    const user = await this.userService.getById(rawId(profile.value.user));
    if (user) {
      user.roles = removeItems<Role>(user.roles, [Role.Psychologist]);
      await user.save();
    }
    return true;
  }
}
