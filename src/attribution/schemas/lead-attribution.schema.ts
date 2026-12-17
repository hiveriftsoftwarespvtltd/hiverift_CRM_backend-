import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type LeadAttributionDocument = LeadAttribution & Document;

@Schema({ _id: false })
export class TouchSnapshot {
  @Prop({ trim: true, default: 'direct' })
  source: string;

  @Prop({ trim: true, default: '(none)' })
  medium: string;

  @Prop({ trim: true, default: 'direct_unknown' })
  canonicalChannel: string;

  @Prop({ trim: true })
  campaign?: string;

  @Prop({ trim: true })
  content?: string;

  @Prop({ trim: true })
  term?: string;

  @Prop({ trim: true })
  utmId?: string;

  @Prop({ trim: true })
  landingPath?: string;

  @Prop({ trim: true })
  referrerHost?: string;

  @Prop({ trim: true })
  gclid?: string;

  @Prop({ trim: true })
  gbraid?: string;

  @Prop({ trim: true })
  wbraid?: string;

  @Prop({ trim: true })
  fbclid?: string;

  @Prop({ trim: true })
  adId?: string;

  @Prop({ trim: true })
  adsetId?: string;

  @Prop({ trim: true })
  placement?: string;

  @Prop({ type: Boolean, default: true })
  isDirect: boolean;

  @Prop({ type: Date, default: Date.now })
  timestamp: Date;
}

export const TouchSnapshotSchema = SchemaFactory.createForClass(TouchSnapshot);

/**
 * First-party multi-touch attribution record attached 1:1 to a CRM Lead.
 * Maintains immutable First Touch, mutable Latest Touch, and Last Non-Direct Touch.
 */
@Schema({ timestamps: true, collection: 'lead_attributions' })
export class LeadAttribution {
  @Prop({ type: Types.ObjectId, ref: 'Lead', required: true, unique: true, index: true })
  leadObjectId: Types.ObjectId;

  @Prop({ required: true, unique: true, trim: true, index: true })
  crmLeadId: string;

  @Prop({ trim: true, index: true })
  visitorId?: string;

  @Prop({ required: true, trim: true, default: 'website_form', index: true })
  originType: string;

  @Prop({ type: TouchSnapshotSchema })
  firstTouch?: TouchSnapshot;

  @Prop({ type: TouchSnapshotSchema })
  latestTouch?: TouchSnapshot;

  @Prop({ type: TouchSnapshotSchema })
  lastNonDirectTouch?: TouchSnapshot;

  @Prop({ type: Number, default: 90 })
  attributionWindowDays: number;

  @Prop({ trim: true, default: 'pending' })
  consentStatus: string; // 'granted' | 'denied' | 'partial' | 'pending' | 'platform_native'

  @Prop({ trim: true, default: '1.0' })
  consentVersion: string;

  @Prop({ type: Object })
  consentSignals?: {
    analytics_storage?: string;
    ad_storage?: string;
    ad_user_data?: string;
    ad_personalization?: string;
  };

  @Prop({ type: Date })
  consentTimestamp?: Date;

  @Prop({ trim: true, default: 'first_party_utm' })
  attributionMethod: string;

  @Prop({ type: Date })
  retentionExpiresAt?: Date;
}

export const LeadAttributionSchema = SchemaFactory.createForClass(LeadAttribution);

LeadAttributionSchema.index({ 'firstTouch.source': 1, createdAt: -1 });
LeadAttributionSchema.index({ 'firstTouch.canonicalChannel': 1, createdAt: -1 });
LeadAttributionSchema.index({ 'lastNonDirectTouch.canonicalChannel': 1, createdAt: -1 });
LeadAttributionSchema.index({ 'lastNonDirectTouch.campaign': 1, createdAt: -1 });
LeadAttributionSchema.index({ originType: 1, createdAt: -1 });
