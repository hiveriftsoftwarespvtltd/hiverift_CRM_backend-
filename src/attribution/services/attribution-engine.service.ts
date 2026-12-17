import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import {
  LeadAttribution,
  LeadAttributionDocument,
  TouchSnapshot,
} from '../schemas/lead-attribution.schema';
import {
  AttributionTouchpoint,
  AttributionTouchpointDocument,
} from '../schemas/attribution-touchpoint.schema';
import { TrackingEvent, TrackingEventDocument } from '../schemas/tracking-event.schema';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import {
  ChannelClassifierService,
  ClassifiedTouch,
  RawAttributionSignal,
} from './channel-classifier.service';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { AttributionUserScope } from '../guards/attribution-access.guard';

@Injectable()
export class AttributionEngineService {
  private readonly logger = new Logger(AttributionEngineService.name);

  constructor(
    @InjectModel(LeadAttribution.name)
    private readonly attributionModel: Model<LeadAttributionDocument>,
    @InjectModel(AttributionTouchpoint.name)
    private readonly touchpointModel: Model<AttributionTouchpointDocument>,
    @InjectModel(TrackingEvent.name)
    private readonly trackingEventModel: Model<TrackingEventDocument>,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    private readonly classifier: ChannelClassifierService,
    private readonly configService: ConfigService,
  ) {}

  getConfiguredWindowDays(): number {
    const raw = Number(this.configService.get<string>('ATTRIBUTION_WINDOW_DAYS') || 90);
    return Number.isFinite(raw) && raw >= 7 && raw <= 365 ? raw : 90;
  }

  private toTouchSnapshot(classified: ClassifiedTouch): TouchSnapshot {
    return {
      source: classified.source,
      medium: classified.medium,
      canonicalChannel: classified.canonicalChannel,
      campaign: classified.campaign,
      content: classified.content,
      term: classified.term,
      utmId: classified.utmId,
      landingPath: classified.landingPath,
      referrerHost: classified.referrerHost,
      gclid: classified.gclid,
      gbraid: classified.gbraid,
      wbraid: classified.wbraid,
      fbclid: classified.fbclid,
      adId: classified.adId,
      adsetId: classified.adsetId,
      placement: classified.placement,
      isDirect: classified.isDirect,
      timestamp: classified.timestamp,
    };
  }

  /**
   * Computes First Touch (immutable once set within lookback window),
   * Latest Touch (always updates), and Last Non-Direct Touch (never overwritten by direct).
   */
  resolveMultiTouchState(
    touches: ClassifiedTouch[],
    windowDays = this.getConfiguredWindowDays(),
    referenceTime = new Date(),
  ): {
    firstTouch?: TouchSnapshot;
    latestTouch?: TouchSnapshot;
    lastNonDirectTouch?: TouchSnapshot;
  } {
    if (!touches.length) return {};
    const cutoffMs = referenceTime.getTime() - windowDays * 24 * 60 * 60 * 1000;
    const sorted = [...touches]
      .filter((t) => new Date(t.timestamp).getTime() >= cutoffMs)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    const eligible = sorted.length > 0 ? sorted : [touches[touches.length - 1]];
    const firstNonDirect = eligible.find((t) => !t.isDirect) || eligible[0];
    const latest = eligible[eligible.length - 1];
    const nonDirectList = eligible.filter((t) => !t.isDirect);
    const lastNonDirect =
      nonDirectList.length > 0 ? nonDirectList[nonDirectList.length - 1] : firstNonDirect;

    return {
      firstTouch: this.toTouchSnapshot(firstNonDirect),
      latestTouch: this.toTouchSnapshot(latest),
      lastNonDirectTouch: this.toTouchSnapshot(lastNonDirect),
    };
  }

