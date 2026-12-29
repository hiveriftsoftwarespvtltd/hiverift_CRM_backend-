import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';
import { LeadRoundRobinService } from './lead-round-robin.service';
import { LeadSlaService } from './lead-sla.service';
import { Lead, LeadSchema } from './schemas/lead.schema';
import { LeadRoundRobin, LeadRoundRobinSchema } from './schemas/lead-round-robin.schema';
import { Client, ClientSchema } from '../clients/schemas/client.schema';
import { Quotation, QuotationSchema } from '../quotations/schemas/quotation.schema';
import { Payment, PaymentSchema } from '../payments/schemas/payment.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { WhatsappConversation, WhatsappConversationSchema } from '../whatsapp-campaigns/schemas/whatsapp-conversation.schema';
import { Setting, SettingSchema } from '../settings/schemas/setting.schema';
import { Leave, LeaveSchema } from '../leaves/schemas/leave.schema';
import { Attendance, AttendanceSchema } from '../attendance/schemas/attendance.schema';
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
      { name: Setting.name, schema: SettingSchema },
      { name: Leave.name, schema: LeaveSchema },
      { name: Attendance.name, schema: AttendanceSchema },
    ]),
    NotificationsModule,
    forwardRef(() => GoogleSheetsModule),
    MarketingModule,
    AttributionModule,
    forwardRef(() => WhatsappCampaignsModule),
  ],
  controllers: [LeadsController],
  providers: [LeadsService, LeadRoundRobinService, LeadSlaService],
  exports: [LeadsService, LeadRoundRobinService, LeadSlaService],
})
export class LeadsModule {}

