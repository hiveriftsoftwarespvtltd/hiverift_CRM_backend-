import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type GoogleLinkedSpreadsheetDocument = GoogleLinkedSpreadsheet & Document;

@Schema({ _id: false })
export class ColumnMappingEntry {
  @Prop({ required: true, trim: true })
  crmField: string;

  @Prop({ required: true, trim: true })
  sheetColumn: string;

  @Prop({ type: Number })
  columnIndex?: number;

  @Prop({ default: false })
  required?: boolean;

  @Prop({ default: false })
  systemManaged?: boolean;
}

const ColumnMappingEntrySchema = SchemaFactory.createForClass(ColumnMappingEntry);

@Schema({ _id: false })
export class LeadSyncScope {
  @Prop({
    type: String,
    enum: ['all', 'by_source', 'by_status', 'by_assigned', 'manual'],
    default: 'all',
  })
  mode: string;

  @Prop({ type: [String], default: [] })
  sources?: string[];

  @Prop({ type: [String], default: [] })
  statuses?: string[];

  @Prop({ type: [String], default: [] })
  assignedEmployeeIds?: string[];
}

const LeadSyncScopeSchema = SchemaFactory.createForClass(LeadSyncScope);

@Schema({ collection: 'google_linked_spreadsheets', timestamps: true })
export class GoogleLinkedSpreadsheet {
  @Prop({ type: Types.ObjectId, ref: 'GoogleConnection', required: true, index: true })
  connectionId: Types.ObjectId;

  @Prop({ required: true, trim: true, index: true })
  spreadsheetId: string;

  @Prop({ required: true, trim: true })
  spreadsheetName: string;

  @Prop({ trim: true })
  spreadsheetUrl?: string;

  @Prop({ required: true, trim: true })
  worksheetId: string;

  @Prop({ required: true, trim: true })
  worksheetName: string;

  @Prop({ default: false })
  syncEnabled: boolean;

  @Prop({ default: false })
  crmToSheetsEnabled: boolean;

  @Prop({ default: false })
  sheetsToCrmEnabled: boolean;

  @Prop({
    type: String,
    enum: ['idle', 'active', 'paused', 'error'],
    default: 'idle',
    index: true,
  })
  syncStatus: string;

  @Prop({ type: LeadSyncScopeSchema, default: () => ({ mode: 'all' }) })
  leadScope: LeadSyncScope;

  @Prop({ type: [ColumnMappingEntrySchema], default: [] })
  mappingConfiguration: ColumnMappingEntry[];

  @Prop({ type: [String], default: [] })
  headersSnapshot: string[];

  @Prop({ default: false })
  mappingValidated: boolean;

  @Prop({ type: Date })
  mappingValidatedAt?: Date;

  @Prop({ type: Date })
  lastSuccessfulSyncAt?: Date;

  @Prop({ type: Number, default: 0 })
  pendingEventsCount: number;

  @Prop({ type: Number, default: 0 })
  failedEventsCount: number;

  @Prop({ trim: true })
  lastError?: string;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  createdBy: Types.ObjectId;

  @Prop({ trim: true })
  createdByName?: string;
}

export const GoogleLinkedSpreadsheetSchema = SchemaFactory.createForClass(GoogleLinkedSpreadsheet);
GoogleLinkedSpreadsheetSchema.index({ spreadsheetId: 1, worksheetName: 1 }, { unique: true });