  /**
   * Attaches or updates multi-touch attribution on a CRM Lead idempotently.
   * Respects First-Touch immutability and never lets Direct overwrite Last Non-Direct Touch.
   */
  async attachAttributionToLead(params: {
    lead: LeadDocument | any;
    originType: string;
    visitorId?: string;
    signal?: RawAttributionSignal;
    consentStatus?: string;
    consentVersion?: string;
    consentSignals?: Record<string, string>;
  }): Promise<LeadAttributionDocument | null> {
    const { lead, originType, visitorId, signal } = params;
    if (!lead?._id || !lead?.leadId) return null;

    const leadObjId = typeof lead._id === 'string' ? new Types.ObjectId(lead._id) : lead._id;
    const windowDays = this.getConfiguredWindowDays();
    const now = new Date();
    const cutoffDate = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

    // 1. Gather any existing visitor touchpoints inside lookback window (for website visitors)
    const cleanVisitorId = visitorId?.trim() || lead.visitorId?.trim() || undefined;
    let visitorTouches: AttributionTouchpointDocument[] = [];
    if (cleanVisitorId) {
      visitorTouches = await this.touchpointModel
        .find({
          visitorId: cleanVisitorId,
          timestamp: { $gte: cutoffDate },
        })
        .sort({ timestamp: 1 })
        .exec();

      // Bind anonymous visitor touchpoints in window to this Lead
      await this.touchpointModel.updateMany(
        { visitorId: cleanVisitorId, timestamp: { $gte: cutoffDate }, leadObjectId: { $exists: false } },
        { $set: { leadObjectId: leadObjId, crmLeadId: lead.leadId } },
      );
    }

    // 2. Also inspect existing LeadAttribution (to preserve immutable firstTouch on repeat submissions)
    const existingAttribution = await this.attributionModel.findOne({ leadObjectId: leadObjId }).lean();

    // 3. Classify fallback/explicit signal directly attached to Lead or Webhook submission
    const currentClassified = this.classifier.classifyTouch({
      source: signal?.source || lead.utmSource || lead.source,
      medium: signal?.medium || lead.utmMedium || (originType === 'meta_instant_form' ? 'paid_social' : undefined),
      campaign: signal?.campaign || lead.utmCampaign || lead.campaignName || lead.campaignId,
      content: signal?.content || lead.utmContent || lead.adName,
      term: signal?.term || lead.utmTerm || lead.adSetName,
      utmId: signal?.utmId || lead.utmId || lead.campaignId,
      landingPath: signal?.landingPath || lead.landingPath,
      referrer: signal?.referrer,
      referrerHost: signal?.referrerHost || lead.referrerHost,
      gclid: signal?.gclid || lead.gclid,
      gbraid: signal?.gbraid || lead.gbraid,
      wbraid: signal?.wbraid || lead.wbraid,
      fbclid: signal?.fbclid || lead.fbclid,
      adId: signal?.adId || lead.adId,
      adsetId: signal?.adsetId || lead.adSetId,
      placement: signal?.placement || lead.placement,
      originType,
      timestamp: signal?.timestamp || lead.createdAt || now,
    });

    // If visitor had no prior touchpoints (e.g., native lead or fresh form payload), persist a touchpoint for timeline completeness
    if (visitorTouches.length === 0 && (originType === 'meta_instant_form' || originType === 'google_ads_lead_form' || !currentClassified.isDirect || cleanVisitorId)) {
      await new this.touchpointModel({
        visitorId: cleanVisitorId || `lead_${lead.leadId}`,
        leadObjectId: leadObjId,
        crmLeadId: lead.leadId,
        ...currentClassified,
        consentGranted: params.consentStatus !== 'denied',
      }).save();
    }

    const journeyTouches: ClassifiedTouch[] = [
      ...visitorTouches.map((tp) => ({
        source: tp.source,
        medium: tp.medium,
        canonicalChannel: tp.canonicalChannel,
        rawSource: tp.rawSource,
        rawMedium: tp.rawMedium,
        campaign: tp.campaign,
        content: tp.content,
        term: tp.term,
        utmId: tp.utmId,
        landingPath: tp.landingPath,
        referrerHost: tp.referrerHost,
        gclid: tp.gclid,
        gbraid: tp.gbraid,
        wbraid: tp.wbraid,
        fbclid: tp.fbclid,
        adId: tp.adId,
        adsetId: tp.adsetId,
        placement: tp.placement,
        isDirect: tp.isDirect,
        timestamp: new Date(tp.timestamp),
      })),
      currentClassified,
    ];

    const computed = this.resolveMultiTouchState(journeyTouches, windowDays, now);

    // IMMUTABILITY RULE: Never overwrite existing firstTouch once attributed
    const finalFirstTouch = existingAttribution?.firstTouch || computed.firstTouch;
    const finalLatestTouch = computed.latestTouch || existingAttribution?.latestTouch;
    // Direct / Unknown must NEVER overwrite an existing Last Non-Direct Touch
    const finalLastNonDirect =
      !computed.lastNonDirectTouch?.isDirect
        ? computed.lastNonDirectTouch
        : existingAttribution?.lastNonDirectTouch || computed.lastNonDirectTouch;

    const attributionMethod =
      originType === 'meta_instant_form'
        ? 'meta_native_webhook'
        : originType === 'google_ads_lead_form'
          ? 'google_ads_webhook'
          : visitorTouches.length > 0
            ? 'first_party_multi_touch'
            : 'first_party_utm';

    const updatePayload: Record<string, any> = {
      leadObjectId: leadObjId,
      crmLeadId: String(lead.leadId).toUpperCase(),
      visitorId: cleanVisitorId,
      originType,
      firstTouch: finalFirstTouch,
      latestTouch: finalLatestTouch,
      lastNonDirectTouch: finalLastNonDirect,
      attributionWindowDays: windowDays,
      consentStatus: params.consentStatus || existingAttribution?.consentStatus || (originType.includes('instant') ? 'platform_native' : 'granted'),
      consentVersion: params.consentVersion || existingAttribution?.consentVersion || '1.0',
      consentSignals: params.consentSignals || existingAttribution?.consentSignals,
      consentTimestamp: params.consentSignals ? now : existingAttribution?.consentTimestamp,
      attributionMethod,
    };

    const savedAttr = await this.attributionModel
      .findOneAndUpdate(
        { leadObjectId: leadObjId },
        { $set: updatePayload },
        { upsert: true, returnDocument: 'after' },
      )
      .exec();

    // Also link attributionRef + normalized click/utm fields onto Lead document safely
    await this.leadModel.updateOne(
      { _id: leadObjId },
      {
        $set: {
          attributionRef: savedAttr._id,
          originType,
          ...(cleanVisitorId && !lead.visitorId ? { visitorId: cleanVisitorId } : {}),
          ...(finalLastNonDirect?.landingPath && !lead.landingPath ? { landingPath: finalLastNonDirect.landingPath } : {}),
          ...(finalLastNonDirect?.referrerHost && !lead.referrerHost ? { referrerHost: finalLastNonDirect.referrerHost } : {}),
          ...(finalLastNonDirect?.gclid && !lead.gclid ? { gclid: finalLastNonDirect.gclid } : {}),
          ...(finalLastNonDirect?.gbraid && !lead.gbraid ? { gbraid: finalLastNonDirect.gbraid } : {}),
          ...(finalLastNonDirect?.wbraid && !lead.wbraid ? { wbraid: finalLastNonDirect.wbraid } : {}),
          ...(finalLastNonDirect?.fbclid && !lead.fbclid ? { fbclid: finalLastNonDirect.fbclid } : {}),
        },
      },
    );

    return savedAttr;
  }

