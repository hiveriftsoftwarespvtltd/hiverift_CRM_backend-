import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import {
  AttributionTouchpoint,
  AttributionTouchpointDocument,
} from '../schemas/attribution-touchpoint.schema';
import { TrackingEvent, TrackingEventDocument } from '../schemas/tracking-event.schema';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import { LeadAttribution, LeadAttributionDocument } from '../schemas/lead-attribution.schema';
import {
  TrackingIntegrationConfig,
  TrackingIntegrationConfigDocument,
} from '../schemas/tracking-integration-config.schema';
import { ChannelClassifierService } from './channel-classifier.service';
import {
  CollectTouchpointDto,
  RecordConsentDto,
} from '../dto/collect-touchpoint.dto';
import { CollectEventDto } from '../dto/collect-event.dto';
import { decryptSecret } from '../../google-sheets/utils/google-crypto.util';

@Injectable()
export class TouchpointCollectorService {
  private readonly logger = new Logger(TouchpointCollectorService.name);

  constructor(
    @InjectModel(AttributionTouchpoint.name)
    private readonly touchpointModel: Model<AttributionTouchpointDocument>,
    @InjectModel(TrackingEvent.name)
    private readonly trackingEventModel: Model<TrackingEventDocument>,
    @InjectModel(LeadAttribution.name)
    private readonly attributionModel: Model<LeadAttributionDocument>,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    @InjectModel(TrackingIntegrationConfig.name)
    private readonly integrationModel: Model<TrackingIntegrationConfigDocument>,
    private readonly classifier: ChannelClassifierService,
    private readonly configService: ConfigService,
  ) {}

  private getEncryptionKey(): string {
    return (
      this.configService.get<string>('GOOGLE_SHEETS_ENCRYPTION_KEY') ||
      this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') ||
      this.configService.get<string>('JWT_SECRET') ||
      'hiverift-attribution-secret-fallback-v1'
    );
  }

  private safeDecrypt(cipher?: string): string | undefined {
    if (!cipher) return undefined;
    try {
      return decryptSecret(cipher, this.getEncryptionKey());
    } catch {
      return undefined;
    }
  }

  async collectTouchpoint(dto: CollectTouchpointDto) {
    if (dto.consentGranted === false || dto.consentStatus === 'denied') {
      return {
        recorded: false,
        reason: 'consent_denied',
      };
    }

    const classified = this.classifier.classifyTouch({
      source: dto.source,
      medium: dto.medium,
      campaign: dto.campaign,
      content: dto.content,
      term: dto.term,
      utmId: dto.utmId,
      landingPath: dto.landingPath,
      referrer: dto.referrer,
      gclid: dto.gclid,
      gbraid: dto.gbraid,
      wbraid: dto.wbraid,
      fbclid: dto.fbclid,
      adId: dto.adId,
      adsetId: dto.adsetId,
      placement: dto.placement,
      originType: 'website_form',
      timestamp: dto.timestamp,
    });

    const windowDays = Number(this.configService.get<string>('ATTRIBUTION_WINDOW_DAYS') || 90);
    const retentionExpiresAt = new Date(Date.now() + windowDays * 24 * 60 * 60 * 1000);

    const saved = await new this.touchpointModel({
      visitorId: dto.visitorId.trim(),
      ...classified,
      consentGranted: true,
      retentionExpiresAt,
    }).save();

    return {
      recorded: true,
      touchpointId: saved._id,
      canonicalChannel: saved.canonicalChannel,
      source: saved.source,
      medium: saved.medium,
      isDirect: saved.isDirect,
    };
  }

  async recordConsent(dto: RecordConsentDto) {
    const cleanStatus = String(dto.consentStatus || 'pending').toLowerCase();
    const now = new Date();
    const cleanVisitor = dto.visitorId.trim();

    await this.attributionModel.updateMany(
      { visitorId: cleanVisitor },
      {
        $set: {
          consentStatus: cleanStatus,
          consentVersion: dto.consentVersion || '1.0',
          consentSignals: dto.consentSignals || {},
          consentTimestamp: now,
        },
      },
    );

    if (cleanStatus === 'denied') {
      // Honor withdrawal: mark visitor touchpoints as denied & scrub click IDs
      await this.touchpointModel.updateMany(
        { visitorId: cleanVisitor },
        {
          $set: { consentGranted: false },
          $unset: { gclid: 1, gbraid: 1, wbraid: 1, fbclid: 1 },
        },
      );
    }

    return {
      visitorId: cleanVisitor,
      consentStatus: cleanStatus,
      consentVersion: dto.consentVersion || '1.0',
      consentSignals: dto.consentSignals || {},
      updatedAt: now,
    };
  }

