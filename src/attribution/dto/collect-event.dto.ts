import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { ALLOWED_CONVERSION_EVENTS } from '../schemas/tracking-event.schema';

export class CollectEventDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  eventId?: string;

  @IsString()
  @IsIn([...ALLOWED_CONVERSION_EVENTS])
  eventName: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  visitorId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  crmLeadId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  medium?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  campaign?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  pagePath?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  formType?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  value?: number;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  currency?: string;

  @IsOptional()
  @IsBoolean()
  consentGranted?: boolean;

  @IsOptional()
  @IsDateString()
  eventTimestamp?: string;
}
