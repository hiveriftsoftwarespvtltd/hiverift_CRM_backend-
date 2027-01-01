import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type LeadDocument = Lead & Document;

export enum LeadStatus {
  NEW = 'new',
  ASSIGNED = 'assigned',
  NOT_CONNECTED = 'not_connected',
  NOT_PICKED = 'not_picked',
  CONTACTED = 'contacted',
  INTERESTED = 'interested',
  REQUIREMENT = 'requirement',
  QUOTATION = 'quotation',
  NEGOTIATION = 'negotiation',
  WON = 'won',
  LOST = 'lost',
}

export enum LeadSource {
  META = 'META',
  FACEBOOK = 'facebook',
  FACEBOOK_ADS = 'Facebook Ads',
  GOOGLE = 'google',
  WEBSITE = 'website',
  REFERRAL = 'referral',
  CALLING = 'calling',
  WHATSAPP = 'whatsapp',
  OTHER = 'other',
}

@Schema({ _id: false })
class FollowUp {
  @Prop({ type: Types.ObjectId, auto: true })
  _id: Types.ObjectId;

  @Prop({ required: true })
  date: Date;

  @Prop({ type: String, enum: ['call', 'whatsapp', 'email', 'meeting'], default: 'call' })
  type: string;

  @Prop()
  notes: string;

  @Prop()
  outcome: string;

  @Prop()
  nextAction: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  createdBy: Types.ObjectId;

  @Prop({ default: Date.now })
  createdAt: Date;
}

const FollowUpSchema = SchemaFactory.createForClass(FollowUp);

@Schema({ _id: false })
class Note {
  @Prop({ type: Types.ObjectId, auto: true })
  _id: Types.ObjectId;

  @Prop({ required: true })
  text: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  createdBy: Types.ObjectId;

  @Prop({ default: Date.now })
  createdAt: Date;
}
const NoteSchema = SchemaFactory.createForClass(Note);

@Schema({ _id: false })
class ChatMessage {
  @Prop({ type: Types.ObjectId, auto: true })
  _id: Types.ObjectId;

  @Prop()
  whatsappMessageId?: string;

  @Prop({ type: String, enum: ['incoming', 'outgoing'], default: 'incoming' })
  direction: string;

  @Prop({ type: String, enum: ['customer', 'agent', 'system'], default: 'customer' })
  senderType: string;

  @Prop({ required: true })
  message: string;

  @Prop()
  mediaUrl?: string;

  @Prop()
  mediaType?: string;

  @Prop()
  mediaId?: string;

  @Prop()
  fileName?: string;

  @Prop()
  phone?: string;

  @Prop({ type: String, enum: ['sending', 'sent', 'delivered', 'read', 'failed'], default: 'sent' })
  status: string;

  @Prop({ default: Date.now })
  createdAt: Date;
}
const ChatMessageSchema = SchemaFactory.createForClass(ChatMessage);

@Schema({ _id: false })
class SlaTransferEntry {
  @Prop({ type: Types.ObjectId, auto: true })
  _id: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  fromUserId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  fromUserName: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  toUserId?: Types.ObjectId;

  @Prop({ trim: true })
  toUserName?: string;

  @Prop()
  assignedAt?: Date;

  @Prop({ default: Date.now })
  missedAt: Date;

  @Prop({ trim: true })
  reason?: string;
}
const SlaTransferEntrySchema = SchemaFactory.createForClass(SlaTransferEntry);

