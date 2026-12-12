import { TelegramUserDto } from '@/auth/dto/telegram.dto';
import {
  sanitizeObject,
  validateObjectId,
  validateRoles,
} from '@/common/utils/mongo-sanitizer';
import { escapeRegExp } from '@/common/utils/escape-regexp';
import { normalizeLogin } from '@/common/utils/normalize-login';
import {
  isLegacyCourseSchema,
  withLegacyRosterWrite,
} from '@/psychologists/course-runtime';
import { Role } from '@/roles/enums/roles.enum';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { QueryFilter, Model, Types } from 'mongoose';
import { AuthUserDto } from '../auth/dto/auth-user.dto';
import { SocialNetworks } from '../common/enums/social-networks.enum';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { User, UserDocument } from './schemas/user.schema';

type MongoDuplicateLoginError = {
  code: number;
  keyPattern?: {
    login?: unknown;
  };
};

export type UserRoleIdentityProjection = {
  _id: Types.ObjectId;
  name: string;
  roles: Array<Role>;
  telegramId?: string;
};

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);
  private readonly saltRounds = 12;

  constructor(@InjectModel(User.name) private userModel: Model<User>) {}

  private async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, this.saltRounds);
  }

  private async comparePassword(
    password: string,
    hashedPassword: string,
  ): Promise<boolean> {
    return bcrypt.compare(password, hashedPassword);
  }

  async getAll(): Promise<Array<UserDocument>> {
    return this.userModel.find().exec();
  }

  async getAllByRole(role: Role): Promise<Array<UserDocument>> {
    // Validate role enum to prevent injection
    const validRoles = validateRoles([role]);
    if (validRoles.length === 0) {
      return [];
    }
    return this.userModel.find({ roles: { $in: validRoles } }).exec();
  }

  async getByRolesOrIds(
    roles: Array<Role>,
    ids: Array<string> = [],
  ): Promise<Array<UserRoleIdentityProjection>> {
    const validRoles = validateRoles(roles);
    const validIds = [
      ...new Set(
        ids
          .map((id) => validateObjectId(id))
          .filter((id): id is string => !!id),
      ),
    ];
    const filters: Array<QueryFilter<User>> = [];

    if (validRoles.length > 0) {
      filters.push({ roles: { $in: validRoles } });
    }
    if (validIds.length > 0) {
      filters.push({ _id: { $in: validIds } });
    }
    if (filters.length === 0) {
      return [];
    }

    const query = filters.length === 1 ? filters[0] : { $or: filters };
    return (await this.userModel
      .find(query)
      .select('_id name roles telegramId')
      .lean()
      .exec()) as Array<UserRoleIdentityProjection>;
  }

  async getById(id: string): Promise<UserDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }
    return this.userModel.findById(validId).exec();
  }

  async getRolesByIds(
    ids: Array<string>,
  ): Promise<Array<{ _id: unknown; roles: Array<Role> }>> {
    return this.userModel
      .find({ _id: { $in: ids } })
      .select('roles')
      .lean()
      .exec();
  }

  async getByTelegramId(telegramId: string): Promise<UserDocument> {
    const sanitizedTelegramId = sanitizeObject(telegramId);
    if (
      !sanitizedTelegramId ||
      typeof sanitizedTelegramId !== 'string' ||
      sanitizedTelegramId.length > 50
    ) {
      return null;
    }
    // telegramId is the login identity: set only by Telegram login, never by
    // profile edits, unique in the database.
    const owner = await this.userModel
      .findOne({ telegramId: sanitizedTelegramId })
      .exec();
    if (owner) {
      return owner;
    }

    // Accounts created before telegramId existed are found by their Telegram
    // contact (id and network on the same contact). If several share it, the
    // oldest wins, as before. The account then claims telegramId, so later
    // edits to contacts no longer change who logs in.
    const users = await this.userModel
      .find({
        contacts: {
          $elemMatch: {
            id: sanitizedTelegramId,
            network: SocialNetworks.Telegram,
          },
        },
      })
      .sort({ _id: 1 })
      .limit(2)
      .exec();

    if (users.length > 1) {
      // ObjectIds only, so the duplicates can be found and merged.
      this.logger.warn(
        JSON.stringify({
          event: 'auth.telegram.ambiguous_account',
          userIds: users.map((user) => user._id.toString()),
        }),
      );
    }

    const legacyUser = users[0];
    if (!legacyUser) {
      return null;
    }

    try {
      await this.userModel
        .updateOne(
          { _id: legacyUser._id, telegramId: { $exists: false } },
          { $set: { telegramId: sanitizedTelegramId } },
        )
        .exec();
    } catch (error) {
      // A concurrent login claimed it first; that account owns the id now.
      this.logger.warn(
        JSON.stringify({
          event: 'auth.telegram.claim_failed',
          userId: legacyUser._id.toString(),
        }),
      );
      return this.userModel.findOne({ telegramId: sanitizedTelegramId }).exec();
    }

    return legacyUser;
  }

  async findTelegramLoginOwnerId(telegramId: string): Promise<string | null> {
    const normalizedTelegramId = telegramId?.trim();
    if (!/^\d{1,20}$/.test(normalizedTelegramId)) {
      return null;
    }

    const owner = await this.userModel
      .findOne({ telegramId: normalizedTelegramId })
      .select('_id')
      .lean()
      .exec();

    return owner?._id?.toString() || null;
  }

  async getByLogin(login: string): Promise<UserDocument> {
    const sanitizedLogin = sanitizeObject(login);
    if (!sanitizedLogin || typeof sanitizedLogin !== 'string') {
      return null;
    }
    const normalizedLogin = normalizeLogin(sanitizedLogin);
    if (!normalizedLogin) {
      return null;
    }
    return this.userModel.findOne({ login: normalizedLogin }).exec();
  }

  async getByAuthUser(authUser: AuthUserDto): Promise<UserDocument> {
    const sanitizedAuthUser = sanitizeObject(authUser);
    const normalizedLogin = normalizeLogin(sanitizedAuthUser.login);
    const password = sanitizedAuthUser.password;

    if (!normalizedLogin || typeof password !== 'string') {
      return null;
    }

    let user = await this.userModel
      .findOne({ login: normalizedLogin })
      .select('+password')
      .exec();

    // Fallback: find by Telegram username (case-insensitive) if no login match
    if (!user) {
      user = await this.userModel
        .findOne({
          'contacts.username': {
            $regex: new RegExp(`^${escapeRegExp(normalizedLogin)}$`, 'i'),
          },
          'contacts.network': SocialNetworks.Telegram,
        })
        .select('+password')
        .exec();
    }

    if (!user || !user.password) {
      return null;
    }

    const isPasswordValid = await this.comparePassword(password, user.password);
    if (!isPasswordValid) {
      return null;
    }

    // Auto-assign login from Telegram username if not yet set, only after the
    // password is verified. validateUniqueLogin throws ConflictException (409).
    if (!user.login) {
      await this.validateUniqueLogin(normalizedLogin);
      await this.userModel.findByIdAndUpdate(user._id, {
        login: normalizedLogin,
      });
      user.login = normalizedLogin;
    }

    return user;
  }

  async getByTelegramUserName(telegramUserName: string): Promise<UserDocument> {
    const sanitizedTelegramUserName = sanitizeObject(telegramUserName);
    if (
      !sanitizedTelegramUserName ||
      typeof sanitizedTelegramUserName !== 'string' ||
      sanitizedTelegramUserName.length > 50
    ) {
      return null;
    }
    return await this.userModel
      .findOne({
        contacts: {
          $elemMatch: {
            username: sanitizedTelegramUserName,
            network: SocialNetworks.Telegram,
          },
        },
      })
      .exec();
  }

  private async validateUniqueLogin(
    login: string,
    excludeUserId?: string,
  ): Promise<void> {
    if (!login) {
      return;
    }

    const existingUser = await this.getByLogin(login);
    if (
      existingUser &&
      (!excludeUserId || existingUser._id.toString() !== excludeUserId)
    ) {
      throw new ConflictException('User with this login already exists');
    }
  }

  private isMongoDuplicateLoginError(
    error: unknown,
  ): error is MongoDuplicateLoginError {
    if (!error || typeof error !== 'object') {
      return false;
    }

    if (!('code' in error) || !('keyPattern' in error)) {
      return false;
    }

    const mongoError = error as MongoDuplicateLoginError;
    return mongoError.code === 11000 && !!mongoError.keyPattern?.login;
  }

  async create(
    createData: CreateUserDto,
    manual?: { id: string; key: string },
  ): Promise<UserDocument> {
    const userData = { ...createData };
    if (userData.login) {
      userData.login = normalizeLogin(userData.login);
    }

    // Validate unique login before creation
    await this.validateUniqueLogin(userData.login);

    if (userData.password) {
      userData.password = await this.hashPassword(userData.password);
    }

    try {
      return await this.userModel.create({
        ...userData,
        ...(manual
          ? {
              _id: new Types.ObjectId(manual.id),
              manualCreationKey: manual.key,
            }
          : {}),
      });
    } catch (error) {
      if (this.isMongoDuplicateLoginError(error)) {
        throw new ConflictException('User with this login already exists');
      }
      throw error;
    }
  }

  async createFromTelegram(telegram: TelegramUserDto): Promise<UserDocument> {
    const name = [telegram.last_name, telegram.first_name]
      .filter((value) => !!value)
      .join(' ');

    return this.userModel.create({
      name: name || telegram.username,
      telegramId: telegram.id,
      roles: [Role.User],
      contacts: [
        {
          network: SocialNetworks.Telegram,
          id: telegram.id,
          username: telegram.username,
        },
      ],
    });
  }

  async update(id: string, updateData: UpdateUserDto): Promise<UserDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      return null;
    }

    const userData = { ...updateData };
    if (userData.login) {
      userData.login = normalizeLogin(userData.login);
    }

    // Validate unique login before update (excluding current user)
    if (userData.login) {
      await this.validateUniqueLogin(userData.login, validId);
    }

    if (userData.password) {
      userData.password = await this.hashPassword(userData.password);
    }

    // NOTICE: add notification about roles update - ?
    // const { roles = [] } = updateData;
    // const user = await this.userModel.findById(id).exec();

    // if (user && roles.length) {
    //   const addedRoles: Array<Role> = roles.filter((role) => {
    //     return !user.roles.includes(role) && Object.values(Role).includes(role);
    //   });

    //   const removedRoles: Array<Role> = user.roles.filter((role) => {
    //     return roles.length ? !roles.includes(role) : false;
    //   });

    //   // if(addedRoles.length){
    //   //   await this.notificationService.create({
    //   //     type: NotificationTypes.TRANSFER_THERAPY_REQUEST,
    //   //     roles: [Role.Psychologist],
    //   //     recipients: [psychologist.user._id.toString()],
    //   //   });
    //   // }
    // }

    try {
      await this.userModel.findByIdAndUpdate(validId, userData, { new: true });
      return this.getById(validId);
    } catch (error) {
      if (this.isMongoDuplicateLoginError(error)) {
        throw new ConflictException('User with this login already exists');
      }
      throw error;
    }
  }

  async remove(id: string): Promise<UserDocument | null> {
    const validId = validateObjectId(id)?.toLowerCase();
    if (!validId) {
      return null;
    }
    return isLegacyCourseSchema()
      ? withLegacyRosterWrite(() => this.removeWithCourseChecks(validId))
      : this.removeWithCourseChecks(validId);
  }

  private async removeWithCourseChecks(validId: string) {
    const account = await this.userModel
      .findById(validId)
      .select('+courseUseVersion');
    if (!account) return null;
    const pending = await this.userModel.db
      .collection('therapyrequests')
      .findOne(
        {
          $or: [
            {
              acceptancePending: true,
              $or: [
                { 'acceptance.userId': validId },
                { 'acceptance.ownerUserId': validId },
              ],
            },
            {
              accepted: { $ne: true },
              $or: [
                { 'legacyHandoffAcceptance.userId': validId },
                { 'legacyHandoffAcceptance.ownerUserId': validId },
              ],
            },
          ],
        },
        { projection: { _id: 1 } },
      );
    const accountRefs = [validId, new Types.ObjectId(validId)];
    const course = await this.userModel.db.collection('psychologists').findOne(
      {
        $or: [
          { ['manualIntents.' + validId + '.client']: validId },
          {
            user: { $in: accountRefs },
            manualIntents: { $type: 'object', $nin: [{}] },
          },
          { 'clients.user': { $in: accountRefs } },
          { user: { $in: accountRefs }, 'clients.0': { $exists: true } },
        ],
      },
      { projection: { _id: 1 }, collation: { locale: 'en', strength: 2 } },
    );
    if (pending || course)
      throw new ConflictException({
        statusCode: 409,
        code: 'COURSE_PROTECTED',
        targetId: validId,
      });
    const deleted = await this.userModel.findOneAndDelete(
      { _id: validId, courseUseVersion: account.courseUseVersion ?? null },
      { includeResultMetadata: false },
    );
    if (!deleted)
      throw new ConflictException({
        statusCode: 409,
        code: 'COURSE_PROTECTED',
        targetId: validId,
      });
    return deleted;
  }
}
