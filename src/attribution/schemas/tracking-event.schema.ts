import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type TrackingEventDocument = TrackingEvent & Document;

export const ALLOWED_CONVERSION_EVENTS = [
  'page_view',
  'form_start',
  'generate_lead',
  'click_phone',
  'click_whatsapp',
  'appointment_booked',
  'qualify_lead',
  'close_convert_lead',
  'payment_received',
] as const;

@Schema({ timestamps: true, collection: 'tracking_events' })
export class TrackingEvent {
  @Prop({ required: true, unique: true, trim: true, index: true })
  eventId: string;

  @Prop({ required: true, trim: true, enum: [...ALLOWED_CONVERSION_EVENTS], index: true })
  eventName: string;

  @Prop({
    required: true,
    trim: true,
    enum: ['web', 'crm_server', 'meta_webhook', 'google_ads_webhook'],
    default: 'web',
    index: true,
  })
  eventOrigin: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead', index: true })
  leadObjectId?: Types.ObjectId;

  @Prop({ trim: true, index: true })
  crmLeadId?: string;

  @Prop({ trim: true, index: true })
  visitorId?: string;

  @Prop({ trim: true, index: true })
  canonicalChannel?: string;

  @Prop({ trim: true })
  source?: string;

  @Prop({ trim: true })
  medium?: string;

  @Prop({ trim: true })
  campaign?: string;

  @Prop({ trim: true })
  serviceCategory?: string;

  @Prop({ trim: true })
  formType?: string;

  @Prop({ type: Number })
  value?: number;

  @Prop({ trim: true, default: 'INR' })
  currency?: string;

  @Prop({ trim: true, default: 'not_sent' })
  ga4Status: string; // 'sent' | 'skipped_no_config' | 'skipped_consent' | 'failed' | 'not_sent'

  @Prop({ trim: true, default: 'not_sent' })
  capiStatus: string; // 'sent' | 'skipped_no_config' | 'skipped_consent' | 'failed' | 'not_sent'

  @Prop({ trim: true, default: 'processed' })
  processingStatus: string;

  @Prop({ trim: true })
  errorMessage?: string;

  @Prop({ type: Date, required: true, default: Date.now, index: true })
  eventTimestamp: Date;
}

export const TrackingEventSchema = SchemaFactory.createForClass(TrackingEvent);

TrackingEventSchema.index({ eventName: 1, eventTimestamp: -1 });
TrackingEventSchema.index({ leadObjectId: 1, eventName: 1 });
