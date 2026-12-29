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
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@/auth/decorators/public.decorator';
import { bulkIdsSchema } from '@/common/schemas/joi.bulk-ids.schema';
import { BulkIdsRequest } from '@/common/types/bulk-resolve.types';
import { JoiValidationPipe } from '@/joi/joi.pipe';
import { Roles } from '@/roles/decorators/role.docorator';
import { Role } from '@/roles/enums/roles.enum';
import { CreatePartnerDto } from './dto/create-partner.dto';
import { UpdatePartnerDto } from './dto/update-partner.dto';
import { PartnersService } from './partners.service';
import { createPartnerSchema } from './schemas/joi.create-partner.schema';
import { partnerQuerySchema } from './schemas/joi.partner-query.schema';
import { partnerSlugParamsSchema } from './schemas/joi.partner-slug.params.schema';
import { updatePartnerSchema } from './schemas/joi.update-partner.schema';
import { PartnerQueryParams } from './types/query-params.interface';

@Controller('partners')
export class PartnersController {
  constructor(private readonly partnersService: PartnersService) {}

  @Get()
  @Public()
  findAll(
    @Query(new JoiValidationPipe(partnerQuerySchema))
    query: PartnerQueryParams,
  ) {
    return this.partnersService.findAll(query);
  }

  @AdminRoleAccess()
  @Get('admin')
  @Roles(Role.Admin, Role.Editor)
  findAllAdmin(
    @Query(new JoiValidationPipe(partnerQuerySchema))
    query: PartnerQueryParams,
  ) {
    return this.partnersService.findAllAdmin(query);
  }

  @Get('admin/:id')
  @Roles(Role.Admin, Role.Editor)
  findOneAdmin(@Param('id') id: string) {
    return this.partnersService.findOneAdmin(id);
  }

  @AdminRoleAccess()
  @Post('admin/bulk')
  @Roles(Role.Admin, Role.Editor)
  findManyAdmin(
    @Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest,
  ) {
    return this.partnersService.findManyAdminByIds(body.ids);
  }

  // Keep this specific slug route above the ObjectId route below.
  @Get('slug/:slug')
  @Public()
  findOneBySlug(
    @Param(new JoiValidationPipe(partnerSlugParamsSchema))
    params: {
      slug: string;
    },
  ) {
    return this.partnersService.findOneBySlug(params.slug);
  }

  @Get(':id([0-9a-fA-F]{24})')
  @Public()
  findOne(@Param('id') id: string) {
    return this.partnersService.findOne(id);
  }

  @Post('bulk')
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  findMany(@Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest) {
    return this.partnersService.findManyByIds(body.ids);
  }

  @AdminRoleAccess()
  @Post()
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(new JoiValidationPipe(createPartnerSchema))
    createPartnerDto: CreatePartnerDto,
  ) {
    return this.partnersService.create(createPartnerDto);
  }

  @AdminRoleAccess()
  @Patch(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  update(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(updatePartnerSchema))
    updatePartnerDto: UpdatePartnerDto,
  ) {
    return this.partnersService.update(id, updatePartnerDto);
  }

  @AdminRoleAccess()
  @Delete(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string) {
    return this.partnersService.remove(id);
  }
}
