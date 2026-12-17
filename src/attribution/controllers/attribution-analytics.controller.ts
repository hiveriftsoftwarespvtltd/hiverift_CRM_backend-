import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import {
  AttributionAccessGuard,
  resolveAttributionScope,
} from '../guards/attribution-access.guard';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { AnalyticsMetricsService } from '../services/analytics-metrics.service';
import { LookerExportService } from '../services/looker-export.service';

@Controller('attribution/analytics')
@UseGuards(JwtAuthGuard, RolesGuard, AttributionAccessGuard)
export class AttributionAnalyticsController {
  constructor(
    private readonly analyticsMetrics: AnalyticsMetricsService,
    private readonly lookerExport: LookerExportService,
  ) {}

  @Get('overview')
  async getOverview(@Query() query: AttributionFilterDto, @CurrentUser() user: any) {
    const scope = resolveAttributionScope(user);
    const data = await this.analyticsMetrics.getOverviewDashboard(query, scope);
    return { message: 'Attribution overview fetched', data };
  }

  @Get('traffic-sources')
  async getTrafficSources(
    @Query() query: AttributionFilterDto,
    @CurrentUser() user: any,
  ) {
    const scope = resolveAttributionScope(user);
    const data = await this.analyticsMetrics.getTrafficSourcesReport(query, scope);
    return { message: 'Traffic sources report fetched', data };
  }

  @Get('sales-funnel')
  async getSalesFunnel(@Query() query: AttributionFilterDto, @CurrentUser() user: any) {
    const scope = resolveAttributionScope(user);
    const data = await this.analyticsMetrics.getSalesFunnelAnalytics(query, scope);
    return { message: 'Sales funnel analytics fetched', data };
  }

  @Get('roi')
  async getRoiReport(@Query() query: AttributionFilterDto, @CurrentUser() user: any) {
    const scope = resolveAttributionScope(user);
    const data = await this.analyticsMetrics.getRoiAndRevenueReport(query, scope);
    return { message: 'ROI & revenue report fetched', data };
  }

  @Get('events')
  async getEventsLog(@Query() query: AttributionFilterDto, @CurrentUser() user: any) {
    const scope = resolveAttributionScope(user);
    const data = await this.analyticsMetrics.getConversionEventsLog(query, scope);
    return { message: 'Conversion events fetched', data };
  }

  @Get('looker/:page')
  async getLookerFeed(
    @Param('page') page: string,
    @Query() query: AttributionFilterDto,
    @CurrentUser() user: any,
  ) {
    const scope = resolveAttributionScope(user);
    const data = await this.lookerExport.getLookerFeed(page, query, scope);
    return { message: `Looker Studio ${page} feed fetched`, data };
  }

  @Get('export')
  async exportCsv(
    @Query() query: AttributionFilterDto & { feed?: string },
    @CurrentUser() user: any,
    @Res() res: Response,
  ) {
    const scope = resolveAttributionScope(user);
    const feed = String(query.feed || 'acquisition').toLowerCase();
    let rows: any[] = [];

    if (feed === 'paid_media') {
      const paid: any = await this.lookerExport.getLookerFeed('paid_media', query, scope);
      rows = paid.campaigns || paid.channels || [];
    } else if (feed === 'roi') {
      const roi = await this.analyticsMetrics.getRoiAndRevenueReport(query, scope);
      rows = roi.byChannel || [];
    } else if (feed === 'seo') {
      const seo: any = await this.lookerExport.getLookerFeed('seo', query, scope);
      rows = seo.ga4OrganicTraffic || [];
    } else {
      const traffic = await this.analyticsMetrics.getTrafficSourcesReport(query, scope);
      rows = traffic.rows || [];
    }

    const csv = this.lookerExport.toCsvString(rows);
    const filename = `hiverift-${feed}-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }
}
