import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type MarketingLeadTrackingDocument = MarketingLeadTracking & Document;

/**
 * Isolated collection dedicated to Marketing Lead Tracking.
 * Permits crm_lead_id, marketing_reference, lead_name, campaign metadata & approved status,
 * while strictly excluding phone, whatsapp, email, company, address,
 * notes, followups, conversations, attachments, quotations, invoices, and assignedTo.
 */
@Schema({ timestamps: true, collection: 'marketing_lead_tracking' })
export class MarketingLeadTracking {
  @Prop({ type: Types.ObjectId, required: true, unique: true, index: true })
  crm_lead_object_id: Types.ObjectId;

  @Prop({ required: true, unique: true, trim: true, index: true })
  crm_lead_id: string;

  @Prop({ required: true, unique: true, trim: true, index: true })
  marketing_reference: string;

  @Prop({ trim: true })
  lead_name?: string;

  @Prop({ required: true, trim: true, default: 'other', index: true })
  source: string;

  @Prop({ trim: true, default: 'unknown', index: true })
  platform: string;

  @Prop({ trim: true, index: true })
  platform_lead_id?: string;

  @Prop({ trim: true, index: true })
  campaign_id?: string;

  @Prop({ trim: true })
  campaign_name?: string;

  @Prop({ trim: true })
  adset_id?: string;

  @Prop({ trim: true })
  adset_name?: string;

  @Prop({ trim: true })
  ad_id?: string;

  @Prop({ trim: true })
  ad_name?: string;

  @Prop({ trim: true })
  utm_source?: string;

  @Prop({ trim: true })
  utm_medium?: string;

  @Prop({ trim: true })
  utm_campaign?: string;

  @Prop({ trim: true })
  utm_content?: string;

  @Prop({ trim: true })
  utm_term?: string;

  @Prop({ type: Date, required: true, index: true })
  lead_created_at: Date;

  @Prop({ required: true, trim: true, index: true })
  raw_crm_status: string;

  @Prop({ required: true, trim: true, index: true })
  current_status: string;

  @Prop({ trim: true })
  lost_reason?: string;

  @Prop({ type: Date, required: true })
  status_updated_at: Date;

  @Prop({ type: Boolean, default: false, index: true })
  is_archived: boolean;

  @Prop({ type: Boolean, default: false, index: true })
  is_deleted: boolean;

  @Prop({ type: Date, required: true })
  last_synced_at: Date;
}

export const MarketingLeadTrackingSchema = SchemaFactory.createForClass(MarketingLeadTracking);

MarketingLeadTrackingSchema.index({ lead_created_at: -1, source: 1 });
MarketingLeadTrackingSchema.index({ campaign_id: 1, current_status: 1 });
MarketingLeadTrackingSchema.index({ current_status: 1, lead_created_at: -1 });
MarketingLeadTrackingSchema.index({ is_deleted: 1, is_archived: 1, lead_created_at: -1 });
