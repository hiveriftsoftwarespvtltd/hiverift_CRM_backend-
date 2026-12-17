import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import { Deal, DealDocument, DealStage } from '../../deals/schemas/deal.schema';
import { Payment, PaymentDocument } from '../../payments/schemas/payment.schema';
import { Invoice, InvoiceDocument } from '../../invoices/schemas/invoice.schema';
import { Quotation, QuotationDocument } from '../../quotations/schemas/quotation.schema';
import {
  LeadAttribution,
  LeadAttributionDocument,
} from '../schemas/lead-attribution.schema';
import {
  AttributionTouchpoint,
  AttributionTouchpointDocument,
} from '../schemas/attribution-touchpoint.schema';
import { CampaignSpendLog, CampaignSpendLogDocument } from '../schemas/campaign-spend-log.schema';
import {
  ExternalAnalyticsMetric,
  ExternalAnalyticsMetricDocument,
} from '../schemas/external-analytics-metric.schema';
import { TrackingEvent, TrackingEventDocument } from '../schemas/tracking-event.schema';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { AttributionUserScope } from '../guards/attribution-access.guard';
import { APPROVED_CHANNEL_LABELS } from './channel-classifier.service';

export interface DateRangeResolved {
  start: Date;
  end: Date;
  startYmd: string;
  endYmd: string;
  preset: string;
}

