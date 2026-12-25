import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';
import { LeadRoundRobinService } from './lead-round-robin.service';
import { Lead, LeadSchema } from './schemas/lead.schema';
import { LeadRoundRobin, LeadRoundRobinSchema } from './schemas/lead-round-robin.schema';
import { Client, ClientSchema } from '../clients/schemas/client.schema';
import { Quotation, QuotationSchema } from '../quotations/schemas/quotation.schema';
import { Payment, PaymentSchema } from '../payments/schemas/payment.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { WhatsappConversation, WhatsappConversationSchema } from '../whatsapp-campaigns/schemas/whatsapp-conversation.schema';
import { NotificationsModule } from '../notifications/notifications.module';
import { GoogleSheetsModule } from '../google-sheets/google-sheets.module';
import { MarketingModule } from '../marketing/marketing.module';
import { AttributionModule } from '../attribution/attribution.module';
import { WhatsappCampaignsModule } from '../whatsapp-campaigns/whatsapp-campaigns.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Lead.name, schema: LeadSchema },
      { name: LeadRoundRobin.name, schema: LeadRoundRobinSchema },
      { name: Client.name, schema: ClientSchema },
      { name: Quotation.name, schema: QuotationSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: User.name, schema: UserSchema },
      { name: WhatsappConversation.name, schema: WhatsappConversationSchema },
    ]),
    NotificationsModule,
    forwardRef(() => GoogleSheetsModule),
    MarketingModule,
    AttributionModule,
    forwardRef(() => WhatsappCampaignsModule),
  ],
  controllers: [LeadsController],
  providers: [LeadsService, LeadRoundRobinService],
  exports: [LeadsService, LeadRoundRobinService],
})
export class LeadsModule {}

