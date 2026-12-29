import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  MarketingLeadTracking,
  MarketingLeadTrackingDocument,
} from './schemas/marketing-lead-tracking.schema';
import {
  MarketingFilterQueryDto,
  MarketingSearchQueryDto,
} from './dto/marketing-query.dto';
import { MARKETING_STATUSES } from './utils/marketing-status-mapper.util';
import {
  MARKETING_PUBLIC_FIELDS,
  MarketingLeadPublicRecord,
  escapeCsvCell,
  serializeMarketingTrackingRecord,
} from './utils/marketing-allowlist.util';
import { AuditService } from '../audit/audit.service';

@Injectable()
export class MarketingService {
  constructor(
    @InjectModel(MarketingLeadTracking.name)
    private readonly trackingModel: Model<MarketingLeadTrackingDocument>,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  private parseBoundaryDate(value: string | undefined, boundary: 'start' | 'end'): Date | null {
    if (!value) return null;
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const suffix = boundary === 'start' ? 'T00:00:00.000+05:30' : 'T23:59:59.999+05:30';
      const parsed = new Date(`${trimmed}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private buildBaseMatch(query: MarketingFilterQueryDto): Record<string, any> {
    const match: Record<string, any> = {
      is_deleted: false,
      is_archived: { $ne: true },
    };

    const start = this.parseBoundaryDate(query.startDate, 'start');
    const end = this.parseBoundaryDate(query.endDate, 'end');
    if (start || end) {
      match.lead_created_at = {};
      if (start) match.lead_created_at.$gte = start;
      if (end) match.lead_created_at.$lte = end;
    }

    if (query.source) {
      match.source = query.source.toLowerCase();
    }
    if (query.platform) {
      match.platform = query.platform;
    }
    if (query.campaignId === '__unattributed__') {
      match.$and = [
        ...(match.$and || []),
        { $or: [{ campaign_id: { $exists: false } }, { campaign_id: null }, { campaign_id: '' }] },
      ];
    } else if (query.campaignId) {
      match.campaign_id = query.campaignId;
    }
    if (query.campaignName === 'Unattributed / Organic') {
      match.$and = [
        ...(match.$and || []),
        { $or: [{ campaign_name: { $exists: false } }, { campaign_name: null }, { campaign_name: '' }] },
      ];
    } else if (query.campaignName) {
      match.campaign_name = query.campaignName;
    }
    if (query.status) {
      match.current_status = query.status;
    }
    if (query.search && query.search.trim()) {
      const escaped = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      match.$and = [
        ...(match.$and || []),
        {
          $or: [
            { lead_name: rx },
            { crm_lead_id: rx },
            { marketing_reference: rx },
            { platform_lead_id: rx },
            { campaign_name: rx },
            { campaign_id: rx },
            { adset_name: rx },
            { ad_name: rx },
            { current_status: rx },
            { source: rx },
            { platform: rx },
          ],
        },
      ];
    }

    return match;
  }

  async getSummary(query: MarketingFilterQueryDto) {
    const match = this.buildBaseMatch(query);

    const [
      totalLeads,
      statusGroups,
      sourceGroups,
      platformGroups,
      dailyGroups,
      latestSyncDoc,
    ] = await Promise.all([
      this.trackingModel.countDocuments(match),
      this.trackingModel.aggregate([
        { $match: match },
        { $group: { _id: '$current_status', count: { $sum: 1 } } },
      ]),
      this.trackingModel.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$source',
            count: { $sum: 1 },
            converted: {
              $sum: { $cond: [{ $eq: ['$current_status', 'Converted'] }, 1, 0] },
            },
          },
        },
        { $sort: { count: -1 } },
      ]),
      this.trackingModel.aggregate([
        { $match: match },
        { $group: { _id: '$platform', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.trackingModel.aggregate([
        { $match: match },
        {
          $group: {
            _id: {
              $dateToString: {
                format: '%Y-%m-%d',
                date: '$lead_created_at',
                timezone: 'Asia/Kolkata',
              },
            },
            total: { $sum: 1 },
            converted: {
              $sum: { $cond: [{ $eq: ['$current_status', 'Converted'] }, 1, 0] },
            },
            interested: {
              $sum: { $cond: [{ $eq: ['$current_status', 'Interested'] }, 1, 0] },
            },
            followup: {
              $sum: { $cond: [{ $eq: ['$current_status', 'Follow-up'] }, 1, 0] },
            },
          },
        },
        { $sort: { _id: -1 } },
        { $limit: 90 },
      ]),
      this.trackingModel
        .findOne({ is_deleted: false }, { last_synced_at: 1 })
        .sort({ last_synced_at: -1 })
        .lean(),
    ]);

    const statusBreakdown: Record<string, number> = {};
    for (const s of MARKETING_STATUSES) {
      statusBreakdown[s] = 0;
    }
    for (const grp of statusGroups) {
      if (grp?._id && Object.prototype.hasOwnProperty.call(statusBreakdown, grp._id)) {
        statusBreakdown[grp._id] = grp.count;
      }
    }

    const conversionRate =
      totalLeads > 0 ? Number(((statusBreakdown['Converted'] / totalLeads) * 100).toFixed(2)) : 0;

    return {
      totalLeads,
      conversionRate,
      statusBreakdown,
      sourceBreakdown: sourceGroups.map((s: any) => ({
        source: s._id || 'other',
        count: s.count,
        converted: s.converted || 0,
      })),
      platformBreakdown: platformGroups.map((p: any) => ({
        platform: p._id || 'unknown',
        count: p.count,
      })),
      dateWiseTrend: dailyGroups.map((d: any) => ({
        date: d._id,
        total: d.total,
        converted: d.converted || 0,
        interested: d.interested || 0,
        followup: d.followup || 0,
      })),
      lastSyncedAt: latestSyncDoc?.last_synced_at || null,
    };
  }

  async getCampaignPerformance(query: MarketingFilterQueryDto) {
    const match = this.buildBaseMatch(query);

    const rows = await this.trackingModel.aggregate([
      { $match: match },
      {
        $group: {
          _id: {
            source: '$source',
            platform: '$platform',
            campaign_id: { $ifNull: ['$campaign_id', ''] },
            campaign_name: { $ifNull: ['$campaign_name', 'Unattributed / Organic'] },
          },
          totalLeads: { $sum: 1 },
          newCount: { $sum: { $cond: [{ $eq: ['$current_status', 'New'] }, 1, 0] } },
          contactedCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Contacted'] }, 1, 0] } },
          interestedCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Interested'] }, 1, 0] } },
          followupCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Follow-up'] }, 1, 0] } },
          holdCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Hold'] }, 1, 0] } },
          coldCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Cold'] }, 1, 0] } },
          lostCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Lost'] }, 1, 0] } },
          convertedCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Converted'] }, 1, 0] } },
          invalidCount: { $sum: { $cond: [{ $eq: ['$current_status', 'Invalid'] }, 1, 0] } },
          latestLeadAt: { $max: '$lead_created_at' },
        },
      },
      { $sort: { totalLeads: -1, latestLeadAt: -1 } },
      { $limit: 200 },
    ]);

    return rows.map((r: any) => ({
      source: r._id.source || 'other',
      platform: r._id.platform || 'unknown',
      campaign_id: r._id.campaign_id || null,
      campaign_name: r._id.campaign_name || 'Unattributed / Organic',
      totalLeads: r.totalLeads,
      conversionRate:
        r.totalLeads > 0 ? Number(((r.convertedCount / r.totalLeads) * 100).toFixed(2)) : 0,
      statusCounts: {
        New: r.newCount,
        Contacted: r.contactedCount,
        Interested: r.interestedCount,
        'Follow-up': r.followupCount,
        Hold: r.holdCount,
        Cold: r.coldCount,
        Lost: r.lostCount,
        Converted: r.convertedCount,
        Invalid: r.invalidCount,
      },
      latestLeadAt: r.latestLeadAt,
    }));
  }

  async getLeads(query: MarketingFilterQueryDto): Promise<{
    items: MarketingLeadPublicRecord[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const match = this.buildBaseMatch(query);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const projection: Record<string, 1> = {};
    for (const field of MARKETING_PUBLIC_FIELDS) {
      projection[field] = 1;
    }

    const [docs, total] = await Promise.all([
      this.trackingModel
        .find(match, projection)
        .sort({ lead_created_at: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.trackingModel.countDocuments(match),
    ]);

    return {
      items: docs.map((d) => serializeMarketingTrackingRecord(d)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Exact-ID search only (CRM Lead ID or Marketing Reference Number).
   * Partial/name/phone/email queries are strictly rejected at DTO and service levels.
   */
  async searchExactLead(query: MarketingSearchQueryDto): Promise<MarketingLeadPublicRecord> {
    const normalized = String(query.q || '').trim().toUpperCase();
    const projection: Record<string, 1> = {};
    for (const field of MARKETING_PUBLIC_FIELDS) {
      projection[field] = 1;
    }

    const doc = await this.trackingModel
      .findOne(
        {
          is_deleted: false,
          $or: [
            { crm_lead_id: normalized },
            { marketing_reference: normalized },
            { platform_lead_id: normalized },
          ],
        },
        projection,
      )
      .lean();

    if (!doc) {
      throw new NotFoundException('No tracking record found for the specified identifier');
    }

    return serializeMarketingTrackingRecord(doc);
  }

  canUserExport(user: any): boolean {
    const role = String(user?.role || '').trim().toLowerCase();
    if (['admin', 'management', 'super_admin', 'superadmin'].includes(role)) {
      return true;
    }
    return Boolean(user?.canExportMarketingReports);
  }

  async exportCsv(
    query: MarketingFilterQueryDto,
    user: any,
    ip?: string,
  ): Promise<{ csv: string; filename: string; count: number }> {
    if (!this.canUserExport(user)) {
      throw new ForbiddenException(
        'Marketing report export permission is not enabled for your account',
      );
    }

    const match = this.buildBaseMatch(query);
    const projection: Record<string, 1> = {};
    for (const field of MARKETING_PUBLIC_FIELDS) {
      projection[field] = 1;
    }

    const docs = await this.trackingModel
      .find(match, projection)
      .sort({ lead_created_at: -1 })
      .limit(10_000)
      .lean();

    const safeRows = docs.map((d) => serializeMarketingTrackingRecord(d));
    const header = MARKETING_PUBLIC_FIELDS.join(',');
    const lines = safeRows.map((row) =>
      MARKETING_PUBLIC_FIELDS.map((field) => escapeCsvCell((row as any)[field])).join(','),
    );
    const csv = [header, ...lines].join('\r\n');
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `marketing-lead-report-${dateStamp}.csv`;

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'EXPORT_MARKETING_REPORT',
        module: 'marketing',
        newValue: {
          filters: {
            startDate: query.startDate || null,
            endDate: query.endDate || null,
            source: query.source || null,
            platform: query.platform || null,
            campaignId: query.campaignId || null,
            status: query.status || null,
          },
          exportedCount: safeRows.length,
        },
        ip,
        description: `Exported ${safeRows.length} anonymised marketing lead rows`,
      });
    }

    return { csv, filename, count: safeRows.length };
  }
}