@Injectable()
export class AnalyticsMetricsService {
  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(Deal.name) private readonly dealModel: Model<DealDocument>,
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Invoice.name) private readonly invoiceModel: Model<InvoiceDocument>,
    @InjectModel(Quotation.name) private readonly quotationModel: Model<QuotationDocument>,
    @InjectModel(LeadAttribution.name)
    private readonly attributionModel: Model<LeadAttributionDocument>,
    @InjectModel(AttributionTouchpoint.name)
    private readonly touchpointModel: Model<AttributionTouchpointDocument>,
    @InjectModel(CampaignSpendLog.name)
    private readonly spendModel: Model<CampaignSpendLogDocument>,
    @InjectModel(ExternalAnalyticsMetric.name)
    private readonly externalMetricModel: Model<ExternalAnalyticsMetricDocument>,
    @InjectModel(TrackingEvent.name)
    private readonly trackingEventModel: Model<TrackingEventDocument>,
  ) {}

  safeRatio(numerator: number, denominator: number): number | null {
    if (!denominator || denominator <= 0 || !Number.isFinite(numerator)) return null;
    return Number((numerator / denominator).toFixed(2));
  }

  private toIstYmd(d: Date): string {
    const istMs = d.getTime() + 330 * 60 * 1000;
    return new Date(istMs).toISOString().slice(0, 10);
  }

  resolveDateRange(query: AttributionFilterDto): DateRangeResolved {
    const preset = (query.preset || (query.startDate || query.endDate ? 'custom' : 'last_30_days')).toLowerCase();
    const now = new Date();
    const todayIst = this.toIstYmd(now);
    let startYmd = todayIst;
    let endYmd = todayIst;

    const shiftYmd = (ymd: string, deltaDays: number) => {
      const dt = new Date(`${ymd}T00:00:00.000Z`);
      dt.setUTCDate(dt.getUTCDate() + deltaDays);
      return dt.toISOString().slice(0, 10);
    };

    if (preset === 'today') {
      startYmd = todayIst;
      endYmd = todayIst;
    } else if (preset === 'yesterday') {
      startYmd = shiftYmd(todayIst, -1);
      endYmd = startYmd;
    } else if (preset === 'last_7_days') {
      startYmd = shiftYmd(todayIst, -6);
      endYmd = todayIst;
    } else if (preset === 'last_30_days') {
      startYmd = shiftYmd(todayIst, -29);
      endYmd = todayIst;
    } else if (preset === 'this_month') {
      startYmd = `${todayIst.slice(0, 7)}-01`;
      endYmd = todayIst;
    } else if (preset === 'last_month') {
      const [y, m] = todayIst.split('-').map(Number);
      const prevEnd = new Date(Date.UTC(y, m - 1, 0));
      const prevStart = new Date(Date.UTC(y, m - 2, 1));
      startYmd = prevStart.toISOString().slice(0, 10);
      endYmd = prevEnd.toISOString().slice(0, 10);
    } else if (preset === 'this_year') {
      startYmd = `${todayIst.slice(0, 4)}-01-01`;
      endYmd = todayIst;
    } else {
      if (query.startDate) startYmd = String(query.startDate).slice(0, 10);
      else startYmd = shiftYmd(todayIst, -29);
      if (query.endDate) endYmd = String(query.endDate).slice(0, 10);
      else endYmd = todayIst;
    }

    return {
      start: new Date(`${startYmd}T00:00:00.000+05:30`),
      end: new Date(`${endYmd}T23:59:59.999+05:30`),
      startYmd,
      endYmd,
      preset,
    };
  }

  private async getFilteredCohortLeads(
    query: AttributionFilterDto,
    scope: AttributionUserScope,
    range: DateRangeResolved,
  ): Promise<{
    leads: any[];
    attrMap: Map<string, any>;
  }> {
    const leadMatch: Record<string, any> = {
      isArchived: { $ne: true },
      createdAt: { $gte: range.start, $lte: range.end },
    };

    if (scope.isSalesRep && Types.ObjectId.isValid(scope.userId)) {
      const uid = new Types.ObjectId(scope.userId);
      leadMatch.$or = [{ assignedTo: uid }, { assignedTo: scope.userId }, { createdBy: uid }];
    } else if (query.ownerId && Types.ObjectId.isValid(query.ownerId)) {
      const oid = new Types.ObjectId(query.ownerId);
      leadMatch.$or = [{ assignedTo: oid }, { assignedTo: query.ownerId }];
    }

    if (query.originType) leadMatch.originType = query.originType;
    if (query.status) leadMatch.status = query.status;
    if (query.serviceCategory) leadMatch.serviceCategory = query.serviceCategory;

    const leads = await this.leadModel
      .find(leadMatch, {
        _id: 1,
        leadId: 1,
        marketingReference: 1,
        source: 1,
        platform: 1,
        originType: 1,
        campaignId: 1,
        campaignName: 1,
        utmSource: 1,
        utmMedium: 1,
        utmCampaign: 1,
        status: 1,
        isConverted: 1,
        clientRef: 1,
        estimatedValue: 1,
        assignedTo: 1,
        lostReason: 1,
        qualification: 1,
        appointmentBookedAt: 1,
        followups: 1,
        serviceCategory: 1,
        statusUpdatedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .populate('assignedTo', 'name email')
      .lean();

    const leadIds = leads.map((l: any) => l._id);
    const attrDocs = await this.attributionModel
      .find({ leadObjectId: { $in: leadIds } })
      .lean();
    const attrMap = new Map<string, any>(
      attrDocs.map((a: any) => [String(a.leadObjectId), a]),
    );

    // Filter by source/medium/channel/campaign from LeadAttribution or Lead fields
    const filteredLeads = leads.filter((l: any) => {
      const attr = attrMap.get(String(l._id));
      const touch = attr?.lastNonDirectTouch || attr?.firstTouch || {};
      const lChannel = touch.canonicalChannel || this.fallbackChannelFromLead(l);
      const lSource = (touch.source || l.utmSource || l.source || 'direct').toLowerCase();
      const lMedium = (touch.medium || l.utmMedium || '(none)').toLowerCase();
      const lCampaign = (touch.campaign || l.campaignName || l.utmCampaign || '').toLowerCase();

      if (query.channel && lChannel !== query.channel) return false;
      if (query.source && lSource !== query.source.toLowerCase()) return false;
      if (query.medium && lMedium !== query.medium.toLowerCase()) return false;
      if (query.campaign && !lCampaign.includes(query.campaign.toLowerCase())) return false;
      return true;
    });

    return { leads: filteredLeads, attrMap };
  }

  private fallbackChannelFromLead(l: any): string {
    const src = String(l?.source || '').toLowerCase();
    const plat = String(l?.platform || '').toLowerCase();
    if (src === 'meta' || src.includes('facebook') || plat === 'fb') {
      return plat === 'ig' || plat === 'instagram' ? 'instagram_ads' : 'facebook_ads';
    }
    if (src === 'google' || plat === 'google_ads') return 'google_ads';
    if (src === 'whatsapp') return 'whatsapp_campaign';
    if (src === 'referral') return 'referral';
    if (src === 'website') return 'direct_unknown';
    return 'other';
  }

  private resolveLeadChannelKey(lead: any, attr?: any): {
    canonicalChannel: string;
    source: string;
    medium: string;
    campaign: string;
  } {
    const touch = attr?.lastNonDirectTouch || attr?.firstTouch;
    const canonicalChannel = touch?.canonicalChannel || this.fallbackChannelFromLead(lead);
    const source = (touch?.source || lead.utmSource || lead.source || 'direct').toLowerCase();
    const medium = (touch?.medium || lead.utmMedium || '(none)').toLowerCase();
    const campaign = touch?.campaign || lead.campaignName || lead.utmCampaign || '(unattributed)';
    return { canonicalChannel, source, medium, campaign };
  }

  private async getRevenueLookupForLeads(leads: any[]): Promise<{
    bookedByLead: Map<string, number>;
    collectedByLead: Map<string, number>;
    wonDealsByLead: Map<string, number>;
    paymentEventsByLead: Map<string, number>;
  }> {
    const bookedByLead = new Map<string, number>();
    const collectedByLead = new Map<string, number>();
    const wonDealsByLead = new Map<string, number>();
    const paymentEventsByLead = new Map<string, number>();

    if (!leads.length) {
      return { bookedByLead, collectedByLead, wonDealsByLead, paymentEventsByLead };
    }

    const leadIds = leads.map((l: any) => l._id);
    const clientToLead = new Map<string, string>();
    const clientIds: Types.ObjectId[] = [];
    for (const l of leads) {
      if (l.clientRef) {
        const cStr = String(l.clientRef);
        clientToLead.set(cStr, String(l._id));
        if (Types.ObjectId.isValid(cStr)) {
          clientIds.push(new Types.ObjectId(cStr));
        }
      }
    }

    const paymentFilter =
      clientIds.length > 0
        ? { $or: [{ lead: { $in: leadIds } }, { client: { $in: clientIds } }] }
        : { lead: { $in: leadIds } };

    const [deals, quotations, payments, invoices] = await Promise.all([
      this.dealModel
        .find({ lead: { $in: leadIds } }, { lead: 1, amount: 1, stage: 1 })
        .lean(),
      this.quotationModel
        .find(
          { lead: { $in: leadIds }, status: 'accepted', isLatest: true },
          { lead: 1, totalAmount: 1 },
        )
        .lean(),
      this.paymentModel
        .find(paymentFilter, { lead: 1, client: 1, invoiceAmount: 1, receivedAmount: 1, status: 1 })
        .lean(),
      this.invoiceModel
        .find(paymentFilter, { lead: 1, client: 1, total: 1, amountPaid: 1, status: 1 })
        .lean(),
    ]);

    for (const d of deals as any[]) {
      const k = String(d.lead);
      if (d.stage === DealStage.CLOSED_WON) {
        wonDealsByLead.set(k, (wonDealsByLead.get(k) || 0) + 1);
        bookedByLead.set(k, Math.max(bookedByLead.get(k) || 0, Number(d.amount) || 0));
      }
    }
    for (const q of quotations as any[]) {
      const k = String(q.lead);
      bookedByLead.set(k, Math.max(bookedByLead.get(k) || 0, Number(q.totalAmount) || 0));
    }
    for (const p of payments as any[]) {
      const k = p.lead ? String(p.lead) : clientToLead.get(String(p.client));
      if (!k) continue;
      if ((Number(p.receivedAmount) || 0) > 0) {
        collectedByLead.set(k, (collectedByLead.get(k) || 0) + (Number(p.receivedAmount) || 0));
        paymentEventsByLead.set(k, (paymentEventsByLead.get(k) || 0) + 1);
      }
      if ((Number(p.invoiceAmount) || 0) > 0 && p.status !== 'cancelled') {
        bookedByLead.set(k, Math.max(bookedByLead.get(k) || 0, Number(p.invoiceAmount) || 0));
      }
    }
    for (const inv of invoices as any[]) {
      const k = inv.lead ? String(inv.lead) : clientToLead.get(String(inv.client));
      if (!k) continue;
      if ((Number(inv.amountPaid) || 0) > 0 && !collectedByLead.has(k)) {
        collectedByLead.set(k, (collectedByLead.get(k) || 0) + (Number(inv.amountPaid) || 0));
      }
      if ((Number(inv.total) || 0) > 0 && inv.status !== 'cancelled') {
        bookedByLead.set(k, Math.max(bookedByLead.get(k) || 0, Number(inv.total) || 0));
      }
    }

    return { bookedByLead, collectedByLead, wonDealsByLead, paymentEventsByLead };
  }

  private isLeadQualified(lead: any): boolean {
    if (lead?.qualification?.isQualified) return true;
    return ['requirement', 'quotation', 'negotiation', 'won'].includes(String(lead?.status || ''));
  }

  private hasLeadAppointment(lead: any): boolean {
    if (lead?.appointmentBookedAt) return true;
    if (Array.isArray(lead?.followups)) {
      return lead.followups.some((f: any) => f?.type === 'meeting');
    }
    return false;
  }

  async getOverviewDashboard(query: AttributionFilterDto, scope: AttributionUserScope) {
    const range = this.resolveDateRange(query);
    const { leads, attrMap } = await this.getFilteredCohortLeads(query, scope, range);

    const spendFilter: Record<string, any> = {
      date: { $gte: range.startYmd, $lte: range.endYmd },
    };
    if (query.channel) spendFilter.canonicalChannel = query.channel;
    if (query.source) spendFilter.source = query.source.toLowerCase();
    if (query.medium) spendFilter.medium = query.medium.toLowerCase();
    if (query.campaign) spendFilter.campaignName = new RegExp(query.campaign, 'i');

    const ga4Filter: Record<string, any> = {
      provider: 'ga4',
      date: { $gte: range.startYmd, $lte: range.endYmd },
    };
    if (query.channel) ga4Filter.canonicalChannel = query.channel;
    if (query.source) ga4Filter.source = query.source.toLowerCase();
    if (query.medium) ga4Filter.medium = query.medium.toLowerCase();
    if (query.campaign) ga4Filter.campaign = new RegExp(query.campaign, 'i');

    const tpFilter: Record<string, any> = {
      timestamp: { $gte: range.start, $lte: range.end },
      consentGranted: true,
    };
    if (query.channel) tpFilter.canonicalChannel = query.channel;
    if (query.source) tpFilter.source = query.source.toLowerCase();
    if (query.medium) tpFilter.medium = query.medium.toLowerCase();
    if (query.campaign) tpFilter.campaign = new RegExp(query.campaign, 'i');

    const [{ bookedByLead, collectedByLead, wonDealsByLead }, spendRows, ga4Rows, touchpointRows] =
      await Promise.all([
        this.getRevenueLookupForLeads(leads),
        this.spendModel.find(spendFilter).lean(),
        this.externalMetricModel.find(ga4Filter).lean(),
        this.touchpointModel.find(tpFilter, { timestamp: 1, visitorId: 1, canonicalChannel: 1, source: 1 }).lean(),
      ]);

    // GA4 Sessions & Users (if connected & synced), supplemented by first-party touchpoints count cleanly separated
    const ga4Sessions = ga4Rows.reduce((s: number, r: any) => s + (Number(r.sessions) || 0), 0);
    const ga4Users = ga4Rows.reduce((s: number, r: any) => s + (Number(r.users) || 0), 0);
    const uniqueFirstPartyVisitors = new Set(touchpointRows.map((t: any) => t.visitorId)).size;

    const totalWebsiteSessions = ga4Sessions > 0 ? ga4Sessions : touchpointRows.length;
    const totalUsers = ga4Users > 0 ? ga4Users : uniqueFirstPartyVisitors;

    let totalWebsiteLeads = 0;
    const totalUniqueLeads = leads.length;
    let qualifiedLeads = 0;
    let appointmentsBooked = 0;
    let wonDeals = 0;
    let bookedRevenue = 0;
    let collectedRevenue = 0;

    const byChannelMap = new Map<string, any>();
    const bySourceMap = new Map<string, any>();
    const byCampaignMap = new Map<string, any>();
    const byDayMap = new Map<string, any>();

    const ensureBucket = (map: Map<string, any>, key: string, defaults: Record<string, any>) => {
      if (!map.has(key)) map.set(key, { ...defaults });
      return map.get(key);
    };

    for (const lead of leads) {
      const lid = String(lead._id);
      const origin = lead.originType || (lead.metaLeadId ? 'meta_instant_form' : lead.googleLeadId ? 'google_ads_lead_form' : lead.source === 'website' ? 'website_form' : 'manual');
      if (origin === 'website_form' || lead.source === 'website') totalWebsiteLeads++;

      const isQualified = this.isLeadQualified(lead);
      const hasAppt = this.hasLeadAppointment(lead);
      const isWon = lead.status === 'won' || Boolean(lead.isConverted) || (wonDealsByLead.get(lid) || 0) > 0;
      if (isQualified) qualifiedLeads++;
      if (hasAppt) appointmentsBooked++;
      if (isWon) wonDeals++;

      const leadBooked = isWon
        ? Math.max(bookedByLead.get(lid) || 0, Number(lead.estimatedValue) || 0)
        : bookedByLead.get(lid) || 0;
      const leadCollected = collectedByLead.get(lid) || 0;
      bookedRevenue += leadBooked;
      collectedRevenue += leadCollected;

      const { canonicalChannel, source, campaign } = this.resolveLeadChannelKey(
        lead,
        attrMap.get(lid),
      );
      const ymd = this.toIstYmd(new Date(lead.createdAt));

      const chB = ensureBucket(byChannelMap, canonicalChannel, {
        channel: canonicalChannel,
        label: APPROVED_CHANNEL_LABELS[canonicalChannel] || canonicalChannel,
        sessions: 0,
        leads: 0,
        qualified: 0,
        won: 0,
        spend: 0,
        deliveryCost: 0,
        bookedRevenue: 0,
        collectedRevenue: 0,
      });
      chB.leads++;
      if (isQualified) chB.qualified++;
      if (isWon) chB.won++;
      chB.bookedRevenue += leadBooked;
      chB.collectedRevenue += leadCollected;

      const srcB = ensureBucket(bySourceMap, source, {
        source,
        leads: 0,
        qualified: 0,
        won: 0,
        revenue: 0,
      });
      srcB.leads++;
      if (isQualified) srcB.qualified++;
      if (isWon) srcB.won++;
      srcB.revenue += leadCollected || leadBooked;

      const campKey = `${canonicalChannel}::${String(campaign).trim().toLowerCase()}`;
      const cmpB = ensureBucket(byCampaignMap, campKey, {
        campaign,
        source,
        channel: canonicalChannel,
        leads: 0,
        qualified: 0,
        won: 0,
        spend: 0,
        revenue: 0,
      });
      cmpB.leads++;
      if (isQualified) cmpB.qualified++;
      if (isWon) cmpB.won++;
      cmpB.revenue += leadCollected || leadBooked;

      const dayB = ensureBucket(byDayMap, ymd, {
        date: ymd,
        sessions: 0,
        leads: 0,
        qualified: 0,
        won: 0,
        spend: 0,
        revenue: 0,
      });
      dayB.leads++;
      if (isQualified) dayB.qualified++;
      if (isWon) dayB.won++;
      dayB.revenue += leadCollected || leadBooked;
    }

    let totalAdSpend = 0;
    let totalDeliveryCost = 0;
    for (const sp of spendRows as any[]) {
      const amt = Number(sp.spendAmount) || 0;
      const del = Number(sp.deliveryCost) || 0;
      totalAdSpend += amt;
      totalDeliveryCost += del;

      const chB = ensureBucket(byChannelMap, sp.canonicalChannel || 'other', {
        channel: sp.canonicalChannel || 'other',
        label: APPROVED_CHANNEL_LABELS[sp.canonicalChannel] || sp.canonicalChannel || 'Other',
        sessions: 0,
        leads: 0,
        qualified: 0,
        won: 0,
        spend: 0,
        deliveryCost: 0,
        bookedRevenue: 0,
        collectedRevenue: 0,
      });
      chB.spend += amt;
      chB.deliveryCost += del;

      const dayB = ensureBucket(byDayMap, sp.date, {
        date: sp.date,
        sessions: 0,
        leads: 0,
        qualified: 0,
        won: 0,
        spend: 0,
        revenue: 0,
      });
      dayB.spend += amt;

      if (sp.campaignName) {
        const chKey = sp.canonicalChannel || 'other';
        const cmpKey = `${chKey}::${String(sp.campaignName).trim().toLowerCase()}`;
        const cmpB = ensureBucket(byCampaignMap, cmpKey, {
          campaign: sp.campaignName,
          source: (sp.source || chKey).toLowerCase(),
          channel: chKey,
          leads: 0,
          qualified: 0,
          won: 0,
          spend: 0,
          revenue: 0,
        });
        cmpB.spend += amt;
      }
    }

    // Merge GA4 or first-party sessions into day & channel buckets (never mixing GSC!)
    if (ga4Rows.length > 0) {
      for (const r of ga4Rows as any[]) {
        const sess = Number(r.sessions) || 0;
        const ch = r.canonicalChannel || 'direct_unknown';
        const chB = ensureBucket(byChannelMap, ch, {
          channel: ch,
          label: APPROVED_CHANNEL_LABELS[ch] || ch,
          sessions: 0,
          leads: 0,
          qualified: 0,
          won: 0,
          spend: 0,
          deliveryCost: 0,
          bookedRevenue: 0,
          collectedRevenue: 0,
        });
        chB.sessions += sess;

        const dayB = ensureBucket(byDayMap, r.date, {
          date: r.date,
          sessions: 0,
          leads: 0,
          qualified: 0,
          won: 0,
          spend: 0,
          revenue: 0,
        });
        dayB.sessions += sess;
      }
    } else {
      for (const t of touchpointRows as any[]) {
        const ch = t.canonicalChannel || 'direct_unknown';
        const ymd = this.toIstYmd(new Date(t.timestamp || t.date || Date.now()));
        const chB = ensureBucket(byChannelMap, ch, {
          channel: ch,
          label: APPROVED_CHANNEL_LABELS[ch] || ch,
          sessions: 0,
          leads: 0,
          qualified: 0,
          won: 0,
          spend: 0,
          deliveryCost: 0,
          bookedRevenue: 0,
          collectedRevenue: 0,
        });
        chB.sessions++;
        const dayB = ensureBucket(byDayMap, ymd, {
          date: ymd,
          sessions: 0,
          leads: 0,
          qualified: 0,
          won: 0,
          spend: 0,
          revenue: 0,
        });
        dayB.sessions++;
      }
    }

    const grossProfit = collectedRevenue - totalAdSpend - totalDeliveryCost;
    const bookedGrossProfit = bookedRevenue - totalAdSpend - totalDeliveryCost;
    const channelArray = Array.from(byChannelMap.values())
      .map((c) => ({
        ...c,
        cpl: this.safeRatio(c.spend, c.leads),
        cpql: this.safeRatio(c.spend, c.qualified),
        cac: this.safeRatio(c.spend, c.won),
        roas: this.safeRatio(c.collectedRevenue || c.bookedRevenue, c.spend),
      }))
      .sort((a, b) => b.leads - a.leads || b.spend - a.spend || b.sessions - a.sessions);

    const campaignPerformance = Array.from(byCampaignMap.values())
      .map((c) => ({
        ...c,
        cpl: this.safeRatio(c.spend, c.leads),
        cpql: this.safeRatio(c.spend, c.qualified),
        roas: this.safeRatio(c.revenue, c.spend),
      }))
      .sort((a, b) => b.leads - a.leads)
      .slice(0, 20);

    const trendSeries = Array.from(byDayMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        roas: this.safeRatio(d.revenue, d.spend),
      }));
    const funnel = await this.buildFunnelStages(leads);

    return {
      dateRange: { startYmd: range.startYmd, endYmd: range.endYmd, preset: range.preset },
      dataSourceStatus: {
        ga4Connected: ga4Rows.length > 0,
        sessionMetricSource: ga4Rows.length > 0 ? 'ga4' : 'first_party_touchpoints',
      },
      channels: channelArray,
      kpis: {
        totalWebsiteSessions,
        totalUsers,
        totalWebsiteLeads,
        totalUniqueLeads,
        qualifiedLeads,
        appointmentsBooked,
        wonDeals,
        totalAdSpend: Number(totalAdSpend.toFixed(2)),
        bookedRevenue: Number(bookedRevenue.toFixed(2)),
        collectedRevenue: Number(collectedRevenue.toFixed(2)),
        cpl: this.safeRatio(totalAdSpend, totalUniqueLeads),
        cpql: this.safeRatio(totalAdSpend, qualifiedLeads),
        cac: this.safeRatio(totalAdSpend, wonDeals),
        paidMediaCac: this.safeRatio(totalAdSpend, wonDeals),
        fullyLoadedCac: this.safeRatio(totalAdSpend + totalDeliveryCost, wonDeals),
        deliveryCost: Number(totalDeliveryCost.toFixed(2)),
        grossProfit: Number(grossProfit.toFixed(2)),
        bookedGrossProfit: Number(bookedGrossProfit.toFixed(2)),
        roas: this.safeRatio(collectedRevenue > 0 ? collectedRevenue : bookedRevenue, totalAdSpend),
      },
      charts: {
        trafficTrend: trendSeries,
        trafficSourceDistribution: channelArray.map((c) => ({
          name: c.label,
          channel: c.channel,
          sessions: c.sessions,
          leads: c.leads,
        })),
        leadsBySource: Array.from(bySourceMap.values()).sort((a, b) => b.leads - a.leads),
        campaignPerformance,
        qualifiedComparison: channelArray.map((c) => ({
          name: c.label,
          totalLeads: c.leads,
          qualifiedLeads: c.qualified,
          wonDeals: c.won,
        })),
        salesConversionFunnel: funnel,
        revenueByChannel: channelArray.map((c) => ({
          name: c.label,
          bookedRevenue: c.bookedRevenue,
          collectedRevenue: c.collectedRevenue,
        })),
        spendVsRevenue: channelArray.map((c) => ({
          name: c.label,
          spend: c.spend,
          revenue: c.collectedRevenue || c.bookedRevenue,
        })),
        cplCpqlComparison: channelArray.map((c) => ({
          name: c.label,
          cpl: c.cpl,
          cpql: c.cpql,
        })),
        roasComparison: channelArray.map((c) => ({
          name: c.label,
          roas: c.roas,
        })),
      },
    };
  }

  private async buildFunnelStages(leads: any[]) {
    const leadIds = leads.map((l: any) => l._id);
    const [quotations, deals] = await Promise.all([
      leadIds.length
        ? this.quotationModel.distinct('lead', { lead: { $in: leadIds } })
        : Promise.resolve([]),
      leadIds.length
        ? this.dealModel.find({ lead: { $in: leadIds } }, { lead: 1, stage: 1 }).lean()
        : Promise.resolve([]),
    ]);
    const quoLeadSet = new Set(quotations.map((id: any) => String(id)));
    const dealMap = new Map<string, string>();
    for (const d of deals as any[]) {
      dealMap.set(String(d.lead), d.stage);
    }

    const counts = {
      newLeads: 0,
      contactedLeads: 0,
      qualifiedLeads: 0,
      appointmentsBooked: 0,
      proposalQuotation: 0,
      negotiation: 0,
      closedWon: 0,
      closedLost: 0,
    };

    for (const lead of leads) {
      const lid = String(lead._id);
      const st = String(lead.status || 'new').toLowerCase();
      const dealSt = dealMap.get(lid);

      counts.newLeads++;
      if (!['new', 'assigned'].includes(st)) counts.contactedLeads++;
      if (this.isLeadQualified(lead) || dealSt === DealStage.QUALIFICATION || dealSt === DealStage.PROPOSAL_SENT || dealSt === DealStage.NEGOTIATION || dealSt === DealStage.CLOSED_WON) {
        counts.qualifiedLeads++;
      }
      if (this.hasLeadAppointment(lead)) counts.appointmentsBooked++;
      if (['quotation', 'negotiation', 'won'].includes(st) || quoLeadSet.has(lid) || dealSt === DealStage.PROPOSAL_SENT) {
        counts.proposalQuotation++;
      }
      if (st === 'negotiation' || st === 'won' || dealSt === DealStage.NEGOTIATION || dealSt === DealStage.CLOSED_WON) {
        counts.negotiation++;
      }
      if (st === 'won' || lead.isConverted || dealSt === DealStage.CLOSED_WON) {
        counts.closedWon++;
      } else if (st === 'lost' || dealSt === DealStage.CLOSED_LOST) {
        counts.closedLost++;
      }
    }

    const total = Math.max(1, counts.newLeads);
    return [
      { stage: 'New Leads', count: counts.newLeads, conversionRate: 100 },
      { stage: 'Contacted Leads', count: counts.contactedLeads, conversionRate: Number(((counts.contactedLeads / total) * 100).toFixed(1)) },
      { stage: 'Qualified Leads', count: counts.qualifiedLeads, conversionRate: Number(((counts.qualifiedLeads / total) * 100).toFixed(1)) },
      { stage: 'Appointments Booked', count: counts.appointmentsBooked, conversionRate: Number(((counts.appointmentsBooked / total) * 100).toFixed(1)) },
      { stage: 'Proposal / Quotation', count: counts.proposalQuotation, conversionRate: Number(((counts.proposalQuotation / total) * 100).toFixed(1)) },
      { stage: 'Negotiation', count: counts.negotiation, conversionRate: Number(((counts.negotiation / total) * 100).toFixed(1)) },
      { stage: 'Closed Won', count: counts.closedWon, conversionRate: Number(((counts.closedWon / total) * 100).toFixed(1)) },
      { stage: 'Closed Lost', count: counts.closedLost, conversionRate: Number(((counts.closedLost / total) * 100).toFixed(1)) },
    ];
  }

  async getTrafficSourcesReport(query: AttributionFilterDto, scope: AttributionUserScope) {
    const range = this.resolveDateRange(query);
    const { leads, attrMap } = await this.getFilteredCohortLeads(query, scope, range);
    const leadIds = leads.map((l: any) => l._id);

    const ga4SrcFilter: Record<string, any> = {
      provider: 'ga4',
      date: { $gte: range.startYmd, $lte: range.endYmd },
    };
    const tpSrcFilter: Record<string, any> = {
      timestamp: { $gte: range.start, $lte: range.end },
      consentGranted: true,
    };
    if (query.channel) {
      ga4SrcFilter.canonicalChannel = query.channel;
      tpSrcFilter.canonicalChannel = query.channel;
    }
    if (query.source) {
      ga4SrcFilter.source = query.source.toLowerCase();
      tpSrcFilter.source = query.source.toLowerCase();
    }
    if (query.medium) {
      ga4SrcFilter.medium = query.medium.toLowerCase();
      tpSrcFilter.medium = query.medium.toLowerCase();
    }
    if (query.campaign) {
      const rx = new RegExp(query.campaign, 'i');
      ga4SrcFilter.campaign = rx;
      tpSrcFilter.campaign = rx;
    }

    const [{ bookedByLead, collectedByLead }, ga4Rows, gscRows, touchpoints] = await Promise.all([
      this.getRevenueLookupForLeads(leads),
      this.externalMetricModel.find(ga4SrcFilter).lean(),
      this.externalMetricModel
        .find({ provider: 'gsc', date: { $gte: range.startYmd, $lte: range.endYmd } })
        .lean(),
      this.touchpointModel.find(tpSrcFilter).lean(),
    ]);

    const drilldownMap = new Map<string, any>();
    const addRow = (keyObj: {
      channel: string;
      source: string;
      medium: string;
      campaign: string;
      landingPath: string;
    }) => {
      const k = `${keyObj.channel}|${keyObj.source}|${keyObj.medium}|${keyObj.campaign}|${keyObj.landingPath}`;
      if (!drilldownMap.has(k)) {
        drilldownMap.set(k, {
          ...keyObj,
          channelLabel: APPROVED_CHANNEL_LABELS[keyObj.channel] || keyObj.channel,
          sessions: 0,
          users: 0,
          engagedSessions: 0,
          leads: 0,
          qualifiedLeads: 0,
          wonDeals: 0,
          revenue: 0,
          conversionRate: null,
        });
      }
      return drilldownMap.get(k);
    };

    if (ga4Rows.length > 0) {
      for (const r of ga4Rows as any[]) {
        const b = addRow({
          channel: r.canonicalChannel || 'direct_unknown',
          source: r.source || 'direct',
          medium: r.medium || '(none)',
          campaign: r.campaign || '(not set)',
          landingPath: r.landingPath || '/',
        });
        b.sessions += Number(r.sessions) || 0;
        b.users += Number(r.users) || 0;
        b.engagedSessions += Number(r.engagedSessions) || 0;
      }
    } else {
      const visitorSet = new Map<string, Set<string>>();
      for (const tp of touchpoints as any[]) {
        const keyObj = {
          channel: tp.canonicalChannel || 'direct_unknown',
          source: tp.source || 'direct',
          medium: tp.medium || '(none)',
          campaign: tp.campaign || '(not set)',
          landingPath: tp.landingPath || '/',
        };
        const k = `${keyObj.channel}|${keyObj.source}|${keyObj.medium}|${keyObj.campaign}|${keyObj.landingPath}`;
        const b = addRow(keyObj);
        b.sessions++;
        if (!visitorSet.has(k)) visitorSet.set(k, new Set());
        visitorSet.get(k)!.add(tp.visitorId);
        b.users = visitorSet.get(k)!.size;
      }
    }

    for (const lead of leads) {
      const lid = String(lead._id);
      const attr = attrMap.get(lid);
      const touch = attr?.lastNonDirectTouch || attr?.firstTouch;
      const key = this.resolveLeadChannelKey(lead, attr);
      const b = addRow({
        channel: key.canonicalChannel,
        source: key.source,
        medium: key.medium,
        campaign: key.campaign,
        landingPath: touch?.landingPath || lead.landingPath || '(native)',
      });
      b.leads++;
      if (this.isLeadQualified(lead)) b.qualifiedLeads++;
      if (lead.status === 'won' || lead.isConverted) b.wonDeals++;
      b.revenue += collectedByLead.get(lid) || bookedByLead.get(lid) || (lead.status === 'won' ? Number(lead.estimatedValue) || 0 : 0);
    }

    const rows = Array.from(drilldownMap.values())
      .map((r) => ({
        ...r,
        conversionRate: this.safeRatio(r.leads * 100, r.sessions),
      }))
      .sort((a, b) => b.leads - a.leads || b.sessions - a.sessions);

    // Search Console strictly separated (NEVER merged into sessions!)
    const gscTotals = gscRows.reduce(
      (acc: any, r: any) => {
        acc.clicks += Number(r.clicks) || 0;
        acc.impressions += Number(r.impressions) || 0;
        acc.posWeighted += (Number(r.position) || 0) * (Number(r.impressions) || 1);
        return acc;
      },
      { clicks: 0, impressions: 0, posWeighted: 0 },
    );

    const organicLeads = leads.filter((l: any) => {
      const k = this.resolveLeadChannelKey(l, attrMap.get(String(l._id)));
      return k.canonicalChannel === 'google_organic_search';
    }).length;

    return {
      dateRange: { startYmd: range.startYmd, endYmd: range.endYmd, preset: range.preset },
      rows,
      searchConsole: {
        connected: gscRows.length > 0,
        clicks: gscTotals.clicks,
        impressions: gscTotals.impressions,
        ctr: this.safeRatio(gscTotals.clicks * 100, gscTotals.impressions),
        averagePosition:
          gscTotals.impressions > 0
            ? Number((gscTotals.posWeighted / gscTotals.impressions).toFixed(2))
            : null,
        crmGoogleOrganicLeads: organicLeads,
        note: 'Google Search Console metrics represent Google Search visibility only and are never combined with GA4 all-channel sessions.',
      },
    };
  }

  async getSalesFunnelAnalytics(query: AttributionFilterDto, scope: AttributionUserScope) {
    const range = this.resolveDateRange(query);
    const { leads, attrMap } = await this.getFilteredCohortLeads(query, scope, range);
    const stages = await this.buildFunnelStages(leads);

    let responseSumHrs = 0;
    let responseCount = 0;
    let stageAgeSumHrs = 0;
    let stageAgeCount = 0;

    const ownerMap = new Map<string, any>();
    const rejectionMap = new Map<string, number>();
    const agingBuckets = { '0-3_days': 0, '4-7_days': 0, '8-14_days': 0, '15+_days': 0 };
    const campaignCohortMap = new Map<string, any>();
    const nowMs = Date.now();

    for (const lead of leads) {
      const createdMs = new Date(lead.createdAt).getTime();
      const updatedMs = new Date(lead.statusUpdatedAt || lead.updatedAt || lead.createdAt).getTime();

      if (lead.status !== 'new' && updatedMs > createdMs) {
        responseSumHrs += (updatedMs - createdMs) / 3600000;
        responseCount++;
      }
      stageAgeSumHrs += Math.max(0, (nowMs - updatedMs) / 3600000);
      stageAgeCount++;

      if (!['won', 'lost'].includes(lead.status)) {
        const ageDays = (nowMs - createdMs) / (24 * 3600000);
        if (ageDays <= 3) agingBuckets['0-3_days']++;
        else if (ageDays <= 7) agingBuckets['4-7_days']++;
        else if (ageDays <= 14) agingBuckets['8-14_days']++;
        else agingBuckets['15+_days']++;
      }

      if (lead.status === 'lost') {
        const reason = lead.lostReason?.trim() || 'Not specified';
        rejectionMap.set(reason, (rejectionMap.get(reason) || 0) + 1);
      }

      const ownerName = scope.maskPii
        ? 'Sales Team'
        : lead.assignedTo?.name || 'Unassigned';
      if (!ownerMap.has(ownerName)) {
        ownerMap.set(ownerName, { owner: ownerName, total: 0, qualified: 0, won: 0, lost: 0 });
      }
      const oB = ownerMap.get(ownerName);
      oB.total++;
      if (this.isLeadQualified(lead)) oB.qualified++;
      if (lead.status === 'won' || lead.isConverted) oB.won++;
      else if (lead.status === 'lost') oB.lost++;

      const key = this.resolveLeadChannelKey(lead, attrMap.get(String(lead._id)));
      if (!campaignCohortMap.has(key.campaign)) {
        campaignCohortMap.set(key.campaign, {
          campaign: key.campaign,
          channel: APPROVED_CHANNEL_LABELS[key.canonicalChannel] || key.canonicalChannel,
          total: 0,
          qualified: 0,
          won: 0,
        });
      }
      const cB = campaignCohortMap.get(key.campaign);
      cB.total++;
      if (this.isLeadQualified(lead)) cB.qualified++;
      if (lead.status === 'won' || lead.isConverted) cB.won++;
    }

    return {
      dateRange: { startYmd: range.startYmd, endYmd: range.endYmd, preset: range.preset },
      stages,
      velocity: {
        avgResponseTimeHours:
          responseCount > 0 ? Number((responseSumHrs / responseCount).toFixed(1)) : null,
        avgTimeInStageHours:
          stageAgeCount > 0 ? Number((stageAgeSumHrs / stageAgeCount).toFixed(1)) : null,
      },
      pipelineAging: agingBuckets,
      rejectionReasons: Array.from(rejectionMap.entries())
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count),
      ownerPerformance: Array.from(ownerMap.values()).map((o) => ({
        ...o,
        winRate: this.safeRatio(o.won * 100, o.total),
      })),
      campaignConversion: Array.from(campaignCohortMap.values())
        .map((c) => ({
          ...c,
          qualifiedRate: this.safeRatio(c.qualified * 100, c.total),
          winRate: this.safeRatio(c.won * 100, c.total),
        }))
        .sort((a, b) => b.total - a.total),
    };
  }

  async getRoiAndRevenueReport(query: AttributionFilterDto, scope: AttributionUserScope) {
    const overview = await this.getOverviewDashboard(query, scope);
    const range = this.resolveDateRange(query);

    const payMatch: Record<string, any> = {
      receivedAmount: { $gt: 0 },
      receivedDate: { $gte: range.start, $lte: range.end },
    };
    if (scope.isSalesRep && Types.ObjectId.isValid(scope.userId)) {
      const uid = new Types.ObjectId(scope.userId);
      const salesLeads = await this.leadModel
        .find({ $or: [{ assignedTo: uid }, { assignedTo: scope.userId }, { createdBy: uid }] }, { _id: 1, clientRef: 1 })
        .lean();
      const sLeadIds = salesLeads.map((l: any) => l._id);
      const sClientIds = salesLeads.map((l: any) => l.clientRef).filter(Boolean);
      payMatch.$or = [
        { createdBy: uid },
        ...(sLeadIds.length ? [{ lead: { $in: sLeadIds } }] : []),
        ...(sClientIds.length ? [{ client: { $in: sClientIds } }] : []),
      ];
    }

    // Period-based collected payments (separated cleanly from lead-created cohorts per PDF Page 8!)
    const periodPayments = await this.paymentModel
      .aggregate([
        { $match: payMatch },
        {
          $group: {
            _id: null,
            collectedInPeriod: { $sum: '$receivedAmount' },
            count: { $sum: 1 },
          },
        },
      ]);

    const spendByChannel = overview.charts.revenueByChannel.map((revRow: any) => {
      const spendRow = overview.charts.spendVsRevenue.find((s: any) => s.name === revRow.name);
      const qRow = overview.charts.qualifiedComparison.find((q: any) => q.name === revRow.name);
      const cplRow = overview.charts.cplCpqlComparison.find((c: any) => c.name === revRow.name);
      const roasRow = overview.charts.roasComparison.find((r: any) => r.name === revRow.name);

      const spend = spendRow?.spend || 0;
      const leadsCount = qRow?.totalLeads || 0;
      const qualified = qRow?.qualifiedLeads || 0;
      const won = qRow?.wonDeals || 0;

      return {
        channel: revRow.name,
        spend,
        uniqueLeads: leadsCount,
        qualifiedLeads: qualified,
        newCustomers: won,
        bookedRevenue: revRow.bookedRevenue || 0,
        collectedRevenue: revRow.collectedRevenue || 0,
        cpl: cplRow?.cpl ?? null,
        cpql: cplRow?.cpql ?? null,
        cac: this.safeRatio(spend, won),
        roas: roasRow?.roas ?? null,
      };
    });

    return {
      dateRange: overview.dateRange,
      summary: overview.kpis,
      periodCashCollected: {
        amount: periodPayments[0]?.collectedInPeriod || 0,
        paymentCount: periodPayments[0]?.count || 0,
      },
      byChannel: spendByChannel,
      byCampaign: overview.charts.campaignPerformance,
    };
  }

  async getConversionEventsLog(query: AttributionFilterDto, scope: AttributionUserScope) {
    const range = this.resolveDateRange(query);
    const baseScope: Record<string, any> = {
      eventTimestamp: { $gte: range.start, $lte: range.end },
    };
    if (scope.isSalesRep && Types.ObjectId.isValid(scope.userId)) {
      const uid = new Types.ObjectId(scope.userId);
      const ownedLeadIds = await this.leadModel.distinct('_id', {
        $or: [{ assignedTo: uid }, { assignedTo: scope.userId }, { createdBy: uid }],
      });
      baseScope.leadObjectId = { $in: ownedLeadIds };
    }
    const filter: Record<string, any> = { ...baseScope };
    if (query.status) filter.eventName = query.status;
    if (query.channel) filter.canonicalChannel = query.channel;
    if (query.originType) filter.eventOrigin = query.originType;
    if (query.source) filter.source = query.source.toLowerCase();
    if (query.medium) filter.medium = query.medium.toLowerCase();
    if (query.campaign) filter.campaign = new RegExp(query.campaign, 'i');

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const [summaryByEvent, items, total] = await Promise.all([
      this.trackingEventModel.aggregate([
        { $match: baseScope },
        {
          $group: {
            _id: '$eventName',
            count: { $sum: 1 },
            ga4Sent: { $sum: { $cond: [{ $eq: ['$ga4Status', 'sent'] }, 1, 0] } },
            capiSent: { $sum: { $cond: [{ $eq: ['$capiStatus', 'sent'] }, 1, 0] } },
          },
        },
        { $sort: { count: -1 } },
      ]),
      this.trackingEventModel
        .find(filter)
        .sort({ eventTimestamp: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.trackingEventModel.countDocuments(filter),
    ]);

    return {
      dateRange: { startYmd: range.startYmd, endYmd: range.endYmd, preset: range.preset },
      summaryByEvent: summaryByEvent.map((s: any) => ({
        eventName: s._id,
        count: s.count,
        ga4Sent: s.ga4Sent,
        capiSent: s.capiSent,
      })),
      items: scope.maskPii
        ? items.map((e: any) => ({
            eventId: e.eventId,
            eventName: e.eventName,
            eventOrigin: e.eventOrigin,
            crmLeadId: e.crmLeadId || null,
            canonicalChannel: e.canonicalChannel,
            source: e.source,
            campaign: e.campaign,
            serviceCategory: e.serviceCategory,
            formType: e.formType,
            ga4Status: e.ga4Status,
            capiStatus: e.capiStatus,
            eventTimestamp: e.eventTimestamp,
          }))
        : items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }
}
