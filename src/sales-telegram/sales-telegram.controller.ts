import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { SalesTelegramService } from './services/sales-telegram.service';
import { SmartSalesAutomationService } from './services/smart-sales-automation.service';
import {
  N8nRelayTelegramDto,
  TestUsernameMatchDto,
  UpsertSalesMappingDto,
} from './dto/sales-telegram.dto';

@Controller('sales-telegram')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SalesTelegramController {
  constructor(
    private readonly salesTelegramService: SalesTelegramService,
    private readonly smartAutomation: SmartSalesAutomationService,
    private readonly configService: ConfigService,
  ) {}

  private assertN8nKey(providedKey?: string) {
    const expected = this.configService.get<string>('N8N_AUTOMATION_KEY') || '';
    if (!expected) throw new UnauthorizedException('N8N_AUTOMATION_KEY not configured');
    const provided = String(providedKey || '');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Invalid n8n automation key');
    }
  }

  @Public()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @Headers('x-telegram-bot-api-secret-token') secretHeader: string,
    @Body() update: any,
  ) {
    const expected = this.configService.get<string>('SALES_TELEGRAM_WEBHOOK_SECRET') || '';
    if (!expected) {
      throw new UnauthorizedException('Sales Telegram webhook secret not configured');
    }
    const provided = String(secretHeader || '');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw new UnauthorizedException('Invalid Sales Telegram webhook secret');
    }

    setImmediate(() => {
      this.salesTelegramService.handleWebhookUpdate(update).catch(() => {});
    });
    return { ok: true };
  }

  // ===== n8n Smart Sales Automation Endpoints (x-n8n-automation-key authenticated) =====

  @Public()
  @Get('n8n/hourly-report')
  async n8nHourlyReport(@Headers('x-n8n-automation-key') key: string) {
    this.assertN8nKey(key);
    return { success: true, data: await this.smartAutomation.getHourlyReportData() };
  }

  @Public()
  @Get('n8n/pending-sameday')
  async n8nPendingSameDay(@Headers('x-n8n-automation-key') key: string) {
    this.assertN8nKey(key);
    return { success: true, data: await this.smartAutomation.getSameDayPendingData() };
  }

  @Public()
  @Get('n8n/pending-24h')
  async n8nPending24h(@Headers('x-n8n-automation-key') key: string) {
    this.assertN8nKey(key);
    return { success: true, data: await this.smartAutomation.get24HourPendingData() };
  }

  @Public()
  @Get('n8n/pending-5d')
  async n8nPending5d(@Headers('x-n8n-automation-key') key: string) {
    this.assertN8nKey(key);
    return { success: true, data: await this.smartAutomation.get5DayEscalationData() };
  }

  @Public()
  @Post('n8n/send-telegram')
  @HttpCode(HttpStatus.OK)
  async n8nSendTelegram(@Headers('x-n8n-automation-key') key: string, @Body() body: N8nRelayTelegramDto) {
    this.assertN8nKey(key);
    return this.smartAutomation.relayTelegramFromN8n(body);
  }

  @Public()
  @Post('n8n/test-username-match')
  @HttpCode(HttpStatus.OK)
  async n8nTestUsernameMatch(
    @Headers('x-n8n-automation-key') key: string,
    @Body() body: TestUsernameMatchDto,
  ) {
    this.assertN8nKey(key);
    return { success: true, data: this.smartAutomation.testUsernameMatching(body.crmName, body.candidates || []) };
  }

  // ===== Admin Mapping Endpoints =====

  @Get('mappings')
  @Roles('admin', 'management')
  async listMappings() {
    const data = await this.salesTelegramService.listMappings();
    return { success: true, data };
  }

  @Get('deliveries')
  @Roles('admin', 'management')
  async listDeliveries() {
    const data = await this.salesTelegramService.listDeliveries(50);
    return { success: true, data };
  }

  @Put('mappings')
  @Roles('admin', 'management')
  async upsertMapping(
    @Body() body: UpsertSalesMappingDto,
  ) {
    const data = await this.salesTelegramService.registerEmployeeChat(
      body.userId,
      body.telegramChatId,
      body.telegramUsername,
    );
    return { success: true, message: 'Sales employee Telegram DM mapping saved', data };
  }

  @Post('test/:userId')
  @Roles('admin', 'management')
  async testDirectMessage(@Param('userId') userId: string) {
    const list = await this.salesTelegramService.listMappings();
    const emp = list.find((e) => e.userId === userId);
    await this.salesTelegramService.enqueueAssignmentAlert({
      eventType: 'new_assignment',
      leadName: 'Test Verification Lead',
      employeeId: userId,
      employeeName: emp?.name || 'Sales Representative',
    });
    await this.salesTelegramService.processQueue();
    return { success: true, message: `Test direct message dispatched for ${emp?.name || userId}` };
  }
}