  async recordConversionEvent(params: {
    eventId?: string;
    eventName: string;
    eventOrigin: 'web' | 'crm_server' | 'meta_webhook' | 'google_ads_webhook';
    leadObjectId?: Types.ObjectId | string;
    crmLeadId?: string;
    visitorId?: string;
    canonicalChannel?: string;
    source?: string;
    medium?: string;
    campaign?: string;
    serviceCategory?: string;
    formType?: string;
    value?: number;
    currency?: string;
    consentGranted?: boolean;
    eventTimestamp?: Date;
  }): Promise<{ recorded: boolean; duplicate: boolean; event: TrackingEventDocument | null }> {
    if (params.consentGranted === false && params.eventOrigin === 'web') {
      return { recorded: false, duplicate: false, event: null };
    }

    const eventId =
      params.eventId?.trim() ||
      `evt_${params.eventName}_${params.crmLeadId || params.visitorId || 'anon'}_${crypto
        .randomBytes(6)
        .toString('hex')}`;

    const existing = await this.trackingEventModel.findOne({ eventId }).lean();
    if (existing) {
      return { recorded: false, duplicate: true, event: existing as any };
    }

    let leadObjId: Types.ObjectId | undefined = undefined;
    if (params.leadObjectId && Types.ObjectId.isValid(String(params.leadObjectId))) {
      leadObjId = new Types.ObjectId(String(params.leadObjectId));
    }

    const safeCampaign = this.classifier.containsPiiValue(params.campaign)
      ? undefined
      : params.campaign?.trim();

    const doc = await new this.trackingEventModel({
      eventId,
      eventName: params.eventName,
      eventOrigin: params.eventOrigin,
      leadObjectId: leadObjId,
      crmLeadId: params.crmLeadId?.trim().toUpperCase(),
      visitorId: params.visitorId?.trim(),
      canonicalChannel: params.canonicalChannel,
      source: params.source,
      medium: params.medium,
      campaign: safeCampaign,
      serviceCategory: params.serviceCategory?.trim(),
      formType: params.formType?.trim(),
      value: typeof params.value === 'number' && Number.isFinite(params.value) ? params.value : undefined,
      currency: params.currency || 'INR',
      ga4Status: 'not_sent',
      capiStatus: 'not_sent',
      processingStatus: 'processed',
      eventTimestamp: params.eventTimestamp || new Date(),
    }).save();

    // Non-blocking outbound forwarding ONLY when consent + credentials allow
    if (['generate_lead', 'qualify_lead', 'close_convert_lead', 'payment_received'].includes(params.eventName)) {
      setImmediate(() => {
        void this.forwardConversionSignalsIfConfigured(doc._id, params).catch((e) =>
          this.logger.warn(`Async conversion dispatch skipped: ${e?.message}`),
        );
      });
    }

    return { recorded: true, duplicate: false, event: doc };
  }

  async collectPublicWebEvent(dto: CollectEventDto) {
    // Reject generate_lead directly from unverified public event endpoint
    // (generate_lead MUST be emitted server-side only after backend Lead creation succeeds!)
    if (dto.eventName === 'generate_lead') {
      return {
        recorded: false,
        reason: 'generate_lead_server_only',
        message: 'generate_lead is emitted automatically after confirmed CRM lead save.',
      };
    }

    const classified = this.classifier.classifyTouch({
      source: dto.source,
      medium: dto.medium,
      campaign: dto.campaign,
      landingPath: dto.pagePath,
      originType: 'web',
    });

    const res = await this.recordConversionEvent({
      eventId: dto.eventId,
      eventName: dto.eventName,
      eventOrigin: 'web',
      crmLeadId: dto.crmLeadId,
      visitorId: dto.visitorId,
      canonicalChannel: classified.canonicalChannel,
      source: classified.source,
      medium: classified.medium,
      campaign: classified.campaign,
      serviceCategory: dto.serviceCategory,
      formType: dto.formType,
      value: dto.value,
      currency: dto.currency,
      consentGranted: dto.consentGranted !== false,
      eventTimestamp: dto.eventTimestamp ? new Date(dto.eventTimestamp) : new Date(),
    });

    return {
      recorded: res.recorded,
      duplicate: res.duplicate,
      eventId: res.event?.eventId || dto.eventId,
    };
  }

