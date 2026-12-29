import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  SalesTelegramDelivery,
  SalesTelegramDeliverySchema,
} from './schemas/sales-telegram-delivery.schema';
import {
  SalesEmployeeChat,
  SalesEmployeeChatSchema,
} from './schemas/sales-employee-chat.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { Lead, LeadSchema } from '../leads/schemas/lead.schema';
import { CrmActivityLog, CrmActivityLogSchema } from '../telegram-intel/schemas/crm-activity-log.schema';
import { SalesTelegramService } from './services/sales-telegram.service';
import { SmartSalesAutomationService } from './services/smart-sales-automation.service';
import { SalesTelegramController } from './sales-telegram.controller';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SalesTelegramDelivery.name, schema: SalesTelegramDeliverySchema },
      { name: SalesEmployeeChat.name, schema: SalesEmployeeChatSchema },
      { name: User.name, schema: UserSchema },
      { name: Lead.name, schema: LeadSchema },
      { name: CrmActivityLog.name, schema: CrmActivityLogSchema },
    ]),
  ],
  controllers: [SalesTelegramController],
  providers: [SalesTelegramService, SmartSalesAutomationService],
  exports: [SalesTelegramService, SmartSalesAutomationService],
})
export class SalesTelegramModule {}
