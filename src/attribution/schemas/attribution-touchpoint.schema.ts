import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type AttributionTouchpointDocument = AttributionTouchpoint & Document;

/**
 * Individual observed visit / touchpoint in a visitor's journey prior to or following lead submission.
 */
@Schema({ timestamps: true, collection: 'attribution_touchpoints' })
export class AttributionTouchpoint {
  @Prop({ required: true, trim: true, index: true })
  visitorId: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead', index: true })
  leadObjectId?: Types.ObjectId;

  @Prop({ trim: true, index: true })
  crmLeadId?: string;

  @Prop({ trim: true, default: 'direct', index: true })
  source: string;

  @Prop({ trim: true, default: '(none)', index: true })
  medium: string;

  @Prop({ trim: true, default: 'direct_unknown', index: true })
  canonicalChannel: string;

  @Prop({ trim: true })
  rawSource?: string;

  @Prop({ trim: true })
  rawMedium?: string;

  @Prop({ trim: true, index: true })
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

  @Prop({ type: Boolean, default: true, index: true })
  isDirect: boolean;

  @Prop({ type: Boolean, default: true })
  consentGranted: boolean;

  @Prop({ type: Date, required: true, default: Date.now, index: true })
  timestamp: Date;

  @Prop({ type: Date })
  retentionExpiresAt?: Date;
}

export const AttributionTouchpointSchema = SchemaFactory.createForClass(AttributionTouchpoint);

AttributionTouchpointSchema.index({ visitorId: 1, timestamp: -1 });
AttributionTouchpointSchema.index({ leadObjectId: 1, timestamp: 1 });
AttributionTouchpointSchema.index({ retentionExpiresAt: 1 }, { expireAfterSeconds: 0 });
