import { TherapyReminderError } from '@/therapy-requests/enums/therapy-request-reminder-error.enum';
import {
  AssignmentSelection,
  LinkedManagementCommand,
  assertAssignmentAuthority,
  isBotActor,
} from '@/therapy-requests/therapy-request-assignment';
import {
  assignmentSelectionSchema,
  linkedManagementSchema,
  decisionSchema,
  attentionQuerySchema,
  reminderCardSchema,
} from '@/therapy-requests/schemas/joi.therapy-request-assignment.schema';
import type { Response } from 'express';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Res,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ArchiveCommand, CourseActor } from '@/psychologists/course-archive';
import {
  archiveSchema,
  restoreSchema,
} from '@/psychologists/schemas/joi.course-transition.schema';
import { currentUserAlias } from '@/common/const/current-user-alias';
import { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { TherapyRequestQueryParams } from '@/common/types/therapy-request-params.types';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { AcceptTherapyRequestDto } from './dto/accept-therapy-request.dto';
import { acceptTherapyRequestSchema } from './schemas/joi.accept-therapy-request.schema';
import { CreateTherapyRequestDto } from './dto/create-therapy-request.dto';
import { UpdateTherapyRequestDto } from './dto/update-therapy-request.dto';
import { joiCreateTherapyRequestSchema } from './schemas/joi.create-therapy-request.schema';
import { joiUpdateTherapyRequestSchema } from './schemas/joi.update-therapy-request.schema';
import { TherapyRequestsGuard } from './therapy-requests.guard';
import { TherapyRequestsService } from './therapy-requests.service';
import { LinkedRequestSelection } from '@/applications/application-handoff.service';
import {
  linkedMutationSchema,
  linkedSelectionSchema,
} from './schemas/joi.linked-therapy-request.schema';

@Controller('therapy-requests')
@Roles(Role.Admin, Role.Editor, Role.Psychologist)
@UseGuards(TherapyRequestsGuard)
export class TherapyRequestsController {
  constructor(private therapyRequestService: TherapyRequestsService) {}

  @Get()
  @Roles(Role.Admin, Role.Editor)
  async getAll(
    @Request() request: EnhancedRequest,
    @Res({ passthrough: true }) response: Response,
    @Query() params?: TherapyRequestQueryParams,
  ) {
    return this.list(request, response, params);
  }

  @Get('queues/attention')
  @Roles(Role.Admin, Role.Editor)
  @Header('Cache-Control', 'private, no-store')
  async attention(
    @Request() request: EnhancedRequest,
    @Res({ passthrough: true }) response: Response,
    @Query(new JoiValidationPipe(attentionQuerySchema))
    query: { search?: string; limit: number; offset: number },
  ) {
    const result = await this.therapyRequestService.attention(
      this.actor(request),
      query,
    );
    response.setHeader('X-Total-Count', String(result.total));
    return result.rows;
  }

  @Get('reminders/:therapyRequestId')
  @Header('Cache-Control', 'private, no-store')
  reminderCard(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') id: string,
    @Query(new JoiValidationPipe(reminderCardSchema))
    query: { route: 'p' | 'm'; assignmentRevision: number },
  ) {
    return this.therapyRequestService.reminderCard(
      id,
      this.actor(request),
      query,
    );
  }

  @Post(':therapyRequestId/manage')
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(200)
  manage(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') id: string,
    @Body(new JoiValidationPipe(linkedManagementSchema))
    command: LinkedManagementCommand,
  ) {
    return this.therapyRequestService.manageLinked(
      id,
      this.actor(request),
      command,
    );
  }

  @Post(':therapyRequestId/waiting-for-client')
  @Roles(Role.Psychologist)
  @HttpCode(200)
  waiting(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') id: string,
    @Body(new JoiValidationPipe(assignmentSelectionSchema))
    selection: AssignmentSelection,
  ) {
    if (!isBotActor(request.userContext)) throw new ForbiddenException();
    assertAssignmentAuthority(this.actor(request), selection, 'waiting');
    return this.therapyRequestService.markWaiting(
      id,
      this.actor(request),
      selection,
    );
  }

  @Get(':therapyRequestId')
  @Header('Cache-Control', 'private, no-store')
  getOne(
    @Param('therapyRequestId') therapyRequestId: string,
    @Request() request: EnhancedRequest,
  ) {
    return this.therapyRequestService.detail(
      therapyRequestId,
      this.actor(request),
    );
  }

  @Get('linked/:linkedRequestId')
  @Roles(Role.Psychologist)
  @Header('Cache-Control', 'private, no-store')
  linkedDetail(
    @Param('linkedRequestId') id: string,
    @Request() request: EnhancedRequest,
    @Query(new JoiValidationPipe(linkedSelectionSchema))
    selection: LinkedRequestSelection,
  ) {
    return this.therapyRequestService.linkedDetail(
      id,
      this.actor(request),
      selection,
    );
  }

  @Post('linked/:linkedRequestId')
  @Roles(Role.Psychologist)
  @HttpCode(200)
  linkedMutation(
    @Param('linkedRequestId') id: string,
    @Request() request: EnhancedRequest,
    @Body(new JoiValidationPipe(linkedMutationSchema))
    command: LinkedRequestSelection &
      AcceptTherapyRequestDto & {
        action: 'accept' | 'decline' | 'redirect' | 'waiting';
        target?: string;
        choice?: AcceptTherapyRequestDto;
      },
  ) {
    return this.therapyRequestService.linkedMutation(
      id,
      this.actor(request),
      command,
    );
  }

  @Get('/psychologist/:psychologistId')
  getAllForPsychologist(
    @Request() request: EnhancedRequest,
    @Param('psychologistId') psychologistId: string,
    @Res({ passthrough: true }) response: Response,
    @Query() params?: TherapyRequestQueryParams,
  ) {
    const owner =
      psychologistId === currentUserAlias
        ? request.psychologistContext?.id
        : psychologistId;
    if (!owner) {
      response.setHeader('X-Total-Count', '0');
      return [];
    }
    return this.list(request, response, params, owner);
  }

  private async list(
    request: EnhancedRequest,
    response: Response,
    params?: TherapyRequestQueryParams,
    owner?: string,
  ) {
    let accepted: boolean | undefined;
    try {
      accepted =
        params?.accepted != null
          ? !!JSON.parse(params.accepted.toString())
          : undefined;
    } catch {
      accepted = undefined;
    }
    const rows = await this.therapyRequestService.list(
      this.actor(request),
      params?.status === 'archived',
      { accepted },
      owner,
    );
    response.setHeader('X-Total-Count', String(rows.length));
    return rows;
  }

  private actor(req: EnhancedRequest): CourseActor {
    return { ...req.userContext, owner: req.psychologistContext?.id };
  }

  @Post(':therapyRequestId/archive')
  @HttpCode(200)
  async archive(
    @Request() req: EnhancedRequest,
    @Param('therapyRequestId') requestId: string,
    @Body(new JoiValidationPipe(archiveSchema)) dto: ArchiveCommand,
  ) {
    await this.therapyRequestService.assertCourseHandoffTransition(requestId);
    return this.therapyRequestService
      .archive()
      .transition({ requestId }, this.actor(req), 'archive', dto);
  }
  @Post(':therapyRequestId/restore')
  @HttpCode(200)
  async restore(
    @Request() req: EnhancedRequest,
    @Param('therapyRequestId') requestId: string,
    @Body(new JoiValidationPipe(restoreSchema))
    dto: Pick<ArchiveCommand, 'expectedVersion'> & {
      operationId?: string;
      targetOwner?: string | null;
    },
  ) {
    return this.therapyRequestService.restore(requestId, this.actor(req), dto);
  }

  @Post()
  @Roles(Role.Admin, Role.Editor)
  create(
    @Request() request: EnhancedRequest,
    @Body(new JoiValidationPipe(joiCreateTherapyRequestSchema))
    createData: CreateTherapyRequestDto,
  ) {
    return this.therapyRequestService.create(
      createData,
      request.userContext.userId,
    );
  }

  @Post(':therapyRequestId/accept')
  acceptRequest(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') therapyRequestId: string,
    @Body(new JoiValidationPipe(acceptTherapyRequestSchema))
    choice?: AcceptTherapyRequestDto,
  ) {
    this.checkDecision(request, choice, 'accept');
    return this.therapyRequestService.acceptRequest(
      therapyRequestId,
      this.ownPsychologistId(request),
      choice,
    );
  }

  @Post(':therapyRequestId/reject')
  rejectRequest(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') therapyRequestId: string,
    @Body(new JoiValidationPipe(decisionSchema))
    selection?: AssignmentSelection,
  ) {
    this.checkDecision(request, selection, 'reject');
    return this.therapyRequestService.rejectRequest(
      therapyRequestId,
      this.actor(request),
      this.ownPsychologistId(request),
      selection?.context ? selection : undefined,
    );
  }

  @Put(':therapyRequestId')
  update(
    @Request() request: EnhancedRequest,
    @Param('therapyRequestId') therapyRequestId: string,
    @Body(new JoiValidationPipe(joiUpdateTherapyRequestSchema))
    updateData: UpdateTherapyRequestDto,
  ) {
    if (updateData.psychologist)
      this.checkDecision(request, updateData, 'transfer');
    if (!this.canManageAll(request)) {
      if (
        Object.keys(updateData).some(
          (field) =>
            ![
              'psychologist',
              'expectedAssignmentRevision',
              'expectedCourseVersion',
              'expectedOwner',
              'context',
            ].includes(field),
        )
      ) {
        throw new ForbiddenException();
      }
      if (!updateData.psychologist) {
        throw new BadRequestException('psychologist is required');
      }
    }

    return this.therapyRequestService.update(
      therapyRequestId,
      updateData,
      this.ownPsychologistId(request),
    );
  }

  @Delete(':therapyRequestId')
  @Roles(Role.Admin, Role.Editor)
  remove(
    @Param('therapyRequestId') therapyRequestId: string,
    @Request() request: EnhancedRequest,
  ) {
    if (
      isBotActor(request.userContext) &&
      !request.userContext.roles.includes(Role.Admin)
    )
      throw new ForbiddenException();
    return this.therapyRequestService.remove(
      therapyRequestId,
      this.actor(request),
    );
  }

  // A psychologist's writes are conditional on still owning the request, so
  // they cannot race a concurrent transfer; admins and editors act on anyone's.
  // undefined means "any request" and is returned only to admins and editors;
  // anyone else without a psychologist profile is refused here as well as in
  // the guard.
  private checkDecision(
    request: EnhancedRequest,
    command: AcceptTherapyRequestDto,
    action: string,
  ) {
    if (!isBotActor(request.userContext)) return;
    if (command?.continuation && action === 'accept') {
      if (
        !request.userContext.roles.includes(Role.Psychologist) ||
        request.psychologistContext?.id !== command.continuation.owner
      )
        throw new ForbiddenException();
      return;
    }
    assertAssignmentAuthority(
      this.actor(request),
      command as AssignmentSelection,
      action,
    );
    if (
      !command ||
      !Object.prototype.hasOwnProperty.call(
        command,
        'expectedAssignmentRevision',
      )
    )
      throw new BadRequestException({
        code: TherapyReminderError.SelectionRequired,
      });
  }

  private ownPsychologistId(request: EnhancedRequest): string | undefined {
    if (this.canManageAll(request)) {
      return undefined;
    }
    if (!request.psychologistContext?.id) {
      throw new ForbiddenException();
    }
    return request.psychologistContext.id;
  }

  private canManageAll(request: EnhancedRequest): boolean {
    const roles = request.userContext?.roles || [];
    return roles.includes(Role.Admin) || roles.includes(Role.Editor);
  }
}
