import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type TrackingIntegrationConfigDocument = TrackingIntegrationConfig & Document;

export type TrackingProviderType =
  | 'ga4'
  | 'gtm'
  | 'gsc'
  | 'google_ads'
  | 'meta_capi'
  | 'looker_studio'
  | 'privacy';

@Schema({ timestamps: true, collection: 'tracking_integrations' })
export class TrackingIntegrationConfig {
  @Prop({ required: true, unique: true, trim: true, index: true })
  provider: string; // 'ga4' | 'gtm' | 'gsc' | 'google_ads' | 'meta_capi' | 'looker_studio' | 'privacy'

  @Prop({
    trim: true,
    enum: ['connected', 'pending_connection', 'error', 'disabled'],
    default: 'pending_connection',
  })
  connectionStatus: string;

  @Prop({ trim: true })
  measurementId?: string; // GA4 G-XXXXXXXXXX

  @Prop({ trim: true })
  propertyId?: string; // GA4 Numeric Property ID

  @Prop({ trim: true })
  containerId?: string; // GTM-XXXXXXX

  @Prop({ trim: true })
  stagingContainerId?: string;

  @Prop({ trim: true })
  datasetId?: string; // Meta Pixel / Dataset ID

  @Prop({ trim: true })
  adAccountId?: string; // Meta Ad Account act_...

  @Prop({ trim: true })
  siteUrl?: string; // Google Search Console property URL

  @Prop({ trim: true })
  customerId?: string; // Google Ads Customer ID

  @Prop({ trim: true })
  testEventCode?: string; // Meta CAPI test_event_code

  @Prop({ select: false })
  encryptedAccessToken?: string;

  @Prop({ select: false })
  encryptedRefreshToken?: string;

  @Prop({ select: false })
  encryptedApiSecret?: string;

  @Prop({ type: Number, default: 90 })
  attributionWindowDays: number;

  @Prop({ type: Object })
  configurationMetadata?: Record<string, any>;

  @Prop({ type: Date })
  lastSyncAt?: Date;

  @Prop({ trim: true })
  lastSyncError?: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  updatedBy?: Types.ObjectId;
}

export const TrackingIntegrationConfigSchema =
  SchemaFactory.createForClass(TrackingIntegrationConfig);
