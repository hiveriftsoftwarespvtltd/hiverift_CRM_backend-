import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdateIntegrationConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  measurementId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  propertyId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  containerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  stagingContainerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  datasetId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  adAccountId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  siteUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  customerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  testEventCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  accessToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  refreshToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  apiSecret?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(7)
  @Max(365)
  attributionWindowDays?: number;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsObject()
  configurationMetadata?: Record<string, any>;
}
