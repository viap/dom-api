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
import { CreatePersonDto } from './dto/create-person.dto';
import { UpdatePersonDto } from './dto/update-person.dto';
import { PeopleService } from './people.service';
import { createPersonSchema } from './schemas/joi.create-person.schema';
import { personQuerySchema } from './schemas/joi.person-query.schema';
import { personSlugParamsSchema } from './schemas/joi.person-slug.params.schema';
import { updatePersonSchema } from './schemas/joi.update-person.schema';
import { PersonQueryParams } from './types/query-params.interface';

@Controller('people')
export class PeopleController {
  constructor(private readonly peopleService: PeopleService) {}

  @Get()
  @Public()
  findAll(
    @Query(new JoiValidationPipe(personQuerySchema))
    query: PersonQueryParams,
  ) {
    return this.peopleService.findAll(query);
  }

  @AdminRoleAccess()
  @Get('admin')
  @Roles(Role.Admin, Role.Editor)
  findAllAdmin(
    @Query(new JoiValidationPipe(personQuerySchema))
    query: PersonQueryParams,
  ) {
    return this.peopleService.findAllAdmin(query);
  }

  @AdminRoleAccess()
  @Get('admin/specializations')
  @Roles(Role.Admin, Role.Editor)
  findSpecializations() {
    return this.peopleService.findSpecializations();
  }

  @Get('admin/:id')
  @Roles(Role.Admin, Role.Editor)
  findOneAdmin(@Param('id') id: string) {
    return this.peopleService.findOneAdmin(id);
  }

  @AdminRoleAccess()
  @Post('admin/bulk')
  @Roles(Role.Admin, Role.Editor)
  findManyAdmin(
    @Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest,
  ) {
    return this.peopleService.findManyAdminByIds(body.ids);
  }

  // Keep this specific slug route above the ObjectId route below.
  @Get('slug/:slug')
  @Public()
  findOneBySlug(
    @Param(new JoiValidationPipe(personSlugParamsSchema))
    params: {
      slug: string;
    },
  ) {
    return this.peopleService.findOneBySlug(params.slug);
  }

  @Get(':id([0-9a-fA-F]{24})')
  @Public()
  findOne(@Param('id') id: string) {
    return this.peopleService.findOne(id);
  }

  @Post('bulk')
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  findMany(@Body(new JoiValidationPipe(bulkIdsSchema)) body: BulkIdsRequest) {
    return this.peopleService.findManyByIds(body.ids);
  }

  @AdminRoleAccess()
  @Post()
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(new JoiValidationPipe(createPersonSchema))
    createPersonDto: CreatePersonDto,
  ) {
    return this.peopleService.create(createPersonDto);
  }

  @AdminRoleAccess()
  @Patch(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  update(
    @Param('id') id: string,
    @Body(new JoiValidationPipe(updatePersonSchema))
    updatePersonDto: UpdatePersonDto,
  ) {
    return this.peopleService.update(id, updatePersonDto);
  }

  @AdminRoleAccess()
  @Delete(':id([0-9a-fA-F]{24})')
  @Roles(Role.Admin, Role.Editor)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string) {
    return this.peopleService.remove(id);
  }
}
