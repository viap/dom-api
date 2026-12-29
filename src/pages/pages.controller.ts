import { AdminRoleAccess } from '@/roles/decorators/admin-role-access.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@/auth/decorators/public.decorator';
import { bulkIdsSchema } from '@/common/schemas/joi.bulk-ids.schema';
import { BulkIdsRequest } from '@/common/types/bulk-resolve.types';
import { withRequestCancellation } from '@/common/utils/with-request-cancellation';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { CreatePageDto } from './dto/create-page.dto';
import { UpdatePageDto } from './dto/update-page.dto';
import { EntityCollectionPreviewInput, PagesService } from './pages.service';
import { createPageSchema } from './schemas/joi.create-page.schema';
import {
  pageDomainPageParamsSchema,
  pageDomainParamsSchema,
  pageGlobalPageParamsSchema,
} from './schemas/joi.page-domain.params.schema';
import { pageAdminDomainQuerySchema } from './schemas/joi.page-admin-domain-query.schema';
import { pageDomainQuerySchema } from './schemas/joi.page-domain-query.schema';
import { pageGlobalQuerySchema } from './schemas/joi.page-global-query.schema';
import { pageQuerySchema } from './schemas/joi.page-query.schema';
import { updatePageSchema } from './schemas/joi.update-page.schema';
import { entityCollectionPreviewSchema } from './schemas/joi.entity-collection-preview.schema';
import { PageQueryParams } from './types/query-params.interface';

@Controller('pages')
export class PagesController {
  constructor(private readonly pagesService: PagesService) {}

  @Get()
  @Public()
  async findAll(
    @Query(new JoiValidationPipe(pageQuerySchema))
    query: PageQueryParams,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findAll(query, signal),
    );
  }

  @AdminRoleAccess()
  @Get('admin/global')
  @Roles(Role.Admin, Role.Editor)
  findAllGlobal(
    @Query(new JoiValidationPipe(pageGlobalQuerySchema))
    query: {
      limit?: string;
      offset?: string;
    },
  ) {
    return this.pagesService.findAllGlobal(query);
  }

  @AdminRoleAccess()
  @Get('admin/all')
  @Roles(Role.Admin, Role.Editor)
  findAllAdmin(
    @Query(new JoiValidationPipe(pageGlobalQuerySchema))
    query: {
      limit?: string;
      offset?: string;
    },
  ) {
    return this.pagesService.findAllAdmin(query);
  }

  @AdminRoleAccess()
  @Get('admin/domain')
  @Roles(Role.Admin, Role.Editor)
  findAllByDomainIdAdmin(
    @Query(new JoiValidationPipe(pageAdminDomainQuerySchema))
    query: {
      domainId?: string;
      limit?: string;
      offset?: string;
    },
  ) {
    return this.pagesService.findAllByDomainIdAdmin(query);
  }

  @AdminRoleAccess()
  @Get('admin/:id')
  @Roles(Role.Admin, Role.Editor)
  findAdminOne(@Param('id') id: string) {
    return this.pagesService.findAdminOne(id);
  }

  @AdminRoleAccess()
  @Post('admin/bulk')
  @Roles(Role.Admin, Role.Editor)
  findManyAdmin(
    @Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest,
  ) {
    return this.pagesService.findManyAdminByIds(body.ids);
  }

  @AdminRoleAccess()
  @Post('admin/entity-collection/preview')
  @Roles(Role.Admin, Role.Editor)
  async previewEntityCollection(
    @Body(new JoiValidationPipe(entityCollectionPreviewSchema))
    body: EntityCollectionPreviewInput,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.previewEntityCollection(body, signal),
    );
  }

  @Get('domain/:domainSlug')
  @Public()
  async findAllByDomainSlug(
    @Param(new JoiValidationPipe(pageDomainParamsSchema))
    params: { domainSlug: string },
    @Query(new JoiValidationPipe(pageDomainQuerySchema))
    query: { limit?: string; offset?: string },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findAllByDomainSlug(params.domainSlug, query, signal),
    );
  }

  @Get('global/home')
  @Public()
  async findGlobalHomepage(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findGlobalHomepage(signal),
    );
  }

  @Get('global/:pageSlug')
  @Public()
  async findOneGlobalBySlug(
    @Param(new JoiValidationPipe(pageGlobalPageParamsSchema))
    params: {
      pageSlug: string;
    },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findOneGlobalBySlug(params.pageSlug, signal),
    );
  }

  @Get('public/:pageId/event-collection-snapshot')
  @Public()
  async getPublicEventCollectionSnapshot(
    @Param('pageId') pageId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.getPublicEventCollectionSnapshot(pageId, signal),
    );
  }

  @Get('domain/:domainSlug/home')
  @Public()
  async findDomainHomepage(
    @Param(new JoiValidationPipe(pageDomainParamsSchema))
    params: {
      domainSlug: string;
    },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findDomainHomepage(params.domainSlug, signal),
    );
  }

  @Get('domain/:domainSlug/:pageSlug')
  @Public()
  async findOneByDomainSlugAndPageSlug(
    @Param(new JoiValidationPipe(pageDomainPageParamsSchema))
    params: {
      domainSlug: string;
      pageSlug: string;
    },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findOneByDomainSlugAndPageSlug(
        params.domainSlug,
        params.pageSlug,
        signal,
      ),
    );
  }

  @Get(':id([0-9a-fA-F]{24})')
  @Public()
  async findOne(
    @Param('id') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findOne(id, signal),
    );
  }

  @Post('bulk')
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  async findMany(
    @Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return withRequestCancellation(request, response, (signal) =>
      this.pagesService.findManyByIds(body.ids, signal),
    );
  }

  @AdminRoleAccess()
  @Post()
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(new JoiValidationPipe(createPageSchema))
    createPageDto: CreatePageDto,
  ) {
    return this.pagesService.create(createPageDto);
  }

  @AdminRoleAccess()
  @Patch(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  update(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(updatePageSchema))
    updatePageDto: UpdatePageDto,
  ) {
    return this.pagesService.update(id, updatePageDto);
  }

  @AdminRoleAccess()
  @Delete(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string) {
    return this.pagesService.remove(id);
  }
}
