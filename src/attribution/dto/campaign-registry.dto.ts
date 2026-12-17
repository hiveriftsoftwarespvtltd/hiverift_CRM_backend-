import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  CampaignQaStatus,
  RegistryCampaignStatus,
} from '../schemas/marketing-campaign.schema';

export class CreateMarketingCampaignDto {
  @IsString()
  @MaxLength(200)
  campaignName: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  campaignId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  canonicalChannel?: string;

  @IsString()
  @MaxLength(100)
  source: string;

  @IsString()
  @MaxLength(100)
  medium: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  term?: string;

  @IsString()
  @MaxLength(1024)
  destinationUrl: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  trackingUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  owner?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsIn(Object.values(RegistryCampaignStatus))
  status?: string;

  @IsOptional()
  @IsIn(Object.values(CampaignQaStatus))
  qaStatus?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class UpdateMarketingCampaignDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  campaignName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  campaignId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  canonicalChannel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  medium?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  term?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  destinationUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  trackingUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  owner?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsIn(Object.values(RegistryCampaignStatus))
  status?: string;

  @IsOptional()
  @IsIn(Object.values(CampaignQaStatus))
  qaStatus?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CreateSpendLogDto {
  @IsString()
  @MaxLength(20)
  date: string;

  @IsString()
  @MaxLength(100)
  canonicalChannel: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  medium?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  campaignId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  campaignName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  adsetId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  adId?: string;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  spendAmount: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  deliveryCost?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  impressions?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  clicks?: number;

  @IsOptional()
  @IsString()
  @MaxLength(12)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class BulkImportSpendDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateSpendLogDto)
  rows: CreateSpendLogDto[];
}
