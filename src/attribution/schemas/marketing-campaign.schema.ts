import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type MarketingCampaignDocument = MarketingCampaign & Document;

export enum RegistryCampaignStatus {
  DRAFT = 'draft',
  PENDING_APPROVAL = 'pending_approval',
  APPROVED = 'approved',
  ACTIVE = 'active',
  PAUSED = 'paused',
  COMPLETED = 'completed',
  RETIRED = 'retired',
}

export enum CampaignQaStatus {
  PENDING = 'pending',
  PASSED = 'passed',
  FAILED = 'failed',
}

@Schema({ timestamps: true, collection: 'marketing_campaigns' })
export class MarketingCampaign {
  @Prop({ unique: true, trim: true, index: true })
  campaignCode: string; // e.g. CMP-MKT-0001

  @Prop({ required: true, trim: true, index: true })
  campaignName: string;

  @Prop({ trim: true, index: true })
  campaignId?: string; // Stable campaign ID / utm_id / external Meta/Google Campaign ID

  @Prop({ required: true, trim: true, index: true })
  canonicalChannel: string;

  @Prop({ required: true, trim: true, lowercase: true, index: true })
  source: string;

  @Prop({ required: true, trim: true, lowercase: true })
  medium: string;

  @Prop({ trim: true, lowercase: true })
  content?: string;

  @Prop({ trim: true, lowercase: true })
  term?: string;

  @Prop({ required: true, trim: true })
  destinationUrl: string;

  @Prop({ required: true, trim: true })
  trackingUrl: string;

  @Prop({ trim: true })
  serviceCategory?: string;

  @Prop({ type: Types.ObjectId, ref: 'User', index: true })
  owner?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  createdBy?: Types.ObjectId;

  @Prop({ type: Date })
  startDate?: Date;

  @Prop({ type: Date })
  endDate?: Date;

  @Prop({
    enum: Object.values(RegistryCampaignStatus),
    default: RegistryCampaignStatus.DRAFT,
    index: true,
  })
  status: string;

  @Prop({
    enum: Object.values(CampaignQaStatus),
    default: CampaignQaStatus.PENDING,
  })
  qaStatus: string;

  @Prop({ trim: true })
  notes?: string;

  @Prop({ type: Boolean, default: false, index: true })
  isArchived: boolean;
}

export const MarketingCampaignSchema = SchemaFactory.createForClass(MarketingCampaign);

MarketingCampaignSchema.index(
  { campaignName: 1, source: 1, medium: 1, content: 1 },
  { unique: true, sparse: true },
);
MarketingCampaignSchema.index({ status: 1, startDate: -1 });
