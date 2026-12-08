import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { AuditModule } from '../audit/audit.module';
import {
  MarketingLeadTracking,
  MarketingLeadTrackingSchema,
} from './schemas/marketing-lead-tracking.schema';
import { MarketingController } from './marketing.controller';
import { MarketingService } from './marketing.service';
import { MarketingSyncService } from './services/marketing-sync.service';
import { MarketingSyncWorkerService } from './services/marketing-sync-worker.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: MarketingLeadTracking.name, schema: MarketingLeadTrackingSchema },
    ]),
    AuditModule,
  ],
  controllers: [MarketingController],
  providers: [
    MarketingService,
    MarketingSyncService,
    MarketingSyncWorkerService,
  ],
  exports: [MarketingService, MarketingSyncService],
})
export class MarketingModule {}
