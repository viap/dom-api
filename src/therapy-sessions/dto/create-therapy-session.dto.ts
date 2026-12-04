import { Price } from '@/common/schemas/price.schema';

export class CreateTherapySessionDto {
  dateTime?: number;
  clientEntryId?: string;
  client: string;
  psychologist: string;
  therapyRequest?: string;
  duration: number;
  price: Price;
  commission?: Price;
  descr?: string;
}
