import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditModule } from '../audit/audit.module';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { Deal, DealSchema } from '../deals/schemas/deal.schema';
import { Payment, PaymentSchema } from '../payments/schemas/payment.schema';
import { Invoice, InvoiceSchema } from '../invoices/schemas/invoice.schema';
import { Quotation, QuotationSchema } from '../quotations/schemas/quotation.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import {
  LeadAttribution,
  LeadAttributionSchema,
} from './schemas/lead-attribution.schema';
import {
  AttributionTouchpoint,
  AttributionTouchpointSchema,
} from './schemas/attribution-touchpoint.schema';
import {
  MarketingCampaign,
  MarketingCampaignSchema,
} from './schemas/marketing-campaign.schema';
import {
  CampaignSpendLog,
  CampaignSpendLogSchema,
} from './schemas/campaign-spend-log.schema';
import { TrackingEvent, TrackingEventSchema } from './schemas/tracking-event.schema';
import {
  TrackingIntegrationConfig,
  TrackingIntegrationConfigSchema,
} from './schemas/tracking-integration-config.schema';
import {
  ExternalAnalyticsMetric,
  ExternalAnalyticsMetricSchema,
} from './schemas/external-analytics-metric.schema';
import { AttributionAccessGuard } from './guards/attribution-access.guard';
import { ChannelClassifierService } from './services/channel-classifier.service';
import { AttributionEngineService } from './services/attribution-engine.service';
import { TouchpointCollectorService } from './services/touchpoint-collector.service';
import { CampaignsUtmService } from './services/campaigns-utm.service';
import { AnalyticsMetricsService } from './services/analytics-metrics.service';
import { ExternalIntegrationsService } from './services/external-integrations.service';
import { LookerExportService } from './services/looker-export.service';
import { AttributionPublicController } from './controllers/attribution-public.controller';
import { AttributionController } from './controllers/attribution.controller';
import { CampaignsUtmController } from './controllers/campaigns-utm.controller';
import { AttributionAnalyticsController } from './controllers/attribution-analytics.controller';
import { IntegrationsController } from './controllers/integrations.controller';

@Module({
  imports: [
    ConfigModule,
    AuditModule,
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: Deal.name, schema: DealSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: Quotation.name, schema: QuotationSchema },
      { name: User.name, schema: UserSchema },
      { name: LeadAttribution.name, schema: LeadAttributionSchema },
      { name: AttributionTouchpoint.name, schema: AttributionTouchpointSchema },
      { name: MarketingCampaign.name, schema: MarketingCampaignSchema },
      { name: CampaignSpendLog.name, schema: CampaignSpendLogSchema },
      { name: TrackingEvent.name, schema: TrackingEventSchema },
      { name: TrackingIntegrationConfig.name, schema: TrackingIntegrationConfigSchema },
      { name: ExternalAnalyticsMetric.name, schema: ExternalAnalyticsMetricSchema },
    ]),
  ],
  controllers: [
    AttributionPublicController,
    AttributionController,
    CampaignsUtmController,
    AttributionAnalyticsController,
    IntegrationsController,
  ],
  providers: [
    AttributionAccessGuard,
    ChannelClassifierService,
    AttributionEngineService,
    TouchpointCollectorService,
    CampaignsUtmService,
    AnalyticsMetricsService,
    ExternalIntegrationsService,
    LookerExportService,
  ],
  exports: [
    ChannelClassifierService,
    AttributionEngineService,
    TouchpointCollectorService,
    CampaignsUtmService,
    AnalyticsMetricsService,
    ExternalIntegrationsService,
  ],
})
export class AttributionModule {}