@Schema({ timestamps: true })
export class Lead {
  @Prop({ unique: true })
  leadId: string;

  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ trim: true })
  company: string;

  @Prop({ required: true, trim: true })
  phone: string;

  @Prop({ trim: true })
  whatsapp: string;

  @Prop({ trim: true, lowercase: true })
  email: string;

  @Prop({ trim: true })
  city: string;

  @Prop({ trim: true })
  address: string;

  @Prop()
  requirement: string;

  @Prop({ enum: Object.values(LeadSource), default: LeadSource.OTHER })
  source: string;

  @Prop({ type: String, default: '' })
  meetingMode: string;

  @Prop({ type: String })
  meeting_mode: string;

  @Prop({ type: String })
  meetingType: string;

  @Prop({ type: Number, default: 0 })
  estimatedValue: number;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  assignedTo: Types.ObjectId;

  @Prop({ enum: Object.values(LeadStatus), default: LeadStatus.NEW })
  status: string;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  createdBy: Types.ObjectId;

  @Prop({ type: Date })
  nextFollowup: Date;

  @Prop({ type: Date })
  lastReminderHandledAt: Date;

  @Prop({ type: [FollowUpSchema], default: [] })
  followups: FollowUp[];

  @Prop({ type: [NoteSchema], default: [] })
  notes: Note[];

  @Prop({ type: [ChatMessageSchema], default: [] })
  messages: ChatMessage[];

  @Prop({ default: false })
  isConverted: boolean;

  @Prop({ type: Types.ObjectId, ref: 'Client' })
  clientRef: Types.ObjectId;

  @Prop()
  lostReason: string;

  // Meta Lead Ads Integration & Attribution Fields
  @Prop({ type: String, sparse: true, unique: true, index: true })
  metaLeadId?: string;

  @Prop({ type: String })
  platform?: string;

  @Prop({ type: String })
  campaignId?: string;

  @Prop({ type: String })
  campaignName?: string;

  @Prop({ type: String })
  adSetId?: string;

  @Prop({ type: String })
  adSetName?: string;

  @Prop({ type: String })
  adId?: string;

  @Prop({ type: String })
  adName?: string;

  @Prop({ type: String })
  formId?: string;

  @Prop({ type: String })
  formName?: string;

  @Prop({ type: Object })
  metaRawData?: Record<string, any>;

  // Google Sheets Two-Way Sync Metadata (Additive, backward-compatible)
  @Prop({ trim: true })
  website?: string;

  @Prop({ type: String, trim: true, default: 'medium' })
  priority?: string;

  @Prop({ default: false, index: true })
  isArchived?: boolean;

  @Prop({ type: Date })
  archivedAt?: Date;

  @Prop({ trim: true })
  archivedReason?: string;

  @Prop({ type: Number, default: 1 })
  syncVersion?: number;

  // Additive Marketing Lead Tracking & Campaign Attribution Fields
  @Prop({ unique: true, sparse: true, trim: true })
  marketingReference?: string;

  @Prop({ type: Date })
  statusUpdatedAt?: Date;

  @Prop({ unique: true, sparse: true, trim: true, index: true })
  googleLeadId?: string;

  @Prop({ trim: true })
  utmSource?: string;

  @Prop({ trim: true })
  utmMedium?: string;

  @Prop({ trim: true })
  utmCampaign?: string;

  @Prop({ trim: true })
  utmContent?: string;

  @Prop({ trim: true })
  utmTerm?: string;

  // Additive Website Traffic & Multi-Touch Attribution Fields
  @Prop({ trim: true, index: true })
  originType?: string; // 'website_form' | 'meta_instant_form' | 'google_ads_lead_form' | 'manual' | 'call' | 'whatsapp' | 'google_sheet' | 'csv_import'

  @Prop({ trim: true })
  utmId?: string;

  @Prop({ trim: true })
  gclid?: string;

  @Prop({ trim: true })
  gbraid?: string;

  @Prop({ trim: true })
  wbraid?: string;

  @Prop({ trim: true })
  fbclid?: string;

  @Prop({ trim: true })
  placement?: string;

  @Prop({ trim: true, index: true })
  visitorId?: string;

  @Prop({ trim: true })
  landingPath?: string;

  @Prop({ trim: true })
  referrerHost?: string;

  @Prop({ trim: true })
  serviceCategory?: string;

  @Prop({ trim: true })
  formType?: string;

  @Prop({ type: Types.ObjectId, ref: 'LeadAttribution' })
  attributionRef?: Types.ObjectId;

  @Prop({ type: Object })
  qualification?: {
    isQualified: boolean;
    qualifiedAt?: Date;
    qualifiedBy?: Types.ObjectId;
    qualifiedByName?: string;
    contactable?: boolean;
    relevantServiceNeed?: boolean;
    budgetFit?: boolean;
    decisionAuthority?: boolean;
    timeline?: string;
    notes?: string;
  };

  @Prop({ type: Date })
  appointmentBookedAt?: Date;

  @Prop({ trim: true })
  appointmentNotes?: string;

  // 10-Minute First-Contact SLA & Auto-Reassignment Tracking
  @Prop({ type: Date })
  slaAssignedAt?: Date;

  @Prop({ type: Date })
  slaDeadlineAt?: Date;

  @Prop({
    type: String,
    enum: ['none', 'pending', 'processing', 'met', 'reassigned', 'escalated'],
    default: 'none',
    index: true,
  })
  slaStatus?: string;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  slaVisitedUserIds?: Types.ObjectId[];

  @Prop({ type: [SlaTransferEntrySchema], default: [] })
  slaTransferHistory?: SlaTransferEntry[];

  @Prop({ type: Date })
  slaBreakPausedAt?: Date;

  @Prop({ type: Number })
  slaRemainingMsOnBreak?: number;

  @Prop({ type: Date })
  lastFollowupDueAlertFor?: Date;

  // Duplicate Lead Marker (for external form submissions: Website / Facebook / Instagram)
  @Prop({ default: false, index: true })
  isDuplicate?: boolean;

  @Prop({ type: Types.ObjectId, ref: 'Lead' })
  duplicateOfId?: Types.ObjectId;

  @Prop({ trim: true })
  duplicateOfLeadId?: string;

  @Prop({ trim: true })
  duplicateMatchReason?: string; // 'phone' | 'email' | 'phone+email'
}

export const LeadSchema = SchemaFactory.createForClass(Lead);
LeadSchema.index({ slaStatus: 1, slaDeadlineAt: 1 });
LeadSchema.index({ status: 1, nextFollowup: 1 });

// Auto-generate Unique Sequential Lead ID
LeadSchema.pre<LeadDocument>('save', async function () {
  if (!this.leadId) {
    const Model = this.constructor as any;
    const lastDoc = await Model.findOne({ leadId: { $regex: /^LEAD-\d+$/ } }).sort({ leadId: -1, createdAt: -1 });
    let nextNum = 1;
    if (lastDoc && lastDoc.leadId) {
      const match = lastDoc.leadId.match(/LEAD-(\d+)/);
      if (match) nextNum = parseInt(match[1], 10) + 1;
    }
    // Safeguard against any existing ID collision
    while (await Model.findOne({ leadId: `LEAD-${String(nextNum).padStart(4, '0')}` })) {
      nextNum++;
    }
    this.leadId = `LEAD-${String(nextNum).padStart(4, '0')}`;
  }
});
