import {
  IsArray,
  IsIn,
  IsMongoId,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class UpsertSalesMappingDto {
  @IsNotEmpty()
  @IsMongoId()
  userId: string;

  @IsNotEmpty()
  @IsString()
  @Matches(/^\d+$/, { message: 'telegramChatId must be a positive private DM Chat ID' })
  telegramChatId: string;

  @IsOptional()
  @IsString()
  telegramUsername?: string;
}

export class N8nRelayTelegramDto {
  @IsNotEmpty()
  @IsIn(['management', 'sales'])
  bot: 'management' | 'sales';

  @IsOptional()
  @IsString()
  chatId?: string;

  @IsNotEmpty()
  @IsString()
  messageText: string;

  @IsOptional()
  @IsString()
  eventId?: string;

  @IsOptional()
  @IsString()
  eventType?: string;
}

export class UsernameCandidateDto {
  @IsString()
  telegramUserId: string;

  @IsString()
  telegramUsername: string;
}

export class TestUsernameMatchDto {
  @IsNotEmpty()
  @IsString()
  crmName: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UsernameCandidateDto)
  candidates: UsernameCandidateDto[];
}
