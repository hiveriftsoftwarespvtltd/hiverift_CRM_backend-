import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleSyncLogDocument = GoogleSyncLog & Document;

@Schema({ collection: 'google_sync_logs', timestamps: true })
export class GoogleSyncLog {
  @Prop({ required: true, index: true })
  eventId: string;

  @Prop({ trim: true, index: true })
  crmLeadId?: string;

  @Prop({ trim: true })
  leadName?: string;

  @Prop({ required: true, enum: ['crm', 'google_sheets'] })
  sourceSystem: string;

  @Prop({ required: true, enum: ['google_sheets', 'crm'] })
  destinationSystem: string;

  @Prop({ type: Types.ObjectId, ref: 'GoogleLinkedSpreadsheet', index: true })
  linkedSpreadsheetId?: Types.ObjectId;

  @Prop({ trim: true })
  spreadsheetId?: string;

  @Prop({ trim: true })
  spreadsheetName?: string;

  @Prop({ trim: true })
  worksheetName?: string;

  @Prop({ required: true })
  operation: string;

  @Prop({ type: Object, default: {} })
  changedFields: Record<string, any>;

  @Prop({ required: true, index: true })
  status: string;

  @Prop({ type: Object })
  responseDetails?: Record<string, any>;

  @Prop({ type: String })
  errorDetails?: string;

  @Prop({ type: Number })
  durationMs?: number;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  actorUserId?: Types.ObjectId;
}

export const GoogleSyncLogSchema = SchemaFactory.createForClass(GoogleSyncLog);
GoogleSyncLogSchema.index({ createdAt: -1 });
GoogleSyncLogSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 3 * 24 * 60 * 60, name: 'createdAt_ttl_3d' },
);
