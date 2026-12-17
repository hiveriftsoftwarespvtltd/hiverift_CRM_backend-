import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import {
  LeadAttribution,
  LeadAttributionDocument,
} from '../schemas/lead-attribution.schema';
import {
  AttributionTouchpoint,
  AttributionTouchpointDocument,
} from '../schemas/attribution-touchpoint.schema';
import {
  TrackingIntegrationConfig,
  TrackingIntegrationConfigDocument,
} from '../schemas/tracking-integration-config.schema';
import { CampaignSpendLog, CampaignSpendLogDocument } from '../schemas/campaign-spend-log.schema';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { AttributionUserScope } from '../guards/attribution-access.guard';
import { AnalyticsMetricsService } from './analytics-metrics.service';

@Injectable()
export class LookerExportService {
  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(LeadAttribution.name)
    private readonly attributionModel: Model<LeadAttributionDocument>,
    @InjectModel(AttributionTouchpoint.name)
    private readonly touchpointModel: Model<AttributionTouchpointDocument>,
    @InjectModel(TrackingIntegrationConfig.name)
    private readonly integrationModel: Model<TrackingIntegrationConfigDocument>,
    @InjectModel(CampaignSpendLog.name)
    private readonly spendModel: Model<CampaignSpendLogDocument>,
    private readonly analyticsMetrics: AnalyticsMetricsService,
  ) {}

  private async getDataFreshnessAndUnmatched(start: Date, end: Date) {
    const [
      lastTouch,
      lastLead,
      lastSpend,
      ga4Cfg,
      gscCfg,
      totalLeadsInRange,
      attributedLeadsCount,
      unassignedAttrCount,
    ] = await Promise.all([
      this.touchpointModel.findOne({}, { timestamp: 1 }).sort({ timestamp: -1 }).lean(),
      this.leadModel.findOne({}, { createdAt: 1 }).sort({ createdAt: -1 }).lean(),
      this.spendModel.findOne({}, { createdAt: 1 }).sort({ createdAt: -1 }).lean(),
      this.integrationModel.findOne({ provider: 'ga4' }, { lastSyncAt: 1, connectionStatus: 1 }).lean(),
      this.integrationModel.findOne({ provider: 'gsc' }, { lastSyncAt: 1, connectionStatus: 1 }).lean(),
      this.leadModel.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      this.attributionModel.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      this.attributionModel.countDocuments({
        createdAt: { $gte: start, $lte: end },
        'lastNonDirectTouch.canonicalChannel': { $in: ['direct_unknown', 'other_unassigned'] },
      }),
    ]);

    const missingAttrCount = Math.max(0, totalLeadsInRange - attributedLeadsCount);

    return {
      dataFreshness: {
        generatedAt: new Date().toISOString(),
        lastTouchpointAt: (lastTouch as any)?.timestamp || null,
        lastLeadCreatedAt: (lastLead as any)?.createdAt || null,
        lastSpendLoggedAt: (lastSpend as any)?.createdAt || null,
        ga4ConnectionStatus: (ga4Cfg as any)?.connectionStatus || 'pending_connection',
        ga4LastSyncAt: (ga4Cfg as any)?.lastSyncAt || null,
        gscConnectionStatus: (gscCfg as any)?.connectionStatus || 'pending_connection',
        gscLastSyncAt: (gscCfg as any)?.lastSyncAt || null,
      },
      unmatchedRecords: {
        leadsWithoutAttributionDoc: missingAttrCount,
        directOrUnassignedLeads: unassignedAttrCount,
        totalUnmatched: missingAttrCount + unassignedAttrCount,
      },
    };
  }

  async getLookerFeed(
    pageKey: string,
    query: AttributionFilterDto,
    scope: AttributionUserScope,
  ) {
    const cleanPage = String(pageKey || 'executive').toLowerCase().trim();
    const range = this.analyticsMetrics.resolveDateRange(query);
    const meta = await this.getDataFreshnessAndUnmatched(range.start, range.end);

    if (cleanPage === 'executive') {
      const overview = await this.analyticsMetrics.getOverviewDashboard(query, scope);
      return {
        page: 'executive',
        dateRange: overview.dateRange,
        kpis: overview.kpis,
        dailyTrend: overview.charts.trafficTrend,
        channelSummary: overview.charts.trafficSourceDistribution,
        ...meta,
      };
    }

    if (cleanPage === 'acquisition') {
      const traffic = await this.analyticsMetrics.getTrafficSourcesReport(query, scope);
      return {
        page: 'acquisition',
        dateRange: traffic.dateRange,
        rows: traffic.rows,
        ...meta,
      };
    }

    if (cleanPage === 'paid_media') {
      const roi = await this.analyticsMetrics.getRoiAndRevenueReport(query, scope);
      const paidChannels = new Set(['facebook_ads', 'instagram_ads', 'meta_ads', 'google_ads']);
      return {
        page: 'paid_media',
        dateRange: roi.dateRange,
        campaigns: roi.byCampaign,
        channels: roi.byChannel.filter(
          (c: any) =>
            paidChannels.has(c.channel) ||
            String(c.channel).toLowerCase().includes('ads') ||
            c.spend > 0,
        ),
        ...meta,
      };
    }

    if (cleanPage === 'seo') {
      const traffic = await this.analyticsMetrics.getTrafficSourcesReport(query, scope);
      const organicRows = (traffic.rows || []).filter((r: any) =>
        ['google_organic_search', 'google_business_profile'].includes(r.channel),
      );
      return {
        page: 'seo',
        dateRange: traffic.dateRange,
        // Strictly separated per master prompt §15 & §18:
        searchConsole: traffic.searchConsole,
        ga4OrganicTraffic: organicRows,
        ...meta,
      };
    }

    if (cleanPage === 'sales_funnel') {
      const funnel = await this.analyticsMetrics.getSalesFunnelAnalytics(query, scope);
      return {
        page: 'sales_funnel',
        dateRange: funnel.dateRange,
        stages: funnel.stages,
        velocity: funnel.velocity,
        pipelineAging: funnel.pipelineAging,
        ownerPerformance: funnel.ownerPerformance,
        rejectionReasons: funnel.rejectionReasons,
        campaignConversion: funnel.campaignConversion,
        ...meta,
      };
    }

    const overview = await this.analyticsMetrics.getOverviewDashboard(query, scope);
    return { page: 'executive', dateRange: overview.dateRange, kpis: overview.kpis, ...meta };
  }

  toCsvString(rows: any[]): string {
    if (!Array.isArray(rows) || rows.length === 0) return '';
    // Strip any accidental PII keys defensively before building CSV headers
    const piiBlacklist = new Set([
      'name',
      'phone',
      'email',
      'company',
      'address',
      'notes',
      'leadName',
      'leadEmail',
      'leadPhone',
      'customerName',
      'customerPhone',
      'customerEmail',
    ]);
    const keys = Object.keys(rows[0]).filter((k) => !piiBlacklist.has(k));
    const escape = (v: any) => {
      if (v === null || v === undefined) return 'N/A';
      const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
      return `"${s.replace(/"/g, '""')}"`;
    };
    const header = keys.map(escape).join(',');
    const lines = rows.map((row) => keys.map((k) => escape(row[k])).join(','));
    return [header, ...lines].join('\n');
  }
}
