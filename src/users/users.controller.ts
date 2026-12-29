import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Header,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { maySwitchRole, switchableRoles } from '@/auth/admin-role';
import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { AdminRoleAccess } from '@/roles/decorators/admin-role-access.decorator';
import { Throttle } from '@nestjs/throttler';
import {
  profileNameSchema,
  profilePasswordSchema,
} from './schemas/joi.profile.schema';
import { currentUserAlias } from '@/common/const/current-user-alias';
import {
  GetUser,
  GetUserContext,
} from '@/common/user-context/user-context.decorator';
import { UserContext } from '@/common/user-context/user-context.interface';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserResponseDto } from './dto/user-response.dto';
import { joiCreateUserSchema } from './schemas/joi.create-user.schema';
import { joiUpdateUserSchema } from './schemas/joi.update-user.schema';
import { UserDocument } from './schemas/user.schema';
import { UsersService } from './users.service';
import {
  transformUserToDto,
  transformUsersToDto,
} from './utils/user.transformer';

// Editors may set only these fields; everything else (roles, login,
// password, contacts holding the Telegram login identity, and any field added
// later) is admin-only unless added here on purpose.
const EDITOR_EDITABLE_USER_FIELDS = ['name', 'descr', 'timeZone'];
const PRIVILEGED_ROLES = [Role.Admin, Role.Editor];

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @Roles(Role.Admin, Role.Editor)
  async getAll(): Promise<Array<UserResponseDto>> {
    const users = await this.usersService.getAll();
    return transformUsersToDto(users);
  }

  @Get(currentUserAlias)
  @AdminRoleAccess(...switchableRoles)
  @Header('Cache-Control', 'private, no-store')
  getMe(@GetUser() user: UserDocument, @Req() request?: EnhancedRequest) {
    const profile = transformUserToDto(user);
    return maySwitchRole(request) ? { ...profile, switchableRoles } : profile;
  }

  @Patch('me')
  @AdminRoleAccess(...switchableRoles)
  async updateMe(
    @GetUserContext() actor: UserContext,
    @Body(new JoiValidationPipe(profileNameSchema)) data: { name: string },
    @Req() request?: EnhancedRequest,
  ) {
    const profile = transformUserToDto(
      await this.usersService.update(actor.userId, { name: data.name }),
    );
    if (request?.activeRole) profile.roles = [request.activeRole];
    return profile;
  }

  @Post('me/password')
  @AdminRoleAccess(...switchableRoles)
  @HttpCode(204)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async changePassword(
    @GetUserContext() actor: UserContext,
    @Body(new JoiValidationPipe(profilePasswordSchema))
    data: { currentPassword: string; newPassword: string },
  ) {
    if (actor.authMethod !== 'password')
      throw new ForbiddenException({ code: 'PASSWORD_SIGN_IN_REQUIRED' });
    await this.usersService.changeOwnPassword(
      actor.userId,
      actor.webCredentialVersion,
      data.currentPassword,
      data.newPassword,
    );
  }

  @Get(':id/password-setup')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  passwordSetup(@GetUserContext() actor: UserContext, @Param('id') id: string) {
    this.assertOtherAccount(actor, id);
    return this.usersService.passwordSetup(id);
  }

  private assertOtherAccount(actor: UserContext, id: string) {
    if (actor.userId.toLowerCase() === id.toLowerCase())
      throw new ForbiddenException({ code: 'SELF_RESET_FORBIDDEN' });
  }

  @Get(':id')
  @Roles(Role.Admin, Role.Editor)
  async getOne(@Param('id') id: string): Promise<UserResponseDto> {
    const user = await this.usersService.getById(id);
    return transformUserToDto(user);
  }

  @Post()
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.CREATED)
  async create(
    @GetUserContext() actor: UserContext,
    @Body(new JoiValidationPipe(joiCreateUserSchema)) createData: CreateUserDto,
  ): Promise<UserResponseDto> {
    await this.assertCanManageUser(actor, createData);
    const user = await this.usersService.create(createData);
    return transformUserToDto(user);
  }

  @Put(':id')
  @Roles(Role.Admin, Role.Editor)
  async update(
    @GetUserContext() actor: UserContext,
    @Param('id') id: string,
    @Body(new JoiValidationPipe(joiUpdateUserSchema)) updateData: UpdateUserDto,
  ): Promise<UserResponseDto> {
    await this.assertCanManageUser(actor, updateData, id);
    if (updateData.password !== undefined) this.assertOtherAccount(actor, id);
    const user = actor.roles.includes(Role.Admin)
      ? await this.usersService.update(id, updateData)
      : await this.usersService.update(id, updateData, true);
    return transformUserToDto(user);
  }

  @Roles(Role.Admin)
  @Delete(':id')
  remove(@Param('id') id: string): Promise<UserDocument | null> {
    return this.usersService.remove(id);
  }

  // Only admins manage privileges and credentials; editors may edit ordinary
  // profile fields of non-privileged users.
  private async assertCanManageUser(
    actor: UserContext | null,
    data: object,
    targetId?: string,
  ): Promise<void> {
    if (actor?.roles?.includes(Role.Admin)) {
      return;
    }

    if (
      Object.keys(data).some(
        (field) => !EDITOR_EDITABLE_USER_FIELDS.includes(field),
      )
    ) {
      throw new ForbiddenException();
    }

    if (targetId) {
      const target = await this.usersService.getById(targetId);
      if (target?.roles?.some((role) => PRIVILEGED_ROLES.includes(role))) {
        throw new ForbiddenException();
      }
    }
  }
}
