import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type CrmActivityLogDocument = CrmActivityLog & Document;

@Schema({ collection: 'crm_activity_logs', timestamps: true })
export class CrmActivityLog {
  @Prop({ required: true, unique: true, index: true })
  eventId: string;

  @Prop({ type: Types.ObjectId, ref: 'User', index: true })
  userId?: Types.ObjectId;

  @Prop({ trim: true, default: 'System' })
  userName: string;

  @Prop({ trim: true, default: 'system' })
  role: string;

  @Prop({ required: true, index: true })
  eventType: string;

  @Prop({ required: true, index: true })
  module: string;

  @Prop({ trim: true })
  tabName?: string;

  @Prop({ trim: true })
  entityType?: string;

  @Prop({ trim: true, index: true })
  entityId?: string;

  @Prop({ trim: true, index: true })
  leadId?: string;

  @Prop({ trim: true })
  leadName?: string;

  @Prop({ trim: true })
  leadSource?: string;

  @Prop({ type: Object })
  previousValue?: Record<string, any>;

  @Prop({ type: Object })
  newValue?: Record<string, any>;

  @Prop({ type: Object, default: {} })
  metadata?: Record<string, any>;

  @Prop({ trim: true })
  sessionId?: string;

  @Prop({ trim: true })
  route?: string;

  @Prop({ trim: true })
  ipAddress?: string;

  createdAt?: Date;
  updatedAt?: Date;
}

export const CrmActivityLogSchema = SchemaFactory.createForClass(CrmActivityLog);
CrmActivityLogSchema.index({ createdAt: -1 });
// Auto-expire activity logs after 30 days to protect MongoDB Atlas M0 512MB quota
CrmActivityLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60, name: 'crm_activity_ttl_30d' });
CrmActivityLogSchema.index({ userId: 1, createdAt: -1 });
CrmActivityLogSchema.index({ leadId: 1, createdAt: -1 });
CrmActivityLogSchema.index({ eventType: 1, createdAt: -1 });
CrmActivityLogSchema.index({ module: 1, createdAt: -1 });
