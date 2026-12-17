import { IsBoolean, IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

export class QualifyLeadDto {
  @IsBoolean()
  isQualified: boolean;

  @IsOptional()
  @IsBoolean()
  contactable?: boolean;

  @IsOptional()
  @IsBoolean()
  relevantServiceNeed?: boolean;

  @IsOptional()
  @IsBoolean()
  budgetFit?: boolean;

  @IsOptional()
  @IsBoolean()
  decisionAuthority?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  timeline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serviceCategory?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class BookAppointmentDto {
  @IsDateString()
  appointmentDate: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  meetingMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
