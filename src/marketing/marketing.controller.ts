import {
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MarketingLeadTrackingAccessGuard } from './guards/marketing-access.guard';
import { MarketingService } from './marketing.service';
import { MarketingSyncWorkerService } from './services/marketing-sync-worker.service';
import {
  MarketingFilterQueryDto,
  MarketingSearchQueryDto,
} from './dto/marketing-query.dto';

@Controller('marketing')
@UseGuards(JwtAuthGuard, RolesGuard, MarketingLeadTrackingAccessGuard)
@Roles('marketing', 'digital_marketing', 'admin', 'management', 'super_admin', 'superadmin')
export class MarketingController {
  // Lightweight per-user search rate limiter (60 searches / 60s)
  private readonly searchBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly marketingService: MarketingService,
    private readonly marketingSyncWorkerService: MarketingSyncWorkerService,
  ) {}

  private enforceSearchRateLimit(userId: string): void {
    const key = String(userId || 'anon');
    const now = Date.now();
    const bucket = this.searchBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (this.searchBuckets.size > 1000) {
        this.searchBuckets.clear();
      }
      this.searchBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      return;
    }
    bucket.count++;
    if (bucket.count > 60) {
      throw new HttpException(
        'Too many marketing ID lookup requests. Please wait a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  @Get('summary')
  async getSummary(@Query() query: MarketingFilterQueryDto, @CurrentUser() user: any) {
    const summary = await this.marketingService.getSummary(query);
    return {
      message: 'Marketing lead summary fetched',
      data: {
        ...summary,
        canExport: this.marketingService.canUserExport(user),
      },
    };
  }

  @Get('campaigns')
  async getCampaignPerformance(@Query() query: MarketingFilterQueryDto) {
    const campaigns = await this.marketingService.getCampaignPerformance(query);
    return { message: 'Campaign performance fetched', data: campaigns };
  }

  @Get('leads')
  async getLeads(@Query() query: MarketingFilterQueryDto) {
    const data = await this.marketingService.getLeads(query);
    return { message: 'Anonymised marketing leads fetched', data };
  }

  @Get('search')
  async searchExact(@Query() query: MarketingSearchQueryDto, @CurrentUser() user: any) {
    this.enforceSearchRateLimit(String(user?._id || user?.email || 'anon'));
    const record = await this.marketingService.searchExactLead(query);
    return { message: 'Marketing lead status fetched', data: record };
  }

  @Get('export')
  async exportCsv(
    @Query() query: MarketingFilterQueryDto,
    @CurrentUser() user: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const ip =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      undefined;
    const { csv, filename } = await this.marketingService.exportCsv(query, user, ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }

  @Post('sync')
  @Roles('admin', 'management', 'super_admin', 'superadmin')
  async triggerManualSync() {
    const result = await this.marketingSyncWorkerService.runCycle(true);
    return {
      message: 'Marketing tracking synchronization completed',
      data: result || { synced: 0, deleted: 0, skipped: true },
    };
  }
}
