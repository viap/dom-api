import { AdminRoleAccess } from '@/roles/decorators/admin-role-access.decorator';
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@/auth/decorators/public.decorator';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { ApplicationsService } from './applications.service';
import { CreateApplicationDto } from './dto/create-application.dto';
import { CreatePublicApplicationDto } from './dto/create-public-application.dto';
import { UpdateApplicationDto } from './dto/update-application.dto';
import { applicationQuerySchema } from './schemas/joi.application-query.schema';
import { createApplicationSchema } from './schemas/joi.create-application.schema';
import { createPublicApplicationSchema } from './schemas/joi.create-public-application.schema';
import { updateApplicationSchema } from './schemas/joi.update-application.schema';
import { ApplicationQueryParams } from './types/query-params.interface';
import { ApiClient } from '@/api-clients/decorators/api-client.decorator';
import { GetUserContext } from '@/common/user-context/user-context.decorator';
import { UserContext } from '@/common/user-context/user-context.interface';
import { Response } from 'express';
import {
  LifecycleCommand,
  RestoreApplicationCommand,
  PurgeApplicationCommand,
} from '@/applications/dto/application-lifecycle.dto';
import {
  applicationTrashQuerySchema,
  trashApplicationSchema,
  restoreApplicationSchema,
  purgeApplicationSchema,
} from '@/applications/schemas/joi.application-lifecycle.schema';

@Controller('applications')
export class ApplicationsController {
  constructor(private readonly applicationsService: ApplicationsService) {}

  @Post()
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(new JoiValidationPipe(createApplicationSchema))
    createApplicationDto: CreateApplicationDto,
  ) {
    return this.applicationsService.create(createApplicationDto);
  }

  @Post('public')
  @Public()
  @ApiClient('WEB')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  createFromPublicWeb(
    @Body(new JoiValidationPipe(createPublicApplicationSchema))
    dto: CreatePublicApplicationDto,
  ) {
    return this.applicationsService.createFromPublicWeb(dto);
  }

  @AdminRoleAccess()
  @Get()
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.Admin, Role.Editor)
  findAll(
    @Query(new JoiValidationPipe(applicationQuerySchema))
    query: ApplicationQueryParams,
  ) {
    return this.applicationsService.findAll(query);
  }

  @AdminRoleAccess()
  @Get('inbox-count')
  @Roles(Role.Admin, Role.Editor)
  @Header('Cache-Control', 'private, no-store')
  async getInboxCount(): Promise<{ count: number }> {
    return { count: await this.applicationsService.countInbox() };
  }

  @AdminRoleAccess()
  @Get('capabilities')
  @Roles(Role.Admin, Role.Editor)
  @Header('Cache-Control', 'private, no-store')
  capabilities(@GetUserContext() actor: UserContext) {
    return this.applicationsService.capabilities(actor.roles);
  }

  @AdminRoleAccess()
  @Get('coordinator-candidates')
  @Roles(Role.Admin, Role.Editor)
  coordinatorCandidates() {
    return this.applicationsService.coordinatorCandidates();
  }

  @AdminRoleAccess()
  @Get('coordinator-labels')
  @Roles(Role.Admin, Role.Editor)
  coordinatorLabels() {
    return this.applicationsService.coordinatorLabels();
  }

  @AdminRoleAccess()
  @Get('psychologist-candidates')
  @Roles(Role.Admin, Role.Editor)
  psychologistCandidates() {
    return this.applicationsService.psychologistCandidates();
  }

  @Get('trash')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  findTrash(
    @GetUserContext() actor: UserContext,
    @Query(new JoiValidationPipe(applicationTrashQuerySchema))
    query: { limit?: number; offset?: number },
  ) {
    return this.applicationsService.findTrash(actor, query.limit, query.offset);
  }

  @Get('trash/:id')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  findTrashed(@Param('id') id: string, @GetUserContext() actor: UserContext) {
    return this.applicationsService.findTrashed(id, actor);
  }

  @Get(':id/removal-preview')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  removalPreview(
    @Param('id') id: string,
    @GetUserContext() actor: UserContext,
  ) {
    return this.applicationsService.removalPreview(id, actor);
  }

  @Post(':id/trash')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  async trash(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(trashApplicationSchema))
    command: LifecycleCommand,
    @GetUserContext() actor: UserContext,
    @Res({ passthrough: true }) response: Response,
  ) {
    const receipt = await this.applicationsService.lifecycleCommand(
      id,
      'trash',
      command,
      actor,
    );
    response.status(receipt.state === 'pending' ? 202 : 200);
    return receipt;
  }

  @Post(':id/restore')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  async restore(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(restoreApplicationSchema))
    command: RestoreApplicationCommand,
    @GetUserContext() actor: UserContext,
    @Res({ passthrough: true }) response: Response,
  ) {
    const receipt = await this.applicationsService.lifecycleCommand(
      id,
      'restore',
      command,
      actor,
    );
    response.status(receipt.state === 'pending' ? 202 : 200);
    return receipt;
  }

  @Post(':id/purge')
  @Roles(Role.Admin)
  @Header('Cache-Control', 'private, no-store')
  async purge(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(purgeApplicationSchema))
    command: PurgeApplicationCommand,
    @GetUserContext() actor: UserContext,
    @Res({ passthrough: true }) response: Response,
  ) {
    const receipt = await this.applicationsService.lifecycleCommand(
      id,
      'purge',
      command,
      actor,
    );
    response.status(receipt.state === 'pending' ? 202 : 200);
    return receipt;
  }

  @AdminRoleAccess()
  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.Admin, Role.Editor)
  findOne(@Param('id') id: string) {
    return this.applicationsService.findOne(id);
  }

  @AdminRoleAccess()
  @Get(':id/handoff-summary')
  @Roles(Role.Admin, Role.Editor)
  @Header('Cache-Control', 'private, no-store')
  handoffSummary(@Param('id') id: string) {
    return this.applicationsService.handoffSummary(id);
  }

  @AdminRoleAccess()
  @Patch(':id')
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.Admin, Role.Editor)
  update(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(updateApplicationSchema))
    updateApplicationDto: UpdateApplicationDto,
    @GetUserContext() actor: UserContext,
  ) {
    return this.applicationsService.update(
      id,
      updateApplicationDto,
      actor.userId,
    );
  }
}
