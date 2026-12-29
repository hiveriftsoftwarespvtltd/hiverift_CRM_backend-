import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { CrmActivityService } from './crm-activity.service';
import { TelegramBotService } from './telegram-bot.service';
import { getIstClockParts } from '../utils/ist-time.util';

@Injectable()
export class TelegramSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;

  constructor(
    private readonly activityService: CrmActivityService,
    private readonly botService: TelegramBotService,
  ) {}

  onModuleInit() {
    // Check IST clock every 60 seconds; deduplicated per hour/day key in MongoDB
    this.timer = setInterval(() => this.tick(), 60 * 1000);
    this.logger.log('Telegram IST Report Scheduler initialized (hourly + 8:00 PM IST daily)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;
    try {
      const cfg = await this.activityService.getOrCreateConfig();
      if (!cfg.enabled || !cfg.allowedChatIds || cfg.allowedChatIds.length === 0) return;

      const ist = getIstClockParts();

      // 1. Hourly report at minute 0-2 of every IST hour (between 09:00 and 22:00 IST)
      if (
        cfg.hourlyReportEnabled &&
        ist.hour >= 9 &&
        ist.hour <= 22 &&
        ist.minute <= 2 &&
        cfg.lastHourlyReportKey !== ist.hourKey
      ) {
        cfg.lastHourlyReportKey = ist.hourKey;
        await cfg.save();
        await this.sendHourlySummary(ist.hourKey);
      }

      // 2. Daily comprehensive report at configured IST hour (default 20:00 = 8:00 PM IST)
      if (
        cfg.dailyReportEnabled &&
        ist.hour === (cfg.dailyReportHourIst ?? 20) &&
        ist.minute <= 4 &&
        cfg.lastDailyReportKey !== ist.dateKey
      ) {
        cfg.lastDailyReportKey = ist.dateKey;
        await cfg.save();
        await this.sendDailyComprehensiveSummary(ist.dateKey);
      }
    } catch (err: any) {
      this.logger.warn(`Scheduler tick warning: ${err?.message}`);
    } finally {
      this.isTicking = false;
    }
  }

  async sendHourlySummary(keySuffix = String(Date.now())): Promise<number> {
    const report = await this.botService.buildHourlyReport();
    return this.activityService.enqueueBroadcast(`sched_hourly_${keySuffix}`, 'scheduled_hourly_report', report);
  }

  async sendDailyComprehensiveSummary(keySuffix = String(Date.now())): Promise<number> {
    const [dayReport, statusReport, repsReport, followupsReport] = await Promise.all([
      this.botService.buildDayReport(0),
      this.botService.executeCommand('/status'),
      this.botService.executeCommand('/reps'),
      this.botService.executeCommand('/followups'),
    ]);

    const combined = [
      '=== DAILY 8:00 PM IST EXECUTIVE SUMMARY ===',
      '',
      dayReport,
      '',
      '--- PIPELINE SNAPSHOT ---',
      statusReport,
      '',
      '--- EMPLOYEE ACTIVITY SUMMARY ---',
      repsReport,
      '',
      '--- PENDING FOLLOW-UPS ---',
      followupsReport,
    ].join('\n');

    return this.activityService.enqueueBroadcast(`sched_daily_${keySuffix}`, 'scheduled_daily_report', combined);
  }
}
