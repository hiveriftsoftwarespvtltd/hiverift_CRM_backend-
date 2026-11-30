import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleSyncConflictDocument = GoogleSyncConflict & Document;

export enum ConflictResolutionStatus {
  PENDING = 'pending',
  RESOLVED_CRM = 'resolved_crm',
  RESOLVED_SHEETS = 'resolved_sheets',
  RESOLVED_MANUAL = 'resolved_manual',
  DISMISSED = 'dismissed',
}

@Schema({ collection: 'google_sync_conflicts', timestamps: true })
export class GoogleSyncConflict {
  @Prop({ required: true, unique: true, index: true })
  conflictId: string;

  @Prop({ trim: true, index: true })
  eventId?: string;

  @Prop({ required: true, trim: true, index: true })
  crmLeadId: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead', index: true })
  leadObjectId?: Types.ObjectId;

  @Prop({ trim: true })
  leadName?: string;

  @Prop({ type: Types.ObjectId, ref: 'GoogleLinkedSpreadsheet', index: true })
  linkedSpreadsheetId?: Types.ObjectId;

  @Prop({ trim: true, index: true })
  spreadsheetId: string;

  @Prop({ trim: true })
  spreadsheetName?: string;

  @Prop({ trim: true })
  worksheetId?: string;

  @Prop({ trim: true })
  worksheetName?: string;

  @Prop({ required: true, trim: true })
  fieldName: string;

  @Prop({ type: String, default: '' })
  crmValue: string;

  @Prop({ type: String, default: '' })
  googleSheetsValue: string;

  @Prop({ type: String, default: '' })
  previousSyncedValue: string;

  @Prop({ type: Number })
  crmVersion?: number;

  @Prop({ type: Number })
  sheetsVersion?: number;

  @Prop({ type: Date })
  crmTimestamp?: Date;

  @Prop({ type: Date })
  sheetsTimestamp?: Date;

  @Prop({ type: Date, default: Date.now })
  detectedAt: Date;

  @Prop({
    type: String,
    enum: Object.values(ConflictResolutionStatus),
    default: ConflictResolutionStatus.PENDING,
    index: true,
  })
  resolutionStatus: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  resolvedBy?: Types.ObjectId;

  @Prop({ trim: true })
  resolvedByName?: string;

  @Prop({ type: String })
  resolutionValue?: string;

  @Prop({ type: Date })
  resolvedAt?: Date;
}

export const GoogleSyncConflictSchema = SchemaFactory.createForClass(GoogleSyncConflict);
GoogleSyncConflictSchema.index({ crmLeadId: 1, fieldName: 1, resolutionStatus: 1 });
