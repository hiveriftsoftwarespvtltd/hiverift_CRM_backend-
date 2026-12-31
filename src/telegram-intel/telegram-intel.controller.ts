import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Query,
  Headers,
  Req,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { CrmActivityService } from './services/crm-activity.service';
import { TelegramBotService } from './services/telegram-bot.service';
import { TelegramSchedulerService } from './services/telegram-scheduler.service';
import { TrackActivityDto, TriggerReportDto, UpdateTelegramConfigDto } from './dto/telegram-intel.dto';

@Controller('telegram-intel')
@UseGuards(JwtAuthGuard, RolesGuard)
export class TelegramIntelController {
  constructor(
    private readonly activityService: CrmActivityService,
    private readonly botService: TelegramBotService,
    private readonly schedulerService: TelegramSchedulerService,
    private readonly configService: ConfigService,
  ) {}

  @Public()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleTelegramWebhook(
    @Headers('x-telegram-bot-api-secret-token') secretHeader: string,
    @Body() update: any,
  ) {
    const expected = this.configService.get<string>('TELEGRAM_WEBHOOK_SECRET') || '';
    if (!expected) {
      throw new UnauthorizedException('Telegram webhook secret is not configured');
    }
    const provided = String(secretHeader || '');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw new UnauthorizedException('Invalid Telegram webhook secret token');
    }

    // Process asynchronously so Telegram receives fast 200 OK
    setImmediate(() => {
      this.botService.handleWebhookUpdate(update).catch(() => {});
    });

    return { ok: true };
  }

  // Authenticated frontend navigation & tab tracking (never stores passwords/form values/keystrokes)
  @Post('track')
  @HttpCode(HttpStatus.OK)
  async trackNavigation(@Body() body: TrackActivityDto, @CurrentUser() user: any, @Req() req: any) {
    const moduleName = String(body?.module || 'crm').slice(0, 60);
    const tabName = body?.tabName ? String(body.tabName).slice(0, 60) : undefined;
    const route = body?.route ? String(body.route).slice(0, 200) : undefined;
    const leadId = body?.leadId ? String(body.leadId).slice(0, 60) : undefined;
    const sessionId = body?.sessionId ? String(body.sessionId).slice(0, 80) : undefined;
    const eventType = body?.eventType === 'nav_lead_opened' ? 'nav_lead_opened' : 'nav_tab_opened';

    await this.activityService.recordEvent({
      userId: user?._id || user?.id,
      userName: user?.name || user?.email || 'Employee',
      role: user?.role || 'employee',
      eventType,
      module: moduleName,
      tabName,
      entityType: leadId ? 'lead' : 'navigation',
      entityId: leadId,
      leadId,
      route,
      sessionId,
      ipAddress: req?.ip,
      actionLabel: tabName ? `Opened ${tabName}` : `Opened ${moduleName}`,
    });

    return { success: true };
  }

  @Get('dashboard')
  @Roles('admin', 'management')
  async getDashboard() {
    const data = await this.activityService.getDashboardSummary();
    return { success: true, data };
  }

  @Get('activity')
  @Roles('admin', 'management')
  async getActivity(@Query() query: any) {
    const data = await this.activityService.queryActivity(query);
    return { success: true, data };
  }

  @Post('activity/delete')
  @Roles('admin', 'management')
  async deleteActivity(@Body() body: { ids?: string[] }) {
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    const data = await this.activityService.deleteActivityLogs(ids);
    return { success: true, message: `${data.deletedCount} activity log(s) deleted`, data };
  }

  @Get('deliveries')
  @Roles('admin', 'management')
  async getDeliveries(@Query('limit') limit?: string) {
    const data = await this.activityService.getDeliveries(Number(limit) || 50);
    return { success: true, data };
  }

  @Get('config')
  @Roles('admin', 'management')
  async getConfig() {
    const cfg = await this.activityService.getOrCreateConfig();
    return { success: true, data: cfg };
  }

  @Put('config')
  @Roles('admin', 'management')
  async updateConfig(@Body() body: UpdateTelegramConfigDto) {
    const cfg = await this.activityService.updateConfig(body || {});
    return { success: true, message: 'Telegram intelligence configuration updated', data: cfg };
  }

  @Post('test-notification')
  @Roles('admin', 'management')
  async sendTestNotification(@CurrentUser() user: any) {
    const cfg = await this.activityService.getOrCreateConfig();
    if (!cfg.allowedChatIds || cfg.allowedChatIds.length === 0) {
      throw new BadRequestException(
        'No Telegram Chat IDs configured yet. Send /myid to @HIVERIFTCRMALERTBOT on Telegram and add your Chat ID first.',
      );
    }
    const text = `TEST NOTIFICATION: HiveRift CRM Live Intelligence is active!\nTriggered by: ${user?.name || user?.email}\nBot: @HIVERIFTCRMALERTBOT`;
    const queued = await this.activityService.enqueueBroadcast(`test_${Date.now()}`, 'test_notification', text);
    await this.botService.processDeliveryQueue();
    return { success: true, message: `Test notification queued for ${queued} chat(s)`, queued };
  }

  @Post('trigger-report')
  @Roles('admin', 'management')
  async triggerReport(@Body() body: TriggerReportDto) {
    const type = body?.type === 'daily' ? 'daily' : 'hourly';
    const queued =
      type === 'daily'
        ? await this.schedulerService.sendDailyComprehensiveSummary(`manual_${Date.now()}`)
        : await this.schedulerService.sendHourlySummary(`manual_${Date.now()}`);
    await this.botService.processDeliveryQueue();
    return { success: true, message: `${type} report dispatched to ${queued} chat(s)`, queued };
  }
}
