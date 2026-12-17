import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class BuildUtmUrlDto {
  @IsString()
  @MaxLength(1024)
  websiteUrl: string;

  @IsString()
  @MaxLength(100)
  source: string;

  @IsString()
  @MaxLength(100)
  medium: string;

  @IsString()
  @MaxLength(200)
  campaignName: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  campaignContent?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  campaignTerm?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  campaignId?: string;

  @IsOptional()
  @IsBoolean()
  saveToRegistry?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
