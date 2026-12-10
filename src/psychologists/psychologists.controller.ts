import type { Response } from 'express';
import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Res,
  Query,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Request,
  UsePipes,
} from '@nestjs/common';
import { currentUserAlias } from '@/common/const/current-user-alias';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { CreateNewClientDto } from './dto/create-new-client.dto';
import { CreatePsychologistDto } from './dto/create-psychologist.dto';
import { EditMyClientDto } from './dto/edit-my-client.dto';
import { UpdatePsychologistDto } from './dto/update-psychologist.dto';
import { PsychologistsService } from './psychologists.service';
import { ArchiveCommand } from './course-archive';
import {
  archiveSchema,
  restoreSchema,
} from './schemas/joi.course-transition.schema';
import { joiCreateNewClientSchema } from './schemas/joi.create-new-client.schema';
import { joiCreatePsychologistSchema } from './schemas/joi.create-psychologist.schema';
import { joiEditMyClientSchema } from './schemas/joi.edit-my-client.schema';
import { joiUpdatePsychologistSchema } from './schemas/joi.update-psychologist.schema';
import { PsychologistDocument } from './schemas/psychologist.schema';

// TODO: create a psychologist guard
@Controller('psychologists')
export class PsychologistsController {
  constructor(private readonly psychologistService: PsychologistsService) {}

  @Get()
  @Roles(Role.Admin, Role.Editor, Role.Psychologist)
  async getAll(): Promise<Array<PsychologistDocument>> {
    return this.psychologistService.getAll();
  }

  @Get(currentUserAlias)
  @Roles(Role.Psychologist)
  getMe(@Request() request: EnhancedRequest): Promise<PsychologistDocument> {
    if (request.userContext) {
      return this.psychologistService.getProfileByUserId(
        request.userContext.userId,
      );
    }
  }

  @Get(currentUserAlias + '/clients')
  @Roles(Role.Psychologist)
  async getClients(
    @Request() request: EnhancedRequest,
    @Res({ passthrough: true }) response: Response,
    @Query('status') status?: string,
  ) {
    const profile = await this.getMe(request);
    const rows = profile
      ? await this.psychologistService.getClients(
          String(profile._id),
          status === 'archived',
        )
      : [];
    response.setHeader('X-Total-Count', String(rows.length));
    return rows;
  }

  private async personal(req: EnhancedRequest) {
    const profile = await this.getMe(req);
    if (!profile) throw new ForbiddenException();
    return { ...req.userContext, owner: String(profile._id) };
  }

  @Get('me/clients/:entryId')
  @Header('Cache-Control', 'private, no-store')
  @Roles(Role.Psychologist)
  async detail(
    @Request() req: EnhancedRequest,
    @Param('entryId') entryId: string,
  ) {
    const actor = await this.personal(req);
    return this.psychologistService.clientDetail(actor.owner, entryId, actor);
  }

  @Post('me/clients/:entryId/archive')
  @HttpCode(200)
  @Roles(Role.Psychologist)
  async archive(
    @Request() req: EnhancedRequest,
    @Param('entryId') entryId: string,
    @Body(new JoiValidationPipe(archiveSchema)) dto: ArchiveCommand,
  ) {
    const actor = await this.personal(req);
    return this.psychologistService
      .archive()
      .transition({ owner: actor.owner, entryId }, actor, 'archive', dto);
  }

  @Post('me/clients/:entryId/restore')
  @HttpCode(200)
  @Roles(Role.Psychologist)
  async restore(
    @Request() req: EnhancedRequest,
    @Param('entryId') entryId: string,
    @Body(new JoiValidationPipe(restoreSchema))
    dto: Pick<ArchiveCommand, 'expectedVersion'>,
  ) {
    const actor = await this.personal(req);
    return this.psychologistService
      .archive()
      .transition({ owner: actor.owner, entryId }, actor, 'restore', dto);
  }

  @Put('me/clients/:entryId')
  @Roles(Role.Psychologist)
  async editEntry(
    @Request() req: EnhancedRequest,
    @Param('entryId') entryId: string,
    @Body(new JoiValidationPipe(joiEditMyClientSchema)) dto: EditMyClientDto,
  ) {
    return this.psychologistService.mutateEntry(
      (await this.personal(req)).owner,
      entryId,
      dto,
    );
  }

  @Delete('me/clients/:entryId')
  @Roles(Role.Psychologist)
  async deleteEntry(
    @Request() req: EnhancedRequest,
    @Param('entryId') entryId: string,
  ) {
    return this.psychologistService.mutateEntry(
      (await this.personal(req)).owner,
      entryId,
    );
  }

  @Get(':id')
  @Roles(Role.Admin, Role.Editor, Role.Psychologist)
  async getOne(@Param('id') id: string): Promise<PsychologistDocument> {
    return this.psychologistService.getDirectoryEntry(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UsePipes(new JoiValidationPipe(joiCreatePsychologistSchema))
  @Roles(Role.Admin, Role.Editor)
  async create(
    @Body() createData: CreatePsychologistDto,
  ): Promise<PsychologistDocument> {
    return this.psychologistService.create(createData);
  }

  @Post(currentUserAlias + '/add-new-client')
  @Roles(Role.Psychologist)
  async addMyNewClient(
    @Request() request: EnhancedRequest,
    @Body(new JoiValidationPipe(joiCreateNewClientSchema))
    clientData: CreateNewClientDto,
  ): Promise<boolean> {
    const psychologist = await this.getMe(request);
    if (psychologist) {
      return this.psychologistService.addNewClient(
        psychologist._id.toString(),
        clientData,
      );
    }
  }

  @Put(currentUserAlias + '/edit-client/:userId')
  @Roles(Role.Admin, Role.Editor, Role.Psychologist)
  async editMyClient(
    @Request() request: EnhancedRequest,
    @Param('userId') userId: string,
    @Body(new JoiValidationPipe(joiEditMyClientSchema))
    clientData: EditMyClientDto,
  ): Promise<boolean> {
    const psychologist = await this.getMe(request);
    if (psychologist) {
      return this.psychologistService.editPsychologistClient(
        psychologist._id.toString(),
        userId,
        clientData,
      );
    }
  }

  @Post(':id/add-client/:clientId')
  @Roles(Role.Admin, Role.Editor)
  async addClient(
    @Param('id') id: string,
    @Param('clientId') clientId: string,
  ): Promise<boolean> {
    return this.psychologistService.addClientFromUser(id, clientId);
  }

  @Put(':id')
  @Roles(Role.Admin, Role.Editor)
  async update(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(joiUpdatePsychologistSchema))
    updateData: UpdatePsychologistDto,
  ): Promise<PsychologistDocument> {
    return this.psychologistService.update(id, updateData);
  }

  @Delete(currentUserAlias + '/delete-client/:userId')
  @Roles(Role.Admin, Role.Psychologist)
  async deleteClient(
    @Request() request: EnhancedRequest,
    @Param('userId') userId: string,
  ): Promise<boolean> {
    const psychologist = await this.getMe(request);
    if (psychologist) {
      return this.psychologistService.deleteClient(
        String(psychologist._id),
        userId,
      );
    }
    return false;
  }

  @Delete(':userId')
  @Roles(Role.Admin)
  async delete(@Param('userId') userId: string): Promise<boolean> {
    return this.psychologistService.delete(userId);
  }
}
