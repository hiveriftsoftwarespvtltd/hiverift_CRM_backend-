import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type TelegramConfigDocument = TelegramConfig & Document;

export const DEFAULT_NOTIFY_EVENTS: string[] = [
  'lead_created',
  'lead_edited',
  'lead_status_changed',
  'lead_assigned',
  'lead_reassigned',
  'lead_deleted',
  'lead_imported',
  'followup_created',
  'followup_completed',
  'remark_added',
  'call_outcome_recorded',
  'whatsapp_sent',
  'email_sent',
  'quotation_created',
  'quotation_updated',
  'deal_won',
  'deal_lost',
  'meeting_scheduled',
  'nav_tab_opened',
  'nav_lead_opened',
  'employee_action',
];

@Schema({ collection: 'telegram_intel_config', timestamps: true })
export class TelegramConfig {
  @Prop({ required: true, unique: true, default: 'singleton' })
  key: string;

  @Prop({ default: true })
  enabled: boolean;

  @Prop({ type: [String], default: [] })
  allowedChatIds: string[];

  @Prop({ type: [String], default: DEFAULT_NOTIFY_EVENTS })
  enabledEventTypes: string[];

  @Prop({ type: [String], default: [] })
  mutedEmployeeIds: string[];

  @Prop({ default: true })
  hourlyReportEnabled: boolean;

  @Prop({ default: true })
  dailyReportEnabled: boolean;

  @Prop({ default: 20 })
  dailyReportHourIst: number;

  @Prop({ default: '' })
  lastHourlyReportKey: string;

  @Prop({ default: '' })
  lastDailyReportKey: string;
}

export const TelegramConfigSchema = SchemaFactory.createForClass(TelegramConfig);