  /**
   * Forwards non-PII GA4 Measurement Protocol & consent-checked Meta CAPI events ONLY if
   * valid credentials exist in DB or env, never sending PII when consent is denied.
   */
  private async forwardConversionSignalsIfConfigured(
    trackingEventId: Types.ObjectId,
    params: any,
  ): Promise<void> {
    const [ga4Cfg, capiCfg, attrDoc] = await Promise.all([
      this.integrationModel.findOne({ provider: 'ga4' }).select('+encryptedApiSecret').lean(),
      this.integrationModel.findOne({ provider: 'meta_capi' }).select('+encryptedAccessToken').lean(),
      params.leadObjectId
        ? this.attributionModel.findOne({ leadObjectId: new Types.ObjectId(String(params.leadObjectId)) }).lean()
        : Promise.resolve(null),
    ]);

    const consentDenied =
      params.consentGranted === false ||
      attrDoc?.consentStatus === 'denied' ||
      attrDoc?.consentSignals?.ad_storage === 'denied';

    let ga4Status = 'skipped_no_config';
    let capiStatus = 'skipped_no_config';

    // 1. GA4 Measurement Protocol (non-PII low-cardinality params only)
    const ga4MeasurementId =
      ga4Cfg?.measurementId || this.configService.get<string>('GA4_MEASUREMENT_ID');
    const ga4Secret =
      this.safeDecrypt(ga4Cfg?.encryptedApiSecret) ||
      this.configService.get<string>('GA4_API_SECRET');

    if (ga4MeasurementId && ga4Secret) {
      if (attrDoc?.consentSignals?.analytics_storage === 'denied' || attrDoc?.consentStatus === 'denied') {
        ga4Status = 'skipped_consent';
      } else {
        try {
          const mpUrl = `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(
            ga4MeasurementId,
          )}&api_secret=${encodeURIComponent(ga4Secret)}`;
          const mpRes = await fetch(mpUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              client_id: params.visitorId || params.crmLeadId || String(trackingEventId),
              events: [
                {
                  name: params.eventName,
                  params: {
                    event_id: params.eventId,
                    service_category: params.serviceCategory || 'general',
                    form_type: params.formType || 'crm',
                    currency: params.currency || 'INR',
                    ...(typeof params.value === 'number' ? { value: params.value } : {}),
                  },
                },
              ],
            }),
          });
          ga4Status = mpRes.ok ? 'sent' : 'failed';
        } catch {
          ga4Status = 'failed';
        }
      }
    }

    // 2. Meta Conversions API (server copy sharing event_id for deduplication)
    const pixelId =
      capiCfg?.datasetId ||
      this.configService.get<string>('META_DATASET_ID') ||
      this.configService.get<string>('META_PIXEL_ID');
    const capiToken =
      this.safeDecrypt(capiCfg?.encryptedAccessToken) ||
      this.configService.get<string>('META_CAPI_ACCESS_TOKEN');

    if (pixelId && capiToken) {
      if (consentDenied) {
        capiStatus = 'skipped_consent';
      } else {
        try {
          const metaEventName =
            params.eventName === 'generate_lead'
              ? 'Lead'
              : params.eventName === 'close_convert_lead'
                ? 'Purchase'
                : params.eventName === 'appointment_booked'
                  ? 'Schedule'
                  : 'Lead';

          const fbEventPayload: Record<string, any> = {
            data: [
              {
                event_name: metaEventName,
                event_time: Math.floor((params.eventTimestamp?.getTime() || Date.now()) / 1000),
                event_id: params.eventId,
                action_source: params.eventOrigin === 'web' ? 'website' : 'system_generated',
                custom_data: {
                  service_category: params.serviceCategory || 'general',
                  crm_stage_event: params.eventName,
                  currency: params.currency || 'INR',
                  ...(typeof params.value === 'number' ? { value: params.value } : {}),
                },
              },
            ],
          };
          const testCode =
            capiCfg?.testEventCode || this.configService.get<string>('META_CAPI_TEST_EVENT_CODE');
          if (testCode) fbEventPayload.test_event_code = testCode;

          const capiUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
            pixelId,
          )}/events?access_token=${encodeURIComponent(capiToken)}`;
          const capiRes = await fetch(capiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fbEventPayload),
          });
          capiStatus = capiRes.ok ? 'sent' : 'failed';
        } catch {
          capiStatus = 'failed';
        }
      }
    }

    await this.trackingEventModel.updateOne(
      { _id: trackingEventId },
      { $set: { ga4Status, capiStatus } },
    );
  }
}
