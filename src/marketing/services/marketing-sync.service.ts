import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import {
  MarketingLeadTracking,
  MarketingLeadTrackingDocument,
} from '../schemas/marketing-lead-tracking.schema';
import {
  mapCrmStatusToMarketingStatus,
  normalizePlatformLabel,
} from '../utils/marketing-status-mapper.util';
import { generateOpaqueMarketingReference } from '../utils/marketing-allowlist.util';

const SAFE_LEAD_PROJECTION = {
  _id: 1,
  leadId: 1,
  name: 1,
  marketingReference: 1,
  metaLeadId: 1,
  googleLeadId: 1,
  source: 1,
  platform: 1,
  campaignId: 1,
  campaignName: 1,
  adSetId: 1,
  adSetName: 1,
  adId: 1,
  adName: 1,
  utmSource: 1,
  utmMedium: 1,
  utmCampaign: 1,
  utmContent: 1,
  utmTerm: 1,
  status: 1,
  lostReason: 1,
  isConverted: 1,
  statusUpdatedAt: 1,
  isArchived: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

@Injectable()
export class MarketingSyncService {
  private readonly logger = new Logger(MarketingSyncService.name);

  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(MarketingLeadTracking.name)
    private readonly trackingModel: Model<MarketingLeadTrackingDocument>,
  ) {}

  /**
   * Ensures a Lead document has a permanent opaque marketingReference (MKT-XXXXXXXX)
   * without touching any PII or sales pipeline state.
   */
  async ensureMarketingReference(leadObjectId: Types.ObjectId | string, currentRef?: string): Promise<string> {
    if (currentRef && /^MKT-[A-Z0-9-]+$/i.test(currentRef)) {
      return currentRef;
    }

    const objId = typeof leadObjectId === 'string' ? new Types.ObjectId(leadObjectId) : leadObjectId;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateOpaqueMarketingReference();
      try {
        const updated = await this.leadModel
          .findOneAndUpdate(
            {
              _id: objId,
              $or: [
                { marketingReference: { $exists: false } },
                { marketingReference: null },
                { marketingReference: '' },
              ],
            },
            { $set: { marketingReference: candidate } },
            { returnDocument: 'after', projection: { marketingReference: 1 } },
          )
          .lean();

        if (updated?.marketingReference) {
          return updated.marketingReference;
        }

        // Already populated by another concurrent call
        const existing = await this.leadModel
          .findById(objId, { marketingReference: 1 })
          .lean();
        if (existing?.marketingReference) {
          return existing.marketingReference;
        }
      } catch (err: any) {
        if (err?.code === 11000) {
          continue;
        }
        throw err;
      }
    }

    return generateOpaqueMarketingReference();
  }

  /**
   * Non-blocking fire-and-forget helper called from LeadsService and MetaWebhookService.
   */
  enqueueSync(leadIdOrDoc: string | Types.ObjectId | { _id: any }): void {
    const idStr =
      typeof leadIdOrDoc === 'string'
        ? leadIdOrDoc
        : leadIdOrDoc?._id
          ? String(leadIdOrDoc._id)
          : String(leadIdOrDoc);
    if (!idStr || !Types.ObjectId.isValid(idStr)) return;

    setImmediate(async () => {
      try {
        await this.syncLeadByObjectId(idStr);
      } catch (err: any) {
        this.logger.warn(`Non-blocking marketing sync skipped for lead=${idStr}: ${err?.message || err}`);
      }
    });
  }

  enqueueDelete(ids: Array<string | Types.ObjectId>): void {
    const validIds = (ids || [])
      .map((id) => String(id))
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (!validIds.length) return;

    setImmediate(async () => {
      try {
        await this.markDeletedMany(validIds);
      } catch (err: any) {
        this.logger.warn(`Non-blocking marketing delete sync failed: ${err?.message || err}`);
      }
    });
  }

  async syncLeadByObjectId(id: string | Types.ObjectId): Promise<MarketingLeadTrackingDocument | null> {
    const objId = typeof id === 'string' ? new Types.ObjectId(id) : id;
    const safeLead: any = await this.leadModel.findById(objId, SAFE_LEAD_PROJECTION).lean();
    if (!safeLead) {
      await this.markDeletedMany([objId]);
      return null;
    }
    return this.upsertFromSafeLeadProjection(safeLead);
  }

  async upsertFromSafeLeadProjection(safeLead: any): Promise<MarketingLeadTrackingDocument | null> {
    if (!safeLead?._id || !safeLead?.leadId) {
      return null;
    }

    const marketingRef = await this.ensureMarketingReference(safeLead._id, safeLead.marketingReference);
    const currentStatus = mapCrmStatusToMarketingStatus(safeLead.status, safeLead.isConverted);
    const now = new Date();
    const leadCreatedAt = safeLead.createdAt ? new Date(safeLead.createdAt) : now;
    const statusUpdatedAt = safeLead.statusUpdatedAt
      ? new Date(safeLead.statusUpdatedAt)
      : safeLead.updatedAt
        ? new Date(safeLead.updatedAt)
        : leadCreatedAt;

    const rawPlatform = normalizePlatformLabel(safeLead.source, safeLead.platform);
    const platformLower = rawPlatform.toLowerCase();
    let normalizedSource = String(safeLead.source || 'other').trim().toLowerCase();
    if (platformLower === 'ig' || platformLower === 'instagram') {
      normalizedSource = 'instagram';
    } else if (normalizedSource === 'facebook' || normalizedSource === 'facebook ads') {
      normalizedSource = 'meta';
    }

    const updateDoc = {
      crm_lead_object_id: new Types.ObjectId(safeLead._id),
      crm_lead_id: String(safeLead.leadId).trim().toUpperCase(),
      marketing_reference: marketingRef,
      lead_name: safeLead.name ? String(safeLead.name).trim() : undefined,
      source: normalizedSource,
      platform: rawPlatform,
      platform_lead_id: this.normalizeExternalId(safeLead.metaLeadId || safeLead.googleLeadId, /^l:/i),
      campaign_id: this.normalizeExternalId(safeLead.campaignId, /^c:/i),
      campaign_name: safeLead.campaignName || safeLead.utmCampaign || undefined,
      adset_id: this.normalizeExternalId(safeLead.adSetId, /^as:/i),
      adset_name: safeLead.adSetName || undefined,
      ad_id: this.normalizeExternalId(safeLead.adId, /^ag:/i),
      ad_name: safeLead.adName || safeLead.utmContent || undefined,
      utm_source: safeLead.utmSource || undefined,
      utm_medium: safeLead.utmMedium || undefined,
      utm_campaign: safeLead.utmCampaign || undefined,
      utm_content: safeLead.utmContent || undefined,
      utm_term: safeLead.utmTerm || undefined,
      lead_created_at: leadCreatedAt,
      raw_crm_status: String(safeLead.status || 'new').trim().toLowerCase(),
      current_status: currentStatus,
      lost_reason:
        (currentStatus === 'Lost' || currentStatus === 'Invalid') && safeLead.lostReason
          ? String(safeLead.lostReason).trim()
          : null,
      status_updated_at: statusUpdatedAt,
      is_archived: Boolean(safeLead.isArchived),
      is_deleted: false,
      last_synced_at: now,
    };

    return this.upsertTrackingDocument(updateDoc);
  }

  private normalizeExternalId(
    raw: any,
    prefixPattern = /^(?:l|c|as|ag|f):/i,
  ): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    const cleaned = String(raw).trim().replace(prefixPattern, '').trim();
    return cleaned || undefined;
  }

  private async upsertTrackingDocument(
    updateDoc: Record<string, any>,
  ): Promise<MarketingLeadTrackingDocument | null> {
    try {
      return await this.trackingModel
        .findOneAndUpdate(
          { crm_lead_object_id: updateDoc.crm_lead_object_id },
          { $set: updateDoc },
          { upsert: true, returnDocument: 'after' },
        )
        .lean();
    } catch (err: any) {
      if (err?.code !== 11000) {
        throw err;
      }
      return this.recoverTrackingDuplicateKey(updateDoc, err);
    }
  }

  private async recoverTrackingDuplicateKey(
    updateDoc: Record<string, any>,
    err: any,
  ): Promise<MarketingLeadTrackingDocument | null> {
    const keyPattern = err?.keyPattern || {};
    const errMsg = String(err?.message || '');

    if (keyPattern.crm_lead_id || errMsg.includes('crm_lead_id')) {
      return this.resolveCrmLeadIdCollision(updateDoc);
    }

    if (keyPattern.marketing_reference || errMsg.includes('marketing_reference')) {
      return this.resolveMarketingReferenceCollision(updateDoc, err);
    }

    // Concurrent upsert race on crm_lead_object_id: retry update without upsert
    return this.trackingModel
      .findOneAndUpdate(
        { crm_lead_object_id: updateDoc.crm_lead_object_id },
        { $set: updateDoc },
        { upsert: false, returnDocument: 'after' },
      )
      .lean();
  }

  private async resolveCrmLeadIdCollision(
    updateDoc: Record<string, any>,
  ): Promise<MarketingLeadTrackingDocument | null> {
    const existingByLeadId: any = await this.trackingModel
      .findOne({ crm_lead_id: updateDoc.crm_lead_id })
      .lean();

    if (!existingByLeadId) {
      return this.trackingModel
        .findOneAndUpdate(
          { crm_lead_object_id: updateDoc.crm_lead_object_id },
          { $set: updateDoc },
          { upsert: true, returnDocument: 'after' },
        )
        .lean();
    }

    if (String(existingByLeadId.crm_lead_object_id) === String(updateDoc.crm_lead_object_id)) {
      return this.trackingModel
        .findByIdAndUpdate(
          existingByLeadId._id,
          { $set: updateDoc },
          { returnDocument: 'after' },
        )
        .lean();
    }

    const oldLead: any = await this.leadModel
      .findById(existingByLeadId.crm_lead_object_id, { _id: 1, isArchived: 1, leadId: 1 })
      .lean();

    const shouldReplaceOld =
      !oldLead ||
      Boolean(existingByLeadId.is_deleted) ||
      (Boolean(oldLead.isArchived) && !updateDoc.is_archived);

    if (!shouldReplaceOld) {
      this.logger.warn(
        `Duplicate active CRM leadId "${updateDoc.crm_lead_id}" across Lead docs (keeping ${existingByLeadId.crm_lead_object_id}, skipping ${updateDoc.crm_lead_object_id})`,
      );
      return existingByLeadId;
    }

    // Remove any stale tracking row for this new object ID before relinking the orphan row
    await this.trackingModel.deleteOne({
      crm_lead_object_id: updateDoc.crm_lead_object_id,
      _id: { $ne: existingByLeadId._id },
    });

    try {
      return await this.trackingModel
        .findByIdAndUpdate(
          existingByLeadId._id,
          { $set: updateDoc },
          { returnDocument: 'after' },
        )
        .lean();
    } catch (innerErr: any) {
      if (innerErr?.code === 11000 && String(innerErr?.message || '').includes('marketing_reference')) {
        return this.trackingModel
          .findByIdAndUpdate(
            existingByLeadId._id,
            { $set: { ...updateDoc, marketing_reference: existingByLeadId.marketing_reference } },
            { returnDocument: 'after' },
          )
          .lean();
      }
      throw innerErr;
    }
  }

  private async resolveMarketingReferenceCollision(
    updateDoc: Record<string, any>,
    originalErr: any,
  ): Promise<MarketingLeadTrackingDocument | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const freshRef = generateOpaqueMarketingReference();
      const refTaken = await this.trackingModel.exists({ marketing_reference: freshRef });
      if (refTaken) continue;

      await this.leadModel.updateOne(
        { _id: updateDoc.crm_lead_object_id },
        { $set: { marketingReference: freshRef } },
      );

      try {
        return await this.trackingModel
          .findOneAndUpdate(
            { crm_lead_object_id: updateDoc.crm_lead_object_id },
            { $set: { ...updateDoc, marketing_reference: freshRef } },
            { upsert: true, returnDocument: 'after' },
          )
          .lean();
      } catch (retryErr: any) {
        if (retryErr?.code === 11000 && String(retryErr?.message || '').includes('marketing_reference')) {
          continue;
        }
        throw retryErr;
      }
    }
    throw originalErr;
  }

  async markDeletedMany(ids: Types.ObjectId[]): Promise<number> {
    if (!ids.length) return 0;
    const res = await this.trackingModel.updateMany(
      { crm_lead_object_id: { $in: ids } },
      { $set: { is_deleted: true, last_synced_at: new Date() } },
    );
    return res.modifiedCount || 0;
  }

  /**
   * Synchronizes leads created/updated since `since`, plus any un-tracked historical leads
   * and marks tracking entries deleted if their backing CRM lead was removed.
   */
  async syncIncremental(since?: Date): Promise<{ synced: number; deleted: number }> {
    let synced = 0;
    let deleted = 0;

    const filter: any = since
      ? {
          $or: [
            { updatedAt: { $gte: since } },
            { createdAt: { $gte: since } },
            { marketingReference: { $exists: false } },
            { marketingReference: null },
          ],
        }
      : {};

    const leads = await this.leadModel
      .find(filter, SAFE_LEAD_PROJECTION)
      .sort({ createdAt: 1 })
      .lean();

    // Mark deleted CRM leads first on full reconciliation so freed crm_lead_id slots can be reclaimed
    if (!since) {
      const activeLeadIds = new Set(leads.map((l: any) => String(l._id)));
      const tracked = await this.trackingModel
        .find({ is_deleted: false }, { crm_lead_object_id: 1 })
        .lean();
      const missingIds = tracked
        .filter((t: any) => !activeLeadIds.has(String(t.crm_lead_object_id)))
        .map((t: any) => new Types.ObjectId(t.crm_lead_object_id));

      if (missingIds.length > 0) {
        deleted = await this.markDeletedMany(missingIds);
      }
    }

    for (const lead of leads) {
      try {
        await this.upsertFromSafeLeadProjection(lead);
        synced++;
      } catch (err: any) {
        this.logger.warn(
          `Skipped marketing sync for lead=${lead?.leadId || lead?._id}: ${err?.message || err}`,
        );
      }
    }

    return { synced, deleted };
  }
}
