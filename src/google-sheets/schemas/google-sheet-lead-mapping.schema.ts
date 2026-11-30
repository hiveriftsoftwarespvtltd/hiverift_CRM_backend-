import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleSheetLeadMappingDocument = GoogleSheetLeadMapping & Document;

@Schema({ collection: 'google_sheet_lead_mappings', timestamps: true })
export class GoogleSheetLeadMapping {
  @Prop({ required: true, trim: true, index: true })
  crmLeadId: string;

  @Prop({ type: Types.ObjectId, ref: 'Lead', required: true, index: true })
  leadObjectId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'GoogleLinkedSpreadsheet', required: true, index: true })
  linkedSpreadsheetId: Types.ObjectId;

  @Prop({ required: true, trim: true, index: true })
  spreadsheetId: string;

  @Prop({ required: true, trim: true })
  worksheetId: string;

  @Prop({ required: true, trim: true })
  worksheetName: string;

  // Operational locator cache ONLY — never used as permanent record identity
  @Prop({ type: Number })
  lastKnownRowNumber?: number;

  @Prop({ type: Number, default: 1 })
  lastSyncedVersion: number;

  @Prop({ type: Object, default: {} })
  lastSyncedValues: Record<string, any>;

  @Prop({ type: Object, default: {} })
  fieldTimestamps?: Record<string, string>;

  @Prop({ type: Date })
  lastSyncedAt?: Date;

  @Prop({ enum: ['crm', 'google_sheets'], default: 'crm' })
  lastSyncOrigin?: string;

  @Prop({ enum: ['active', 'archived', 'sheet_row_missing'], default: 'active', index: true })
  archivedStatus: string;
}

export const GoogleSheetLeadMappingSchema = SchemaFactory.createForClass(GoogleSheetLeadMapping);
GoogleSheetLeadMappingSchema.index(
  { crmLeadId: 1, spreadsheetId: 1, worksheetId: 1 },
  { unique: true },
);
