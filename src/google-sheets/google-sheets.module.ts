import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConfigModule } from '@nestjs/config';
import { GoogleSheetsController } from './google-sheets.controller';
import { GoogleOAuthService } from './services/google-oauth.service';
import { GoogleSpreadsheetsService } from './services/google-spreadsheets.service';
import { GoogleSyncService } from './services/google-sync.service';
import { GoogleSyncWorkerService } from './services/google-sync-worker.service';
import {
  GoogleConnection,
  GoogleConnectionSchema,
} from './schemas/google-connection.schema';
import {
  GoogleLinkedSpreadsheet,
  GoogleLinkedSpreadsheetSchema,
} from './schemas/google-linked-spreadsheet.schema';
import {
  GoogleSyncEvent,
  GoogleSyncEventSchema,
} from './schemas/google-sync-event.schema';
import {
  GoogleSyncConflict,
  GoogleSyncConflictSchema,
} from './schemas/google-sync-conflict.schema';
import {
  GoogleSyncLog,
  GoogleSyncLogSchema,
} from './schemas/google-sync-log.schema';
import {
  GoogleSheetLeadMapping,
  GoogleSheetLeadMappingSchema,
} from './schemas/google-sheet-lead-mapping.schema';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { AuditModule } from '../audit/audit.module';
import { MarketingModule } from '../marketing/marketing.module';
import { AttributionModule } from '../attribution/attribution.module';
import { WhatsappCampaignsModule } from '../whatsapp-campaigns/whatsapp-campaigns.module';

@Module({
  imports: [
    ConfigModule,
    AuditModule,
    MarketingModule,
    AttributionModule,
    forwardRef(() => WhatsappCampaignsModule),
    MongooseModule.forFeature([
      { name: GoogleConnection.name, schema: GoogleConnectionSchema },
      { name: GoogleLinkedSpreadsheet.name, schema: GoogleLinkedSpreadsheetSchema },
      { name: GoogleSyncEvent.name, schema: GoogleSyncEventSchema },
      { name: GoogleSyncConflict.name, schema: GoogleSyncConflictSchema },
      { name: GoogleSyncLog.name, schema: GoogleSyncLogSchema },
      { name: GoogleSheetLeadMapping.name, schema: GoogleSheetLeadMappingSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [GoogleSheetsController],
  providers: [
    GoogleOAuthService,
    GoogleSpreadsheetsService,
    GoogleSyncService,
    GoogleSyncWorkerService,
  ],
  exports: [
    GoogleOAuthService,
    GoogleSpreadsheetsService,
    GoogleSyncService,
    GoogleSyncWorkerService,
  ],
})
export class GoogleSheetsModule {}
