import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MARKETING_STATUSES } from '../utils/marketing-status-mapper.util';

export class MarketingFilterQueryDto {
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  platform?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  campaignId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  campaignName?: string;

  @IsOptional()
  @IsIn([...MARKETING_STATUSES])
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 25;
}

export class MarketingSearchQueryDto {
  @IsString()
  @MinLength(4)
  @MaxLength(64)
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const upper = value.trim().toUpperCase();
    return upper.startsWith('L:') ? upper.slice(2).trim() : upper;
  })
  @Matches(/^(?:(?:LEAD|MKT)-[A-Z0-9-]+|\d{13,24})$/, {
    message: 'Search must be an exact CRM Lead ID (e.g. LEAD-0001), Marketing Reference (e.g. MKT-XXXXXXXX), or Meta Lead ID',
  })
  q: string;
}
