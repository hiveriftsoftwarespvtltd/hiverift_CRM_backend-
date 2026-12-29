import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class TrackActivityDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  eventType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  module?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  tabName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  route?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  leadId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  sessionId?: string;
}

export class UpdateTelegramConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  allowedChatIds?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  enabledEventTypes?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mutedEmployeeIds?: string[];

  @IsOptional()
  @IsBoolean()
  hourlyReportEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  dailyReportEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  dailyReportHourIst?: number;
}

export class TriggerReportDto {
  @IsOptional()
  @IsIn(['hourly', 'daily'])
  type?: 'hourly' | 'daily';
}
