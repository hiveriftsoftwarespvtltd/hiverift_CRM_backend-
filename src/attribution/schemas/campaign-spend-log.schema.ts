import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type CampaignSpendLogDocument = CampaignSpendLog & Document;

@Schema({ timestamps: true, collection: 'campaign_spend_logs' })
export class CampaignSpendLog {
  @Prop({ required: true, trim: true, index: true })
  date: string; // YYYY-MM-DD in Asia/Kolkata

  @Prop({ required: true, trim: true, index: true })
  canonicalChannel: string;

  @Prop({ trim: true, lowercase: true, index: true })
  source?: string;

  @Prop({ trim: true, lowercase: true })
  medium?: string;

  @Prop({ trim: true, index: true })
  campaignId?: string;

  @Prop({ trim: true })
  campaignName?: string;

  @Prop({ trim: true })
  adsetId?: string;

  @Prop({ trim: true })
  adId?: string;

  @Prop({ required: true, type: Number, min: 0 })
  spendAmount: number;

  @Prop({ type: Number, min: 0, default: 0 })
  deliveryCost: number;

  @Prop({ type: Number, min: 0, default: 0 })
  impressions: number;

  @Prop({ type: Number, min: 0, default: 0 })
  clicks: number;

  @Prop({ trim: true, default: 'INR' })
  currency: string;

  @Prop({
    trim: true,
    enum: ['manual', 'csv_import', 'meta_api', 'google_ads_api'],
    default: 'manual',
  })
  entryOrigin: string;

  @Prop({ trim: true })
  notes?: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  createdBy?: Types.ObjectId;
}

export const CampaignSpendLogSchema = SchemaFactory.createForClass(CampaignSpendLog);

CampaignSpendLogSchema.index({ date: -1, canonicalChannel: 1 });
CampaignSpendLogSchema.index({ campaignId: 1, date: -1 });
