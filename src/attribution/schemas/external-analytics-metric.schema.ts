import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type ExternalAnalyticsMetricDocument = ExternalAnalyticsMetric & Document;

/**
 * Stores daily synced metrics from GA4 Data API, Google Search Console, and Ad Platforms.
 * Provider separation guarantees Search Console SEO clicks are never merged into GA4 sessions.
 */
@Schema({ timestamps: true, collection: 'external_analytics_metrics' })
export class ExternalAnalyticsMetric {
  @Prop({
    required: true,
    trim: true,
    enum: ['ga4', 'gsc', 'meta_ads', 'google_ads'],
    index: true,
  })
  provider: string;

  @Prop({ required: true, trim: true, index: true })
  date: string; // YYYY-MM-DD (Asia/Kolkata)

  @Prop({ trim: true, index: true })
  canonicalChannel?: string;

  @Prop({ trim: true, lowercase: true })
  source?: string;

  @Prop({ trim: true, lowercase: true })
  medium?: string;

  @Prop({ trim: true })
  campaign?: string;

  @Prop({ trim: true })
  campaignId?: string;

  @Prop({ trim: true })
  landingPath?: string;

  @Prop({ trim: true })
  device?: string;

  // GA4 metrics
  @Prop({ type: Number, default: 0 })
  sessions: number;

  @Prop({ type: Number, default: 0 })
  users: number;

  @Prop({ type: Number, default: 0 })
  engagedSessions: number;

  @Prop({ type: Number, default: 0 })
  keyEvents: number;

  // GSC / Paid Ads metrics
  @Prop({ type: Number, default: 0 })
  clicks: number;

  @Prop({ type: Number, default: 0 })
  impressions: number;

  @Prop({ type: Number, default: 0 })
  ctr: number;

  @Prop({ type: Number, default: 0 })
  position: number;

  @Prop({ type: Number, default: 0 })
  spend: number;

  @Prop({ type: Date, default: Date.now })
  syncedAt: Date;
}

export const ExternalAnalyticsMetricSchema = SchemaFactory.createForClass(ExternalAnalyticsMetric);

ExternalAnalyticsMetricSchema.index(
  {
    provider: 1,
    date: 1,
    source: 1,
    medium: 1,
    campaign: 1,
    landingPath: 1,
    device: 1,
  },
  { unique: true, sparse: true },
);
ExternalAnalyticsMetricSchema.index({ provider: 1, date: -1 });
