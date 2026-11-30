import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleSyncEventDocument = GoogleSyncEvent & Document;

export enum SyncEventStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  SUCCESS = 'success',
  FAILED = 'failed',
  CONFLICT = 'conflict',
  SKIPPED = 'skipped',
  QUARANTINED = 'quarantined',
}

@Schema({ collection: 'google_sync_events', timestamps: true })
export class GoogleSyncEvent {
  @Prop({ required: true, unique: true, index: true })
  eventId: string;

  @Prop({ index: true })
  correlationId?: string;

  @Prop({ trim: true, index: true })
  crmLeadId?: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead', index: true })
  leadObjectId?: Types.ObjectId;

  @Prop({ trim: true })
  leadName?: string;

  @Prop({ required: true, enum: ['crm', 'google_sheets'], index: true })
  sourceSystem: string;

  @Prop({ required: true, enum: ['google_sheets', 'crm'], index: true })
  destinationSystem: string;

  @Prop({ type: Types.ObjectId, ref: 'GoogleLinkedSpreadsheet', index: true })
  linkedSpreadsheetId?: Types.ObjectId;

  @Prop({ trim: true, index: true })
  spreadsheetId?: string;

  @Prop({ trim: true })
  spreadsheetName?: string;

  @Prop({ trim: true })
  worksheetId?: string;

  @Prop({ trim: true })
  worksheetName?: string;

  @Prop({
    required: true,
    enum: ['create', 'update', 'archive', 'row_missing', 'reconcile'],
  })
  operation: string;

  @Prop({ type: Object, default: {} })
  changedFields: Record<string, any>;

  @Prop({ type: Object })
  rowValuesSnapshot?: Record<string, any>;

  @Prop({ type: Date, default: Date.now, index: true })
  eventTimestamp: Date;

  @Prop({ type: Number, default: 1 })
  version: number;

  @Prop({
    type: String,
    enum: Object.values(SyncEventStatus),
    default: SyncEventStatus.PENDING,
    index: true,
  })
  status: string;

  @Prop({ type: Number, default: 0 })
  retryCount: number;

  @Prop({ type: Number, default: 5 })
  maxRetries: number;

  @Prop({ type: Date, index: true })
  nextRetryAt?: Date;

  @Prop({ trim: true })
  errorCode?: string;

  @Prop({ trim: true })
  errorMessage?: string;

  @Prop({ type: Date })
  processedAt?: Date;

  @Prop({ type: Date })
  workerLockedUntil?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  triggeredBy?: Types.ObjectId;

  @Prop({ trim: true })
  triggeredByName?: string;
}

export const GoogleSyncEventSchema = SchemaFactory.createForClass(GoogleSyncEvent);
GoogleSyncEventSchema.index({ status: 1, nextRetryAt: 1, createdAt: 1 });
GoogleSyncEventSchema.index({ crmLeadId: 1, spreadsheetId: 1, createdAt: -1 });
