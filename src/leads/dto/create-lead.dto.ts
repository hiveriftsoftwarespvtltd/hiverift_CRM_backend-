import { IsString, IsOptional, IsEmail, IsEnum, IsNumber, IsDateString, ValidateIf } from 'class-validator';
import { LeadSource } from '../schemas/lead.schema';
import { Type } from 'class-transformer';

export class CreateLeadDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  company?: string;

  @IsString()
  phone: string;

  @IsOptional()
  @IsString()
  whatsapp?: string;

  @IsOptional()
  @ValidateIf((o) => !!o.email)
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  city?: string;

  @IsOptional()
  @IsString()
  requirement?: string;

  @IsOptional()
  @ValidateIf((o) => !!o.source)
  @IsEnum(LeadSource)
  source?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  estimatedValue?: number;

  @IsOptional()
  @ValidateIf((o) => !!o.assignedTo)
  @IsString()
  assignedTo?: string;

  @IsOptional()
  @ValidateIf((o) => !!o.nextFollowup)
  @IsDateString()
  nextFollowup?: string;

  @IsOptional()
  @IsString()
  meetingMode?: string;

  @IsOptional()
  @IsString()
  website?: string;

  @IsOptional()
  @IsString()
  priority?: string;

  @IsOptional()
  @IsString()
  platform?: string;

  @IsOptional()
  @IsString()
  campaignId?: string;

  @IsOptional()
  @IsString()
  campaignName?: string;

  @IsOptional()
  @IsString()
  adSetId?: string;

  @IsOptional()
  @IsString()
  adSetName?: string;

  @IsOptional()
  @IsString()
  adId?: string;

  @IsOptional()
  @IsString()
  adName?: string;

  @IsOptional()
  @IsString()
  utmSource?: string;

  @IsOptional()
  @IsString()
  utmMedium?: string;

  @IsOptional()
  @IsString()
  utmCampaign?: string;

  @IsOptional()
  @IsString()
  utmContent?: string;

  @IsOptional()
  @IsString()
  utmTerm?: string;

  @IsOptional()
  @IsString()
  utmId?: string;

  @IsOptional()
  @IsString()
  originType?: string;

  @IsOptional()
  @IsString()
  gclid?: string;

  @IsOptional()
  @IsString()
  gbraid?: string;

  @IsOptional()
  @IsString()
  wbraid?: string;

  @IsOptional()
  @IsString()
  fbclid?: string;

  @IsOptional()
  @IsString()
  placement?: string;

  @IsOptional()
  @IsString()
  visitorId?: string;

  @IsOptional()
  @IsString()
  landingPath?: string;

  @IsOptional()
  @IsString()
  referrerHost?: string;

  @IsOptional()
  @IsString()
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  formType?: string;
}
