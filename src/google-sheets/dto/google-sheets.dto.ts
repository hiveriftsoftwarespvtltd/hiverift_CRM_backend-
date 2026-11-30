import {
  IsString,
  IsOptional,
  IsBoolean,
  IsArray,
  ValidateNested,
  IsEnum,
  IsNumber,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ColumnMappingItemDto {
  @IsString()
  crmField: string;

  @IsString()
  sheetColumn: string;

  @IsOptional()
  @IsNumber()
  columnIndex?: number;

  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @IsOptional()
  @IsBoolean()
  systemManaged?: boolean;
}

export class LeadSyncScopeDto {
  @IsOptional()
  @IsEnum(['all', 'by_source', 'by_status', 'by_assigned', 'manual'])
  mode?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  sources?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  statuses?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  assignedEmployeeIds?: string[];
}

export class ConnectSpreadsheetDto {
  @IsString()
  connectionId: string;

  @IsString()
  spreadsheetId: string;

  @IsString()
  spreadsheetName: string;

  @IsOptional()
  @IsString()
  spreadsheetUrl?: string;

  @IsString()
  worksheetId: string;

  @IsString()
  worksheetName: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => LeadSyncScopeDto)
  leadScope?: LeadSyncScopeDto;
}

export class UpdateWorksheetDto {
  @IsString()
  worksheetId: string;

  @IsString()
  worksheetName: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => LeadSyncScopeDto)
  leadScope?: LeadSyncScopeDto;
}

export class SaveMappingDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ColumnMappingItemDto)
  mappingConfiguration: ColumnMappingItemDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  headersSnapshot?: string[];
}

export class UpdateSyncSettingsDto {
  @IsOptional()
  @IsBoolean()
  syncEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  crmToSheetsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  sheetsToCrmEnabled?: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => LeadSyncScopeDto)
  leadScope?: LeadSyncScopeDto;
}

export class ResolveConflictDto {
  @IsEnum(['accept_crm', 'accept_sheets', 'manual', 'dismiss'])
  action: 'accept_crm' | 'accept_sheets' | 'manual' | 'dismiss';

  @IsOptional()
  @IsString()
  manualValue?: string;
}

export class RetryEventsDto {
  @IsArray()
  @IsString({ each: true })
  eventIds: string[];
}
