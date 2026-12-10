import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import {
  prepareBulkIds,
  toBulkResolveResponse,
} from '@/common/utils/bulk-resolve';
import { BulkResolveResponse } from '@/common/types/bulk-resolve.types';
import { CreateDomainDto } from './dto/create-domain.dto';
import { UpdateDomainDto } from './dto/update-domain.dto';
import { DomainCode } from './enums/domain-code.enum';
import { Domain, DomainDocument } from './schemas/domain.schema';

@Injectable()
export class DomainsService {
  constructor(
    @InjectModel(Domain.name) private domainModel: Model<DomainDocument>,
  ) {}

  async create(createDomainDto: CreateDomainDto): Promise<DomainDocument> {
    await this.ensureUniqueness(createDomainDto.code, createDomainDto.slug);

    const domain = new this.domainModel(createDomainDto);
    return domain.save();
  }

  async findAll(): Promise<DomainDocument[]> {
    return this.domainModel
      .find({ isActive: true })
      .sort({ order: 1, title: 1 })
      .lean()
      .exec();
  }

  async findOne(id: string): Promise<DomainDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid domain ID format');
    }

    const domain = await this.domainModel
      .findOne({ _id: validId, isActive: true })
      .lean()
      .exec();
    if (!domain) {
      throw new NotFoundException('Domain not found');
    }

    return domain as DomainDocument;
  }

  async findManyByIds(
    ids: string[],
  ): Promise<BulkResolveResponse<DomainDocument>> {
    const preparedIds = prepareBulkIds(ids);
    if (!preparedIds.validIds.length) {
      return {
        items: [],
      };
    }

    const domains = await this.domainModel
      .find({ _id: { $in: preparedIds.validIds }, isActive: true })
      .lean()
      .exec();

    return toBulkResolveResponse({
      preparedIds,
      items: domains as DomainDocument[],
      getId: (domain) => domain._id.toString(),
    });
  }

  async update(
    id: string,
    updateDomainDto: UpdateDomainDto,
  ): Promise<DomainDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid domain ID format');
    }

    if (updateDomainDto.code) {
      const existingByCode = await this.domainModel.findOne({
        code: updateDomainDto.code,
        _id: { $ne: validId },
      });
      if (existingByCode) {
        throw new ConflictException('Domain with this code already exists');
      }
    }

    if (updateDomainDto.slug) {
      const existingBySlug = await this.domainModel.findOne({
        slug: updateDomainDto.slug,
        _id: { $ne: validId },
      });
      if (existingBySlug) {
        throw new ConflictException('Domain with this slug already exists');
      }
    }

    const domain = await this.domainModel
      .findByIdAndUpdate(validId, updateDomainDto, { new: true })
      .lean()
      .exec();

    if (!domain) {
      throw new NotFoundException('Domain not found');
    }

    return domain as DomainDocument;
  }

  async remove(id: string): Promise<boolean> {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid domain ID format');
    }

    const result = await this.domainModel.findByIdAndDelete(validId).exec();
    if (!result) {
      throw new NotFoundException('Domain not found');
    }

    return true;
  }

  async getActiveById(id: string): Promise<DomainDocument> {
    const validId = validateObjectId(id);
    if (!validId) {
      throw new NotFoundException('Invalid domain ID format');
    }

    const domain = await this.domainModel
      .findOne({ _id: validId, isActive: true })
      .lean()
      .exec();
    if (!domain) {
      throw new NotFoundException('Active domain not found');
    }

    return domain as DomainDocument;
  }

  async getActiveBySlug(slug: string): Promise<DomainDocument> {
    const trimmedSlug = slug?.trim();
    if (
      !trimmedSlug ||
      trimmedSlug.length > 120 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmedSlug)
    ) {
      throw new BadRequestException('Invalid domain slug format');
    }

    const domain = await this.domainModel
      .findOne({ slug: trimmedSlug, isActive: true })
      .lean()
      .exec();
    if (!domain) {
      throw new NotFoundException('Active domain not found');
    }

    return domain as DomainDocument;
  }

  async getActiveByCode(code: DomainCode): Promise<DomainDocument> {
    if (!code || !Object.values(DomainCode).includes(code)) {
      throw new BadRequestException('Invalid domain code');
    }

    const domain = await this.domainModel
      .findOne({ code, isActive: true })
      .lean()
      .exec();
    if (!domain) {
      throw new NotFoundException(`Active domain not found for code: ${code}`);
    }

    return domain as DomainDocument;
  }

  private async ensureUniqueness(
    code: DomainCode,
    slug: string,
  ): Promise<void> {
    const [existingByCode, existingBySlug] = await Promise.all([
      this.domainModel.findOne({ code }),
      this.domainModel.findOne({ slug }),
    ]);

    if (existingByCode) {
      throw new ConflictException('Domain with this code already exists');
    }

    if (existingBySlug) {
      throw new ConflictException('Domain with this slug already exists');
    }
  }
}