  /**
   * Lists attributed leads with strict RBAC:
   * - Admin / Sales Head: full/team access
   * - Sales Employee: assigned/created leads ONLY
   * - Marketing role: zero customer PII returned (crmLeadId, marketingReference, attribution & stage only)
   */
  async listAttributedLeads(query: AttributionFilterDto, scope: AttributionUserScope) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const leadFilter: Record<string, any> = { isArchived: { $ne: true } };

    // Sales Employee strict isolation
    if (scope.isSalesRep && Types.ObjectId.isValid(scope.userId)) {
      const uid = new Types.ObjectId(scope.userId);
      leadFilter.$or = [
        { assignedTo: uid },
        { assignedTo: scope.userId },
        { createdBy: uid },
        { createdBy: scope.userId },
      ];
    } else if (query.ownerId && Types.ObjectId.isValid(query.ownerId)) {
      const oId = new Types.ObjectId(query.ownerId);
      leadFilter.$or = [{ assignedTo: oId }, { assignedTo: query.ownerId }];
    }

    if (query.originType) leadFilter.originType = query.originType;
    if (query.status) leadFilter.status = query.status;
    if (query.serviceCategory) leadFilter.serviceCategory = query.serviceCategory;

    if (query.startDate || query.endDate) {
      leadFilter.createdAt = {};
      if (query.startDate) leadFilter.createdAt.$gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        leadFilter.createdAt.$lte = end;
      }
    }

    if (query.search?.trim()) {
      const regex = new RegExp(query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchConds: any[] = [
        { leadId: regex },
        { marketingReference: regex },
        { campaignName: regex },
        { utmCampaign: regex },
      ];
      if (!scope.maskPii) {
        searchConds.push({ name: regex }, { phone: regex }, { company: regex });
      }
      if (leadFilter.$or) {
        leadFilter.$and = [{ $or: leadFilter.$or }, { $or: searchConds }];
        delete leadFilter.$or;
      } else {
        leadFilter.$or = searchConds;
      }
    }

    // Channel/source/medium/campaign filter across attribution or Lead
    const attrFilter: Record<string, any> = {};
    if (query.channel) attrFilter['lastNonDirectTouch.canonicalChannel'] = query.channel;
    if (query.source) attrFilter['lastNonDirectTouch.source'] = query.source.toLowerCase();
    if (query.medium) attrFilter['lastNonDirectTouch.medium'] = query.medium.toLowerCase();
    if (query.campaign) {
      attrFilter['lastNonDirectTouch.campaign'] = new RegExp(
        query.campaign.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        'i',
      );
    }

    if (Object.keys(attrFilter).length > 0) {
      const matchingAttrIds = await this.attributionModel.distinct('leadObjectId', attrFilter);
      leadFilter._id = { $in: matchingAttrIds };
    }

    const projection = scope.maskPii
      ? {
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
          utmContent: 1,
          utmTerm: 1,
          utmId: 1,
          status: 1,
          isConverted: 1,
          qualification: 1,
          appointmentBookedAt: 1,
          serviceCategory: 1,
          estimatedValue: 1,
          createdAt: 1,
          statusUpdatedAt: 1,
        }
      : '-messages -metaRawData';

    const leadQuery = this.leadModel
      .find(leadFilter)
      .select(projection)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    if (!scope.maskPii) {
      leadQuery.populate('assignedTo', 'name email role');
    }

    const [leads, total] = await Promise.all([
      leadQuery.lean(),
      this.leadModel.countDocuments(leadFilter),
    ]);

    const leadIds = leads.map((l: any) => l._id);
    const attributions = await this.attributionModel
      .find({ leadObjectId: { $in: leadIds } })
      .lean();
    const attrMap = new Map(attributions.map((a: any) => [String(a.leadObjectId), a]));

    const items = leads.map((lead: any) => {
      const attr = attrMap.get(String(lead._id)) || null;
      return {
        ...(scope.maskPii
          ? {
              leadId: lead.leadId,
              marketingReference: lead.marketingReference,
              source: lead.source,
              platform: lead.platform,
              originType: lead.originType || 'manual',
              status: lead.status,
              isConverted: Boolean(lead.isConverted),
              isQualified: Boolean(lead.qualification?.isQualified),
              appointmentBookedAt: lead.appointmentBookedAt || null,
              serviceCategory: lead.serviceCategory || null,
              createdAt: lead.createdAt,
            }
          : {
              _id: lead._id,
              leadId: lead.leadId,
              name: lead.name,
              company: lead.company,
              phone: lead.phone,
              email: lead.email,
              assignedTo: lead.assignedTo,
              source: lead.source,
              platform: lead.platform,
              originType: lead.originType || 'manual',
              status: lead.status,
              estimatedValue: lead.estimatedValue || 0,
              isConverted: Boolean(lead.isConverted),
              isQualified: Boolean(lead.qualification?.isQualified),
              appointmentBookedAt: lead.appointmentBookedAt || null,
              serviceCategory: lead.serviceCategory || null,
              createdAt: lead.createdAt,
            }),
        attribution: attr,
      };
    });

    return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  /**
   * Returns complete attribution + chronological touchpoints + conversion events for one Lead.
   */
  async getLeadAttributionDetail(leadIdOrObjectId: string, scope: AttributionUserScope) {
    const query = Types.ObjectId.isValid(leadIdOrObjectId)
      ? { _id: new Types.ObjectId(leadIdOrObjectId) }
      : { leadId: String(leadIdOrObjectId).trim().toUpperCase() };

    const lead: any = await this.leadModel.findOne(query).lean();
    if (!lead) throw new NotFoundException('Lead not found');

    if (scope.isSalesRep) {
      const assignedStr = lead.assignedTo ? String(lead.assignedTo) : '';
      const createdStr = lead.createdBy ? String(lead.createdBy) : '';
      if (assignedStr !== scope.userId && createdStr !== scope.userId) {
        throw new ForbiddenException('You do not have access to this lead attribution record');
      }
    }

    const [attribution, touchpoints, events] = await Promise.all([
      this.attributionModel.findOne({ leadObjectId: lead._id }).lean(),
      this.touchpointModel
        .find({
          $or: [
            { leadObjectId: lead._id },
            ...(lead.visitorId ? [{ visitorId: lead.visitorId }] : []),
          ],
        })
        .sort({ timestamp: 1 })
        .lean(),
      this.trackingEventModel
        .find({
          $or: [
            { leadObjectId: lead._id },
            ...(lead.visitorId ? [{ visitorId: lead.visitorId }] : []),
          ],
        })
        .sort({ eventTimestamp: 1 })
        .lean(),
    ]);

    return {
      leadSummary: scope.maskPii
        ? {
            leadId: lead.leadId,
            marketingReference: lead.marketingReference,
            originType: lead.originType || 'manual',
            source: lead.source,
            platform: lead.platform,
            status: lead.status,
            isQualified: Boolean(lead.qualification?.isQualified),
            appointmentBookedAt: lead.appointmentBookedAt || null,
            createdAt: lead.createdAt,
          }
        : {
            _id: lead._id,
            leadId: lead.leadId,
            name: lead.name,
            originType: lead.originType || 'manual',
            source: lead.source,
            platform: lead.platform,
            metaLeadId: lead.metaLeadId || null,
            googleLeadId: lead.googleLeadId || null,
            formId: lead.formId || null,
            formName: lead.formName || null,
            status: lead.status,
            qualification: lead.qualification || null,
            appointmentBookedAt: lead.appointmentBookedAt || null,
            createdAt: lead.createdAt,
          },
      attribution,
      touchpoints,
      events,
    };
  }

  /**
   * Backfills baseline LeadAttribution snapshots for existing historical CRM Leads
   * strictly from stored CRM source/platform/campaign fields (never fabricating web sessions).
   */
  async syncExistingLeadsAttribution(maxBatch = 3000): Promise<{
    scanned: number;
    synced: number;
  }> {
    const existingIds = await this.attributionModel.distinct('leadObjectId');
    const missingLeads = await this.leadModel
      .find({
        isArchived: { $ne: true },
        _id: { $nin: existingIds },
      })
      .sort({ createdAt: -1 })
      .limit(maxBatch)
      .lean();

    let synced = 0;
    const windowDays = this.getConfiguredWindowDays();

    for (const lead of missingLeads as any[]) {
      const originType =
        lead.originType ||
        (lead.metaLeadId
          ? 'meta_instant_form'
          : lead.googleLeadId
            ? 'google_ads_lead_form'
            : lead.source === 'website'
              ? 'website_form'
              : lead.source === 'calling'
                ? 'telecalling'
                : 'manual');

      const srcLower = String(lead.utmSource || lead.source || '').toLowerCase();
      const platLower = String(lead.platform || '').toLowerCase();

      let rawSource = lead.utmSource || lead.source;
      let rawMedium = lead.utmMedium;

      if (lead.metaLeadId || srcLower === 'meta' || srcLower.includes('facebook') || srcLower.includes('instagram')) {
        rawSource = platLower === 'ig' || platLower.includes('instagram') || srcLower.includes('instagram') ? 'ig' : 'fb';
        rawMedium = rawMedium || 'paid_social';
      } else if (lead.googleLeadId || srcLower === 'google' || platLower === 'google_ads') {
        rawSource = 'google';
        rawMedium = rawMedium || 'cpc';
      } else if (srcLower === 'whatsapp') {
        rawSource = 'whatsapp';
        rawMedium = rawMedium || 'messaging';
      } else if (srcLower === 'referral') {
        rawSource = 'referral';
        rawMedium = rawMedium || 'referral';
      } else if (srcLower === 'website') {
        rawSource = 'website';
        rawMedium = rawMedium || 'referral';
      } else {
        rawSource = srcLower || 'direct';
        rawMedium = rawMedium || '(none)';
      }

      const classified = this.classifier.classifyTouch({
        source: rawSource,
        medium: rawMedium,
        campaign: lead.utmCampaign || lead.campaignName || lead.campaignId,
        content: lead.utmContent || lead.adName,
        term: lead.utmTerm || lead.adSetName,
        utmId: lead.utmId || lead.campaignId,
        landingPath: lead.landingPath,
        referrerHost: lead.referrerHost,
        gclid: lead.gclid,
        gbraid: lead.gbraid,
        wbraid: lead.wbraid,
        fbclid: lead.fbclid,
        adId: lead.adId,
        adsetId: lead.adSetId,
        placement: lead.placement,
        originType,
        timestamp: lead.createdAt || new Date(),
      });

      const snap = this.toTouchSnapshot(classified);
      const attrDoc = await this.attributionModel.findOneAndUpdate(
        { leadObjectId: lead._id },
        {
          $setOnInsert: {
            leadObjectId: lead._id,
            crmLeadId: String(lead.leadId || '').toUpperCase(),
            originType,
            firstTouch: snap,
            latestTouch: snap,
            lastNonDirectTouch: snap,
            attributionWindowDays: windowDays,
            consentStatus: originType.includes('instant') ? 'platform_native' : 'crm_imported',
            consentVersion: '1.0',
            attributionMethod:
              originType === 'meta_instant_form'
                ? 'meta_native_webhook'
                : originType === 'google_ads_lead_form'
                  ? 'google_ads_webhook'
                  : 'crm_historical_backfill',
          },
        },
        { upsert: true, returnDocument: 'after' },
      );

      if (attrDoc) {
        await this.leadModel.updateOne(
          { _id: lead._id },
          {
            $set: {
              attributionRef: attrDoc._id,
              ...(lead.originType ? {} : { originType }),
            },
          },
        );
        synced++;
      }
    }

    return { scanned: missingLeads.length, synced };
  }
}
