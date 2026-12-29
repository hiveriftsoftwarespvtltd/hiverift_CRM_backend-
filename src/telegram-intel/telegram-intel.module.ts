import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmActivityLog, CrmActivityLogSchema } from './schemas/crm-activity-log.schema';
import { TelegramDelivery, TelegramDeliverySchema } from './schemas/telegram-delivery.schema';
import { TelegramConfig, TelegramConfigSchema } from './schemas/telegram-config.schema';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Quotation, QuotationSchema } from '../quotations/schemas/quotation.schema';
import { Deal, DealSchema } from '../deals/schemas/deal.schema';
import { CrmActivityService } from './services/crm-activity.service';
import { TelegramBotService } from './services/telegram-bot.service';
import { TelegramSchedulerService } from './services/telegram-scheduler.service';
import { TelegramIntelController } from './telegram-intel.controller';
import { GlobalActivityInterceptor } from './interceptors/global-activity.interceptor';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: CrmActivityLog.name, schema: CrmActivityLogSchema },
      { name: TelegramDelivery.name, schema: TelegramDeliverySchema },
      { name: TelegramConfig.name, schema: TelegramConfigSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: User.name, schema: UserSchema },
      { name: Quotation.name, schema: QuotationSchema },
      { name: Deal.name, schema: DealSchema },
    ]),
  ],
  controllers: [TelegramIntelController],
  providers: [
    CrmActivityService,
    TelegramBotService,
    TelegramSchedulerService,
    { provide: APP_INTERCEPTOR, useClass: GlobalActivityInterceptor },
  ],
  exports: [CrmActivityService, TelegramBotService, TelegramSchedulerService],
})
export class TelegramIntelModule {}
