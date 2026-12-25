import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { MetaController } from './meta.controller';
import { MetaService } from './meta.service';
import { MetaWebhookService } from './meta-webhook.service';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { LeadsModule } from '../leads/leads.module';
import { WhatsappCampaignsModule } from '../whatsapp-campaigns/whatsapp-campaigns.module';
import { MarketingModule } from '../marketing/marketing.module';
import { AttributionModule } from '../attribution/attribution.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
    ]),
    NotificationsModule,
    forwardRef(() => LeadsModule),
    MarketingModule,
    AttributionModule,
    forwardRef(() => WhatsappCampaignsModule),
  ],
  controllers: [MetaController],
  providers: [MetaService, MetaWebhookService],
  exports: [MetaService, MetaWebhookService],
})
export class MetaModule {}
