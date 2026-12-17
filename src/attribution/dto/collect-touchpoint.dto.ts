import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class ConsentSignalsDto {
  @IsOptional()
  @IsString()
  @MaxLength(16)
  analytics_storage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  ad_storage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  ad_user_data?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  ad_personalization?: string;
}

export class CollectTouchpointDto {
  @IsString()
  @MaxLength(128)
  visitorId: string;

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
  @MaxLength(200)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  term?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  utmId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  landingPath?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  referrer?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  gclid?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  gbraid?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  wbraid?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  fbclid?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  adId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  adsetId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  placement?: string;

  @IsOptional()
  @IsBoolean()
  consentGranted?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  consentStatus?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  consentVersion?: string;

  @IsOptional()
  @IsObject()
  @Type(() => ConsentSignalsDto)
  consentSignals?: ConsentSignalsDto;

  @IsOptional()
  @IsDateString()
  timestamp?: string;
}

export class RecordConsentDto {
  @IsString()
  @MaxLength(128)
  visitorId: string;

  @IsString()
  @MaxLength(32)
  consentStatus: string; // 'granted' | 'denied' | 'partial'

  @IsOptional()
  @IsString()
  @MaxLength(32)
  consentVersion?: string;

  @IsOptional()
  @IsObject()
  @Type(() => ConsentSignalsDto)
  consentSignals?: ConsentSignalsDto;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  region?: string;
}
