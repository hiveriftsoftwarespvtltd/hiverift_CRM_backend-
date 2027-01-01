import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException, Optional, Inject, forwardRef } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { Lead, LeadDocument, LeadStatus, LeadSource } from './schemas/lead.schema';
import { Client, ClientDocument } from '../clients/schemas/client.schema';
import { Quotation, QuotationDocument } from '../quotations/schemas/quotation.schema';
import { Payment, PaymentDocument } from '../payments/schemas/payment.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import {
  WhatsappConversation,
  WhatsappConversationDocument,
  ConversationSourceType,
  ConversationStatus,
} from '../whatsapp-campaigns/schemas/whatsapp-conversation.schema';
import { CreateLeadDto } from './dto/create-lead.dto';
import { UpdateLeadDto } from './dto/update-lead.dto';
import { CreateFollowupDto } from './dto/create-followup.dto';
import { LeadRoundRobinService } from './lead-round-robin.service';

function sanitizePhone(phoneStr?: string): string {
  if (!phoneStr) return '';
  const digits = String(phoneStr).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

import { NotificationsService } from '../notifications/notifications.service';
import { GoogleSyncService } from '../google-sheets/services/google-sync.service';
import { GoogleSyncWorkerService } from '../google-sheets/services/google-sync-worker.service';
import { MarketingSyncService } from '../marketing/services/marketing-sync.service';
import { AttributionEngineService } from '../attribution/services/attribution-engine.service';
import { TouchpointCollectorService } from '../attribution/services/touchpoint-collector.service';
import { QualifyLeadDto, BookAppointmentDto } from '../attribution/dto/qualify-lead.dto';
import { WhatsappInboxService } from '../whatsapp-campaigns/services/whatsapp-inbox.service';
import { CrmActivityService } from '../telegram-intel/services/crm-activity.service';
import { SalesTelegramService } from '../sales-telegram/services/sales-telegram.service';
import { SmartSalesAutomationService } from '../sales-telegram/services/smart-sales-automation.service';
import { LeadSlaService } from './lead-sla.service';
import { buildHmiPayloadFromLeadDoc, pushLeadToHmi } from '../services/hmiWebhook';

@Injectable()
export class LeadsService {
  constructor(
    @InjectModel(Lead.name) private leadModel: Model<LeadDocument>,
    @InjectModel(Client.name) private clientModel: Model<ClientDocument>,
    @InjectModel(Quotation.name) private quotationModel: Model<QuotationDocument>,
    @InjectModel(Payment.name) private paymentModel: Model<PaymentDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly leadRoundRobinService?: LeadRoundRobinService,
    @Optional() @InjectModel(WhatsappConversation.name) private conversationModel?: Model<WhatsappConversationDocument>,
    @Optional() private readonly googleSyncService?: GoogleSyncService,
    @Optional() private readonly googleSyncWorkerService?: GoogleSyncWorkerService,
    @Optional() private readonly marketingSyncService?: MarketingSyncService,
    @Optional() private readonly attributionEngine?: AttributionEngineService,
    @Optional() private readonly touchpointCollector?: TouchpointCollectorService,
    @Optional() @Inject(forwardRef(() => WhatsappInboxService)) private readonly whatsappInboxService?: WhatsappInboxService,
    @Optional() private readonly crmActivity?: CrmActivityService,
    @Optional() private readonly salesTelegram?: SalesTelegramService,
    @Optional() private readonly smartSalesAutomation?: SmartSalesAutomationService,
    @Optional() private readonly leadSlaService?: LeadSlaService,
  ) { }

  private triggerAutoFollowupTemplate(lead: any): void {
    if (!this.whatsappInboxService || !lead) return;
    setImmediate(() => {
      void this.whatsappInboxService!
        .sendAutoWelcomeFollowupTemplate(lead)
        .catch(() => {});
    });
  }

  private async attachLeadAttribution(
    lead: any,
    originType: string,
    extra: Record<string, any> = {},
  ): Promise<void> {
    try {
      if (!lead || !this.attributionEngine) return;
      await this.attributionEngine.attachAttributionToLead({
        lead,
        originType,
        visitorId: extra.visitorId || lead.visitorId,
        consentStatus: extra.consentStatus,
        consentVersion: extra.consentVersion,
        signal: {
          source: extra.source || lead.utmSource || lead.source,
          medium: extra.medium || lead.utmMedium,
          campaign: extra.campaign || lead.utmCampaign || lead.campaignName,
          content: extra.content || lead.utmContent || lead.adName,
          term: extra.term || lead.utmTerm,
          utmId: extra.utmId || lead.utmId || lead.campaignId,
          landingPath: extra.landingPath || lead.landingPath,
          referrerHost: extra.referrerHost || lead.referrerHost,
          gclid: extra.gclid || lead.gclid,
          gbraid: extra.gbraid || lead.gbraid,
          wbraid: extra.wbraid || lead.wbraid,
          fbclid: extra.fbclid || lead.fbclid,
          adId: extra.adId || lead.adId,
          adsetId: extra.adsetId || lead.adSetId,
          placement: extra.placement || lead.placement,
          originType,
        },
      });
    } catch (err: any) {
      console.error('Attribution attach failed (non-blocking):', err?.message || err);
    }
  }

  private async recordLeadEvent(
    eventName: string,
    lead: any,
    eventOrigin: 'web' | 'crm_server' | 'meta_webhook' | 'google_ads_webhook' = 'crm_server',
    value?: number,
  ): Promise<void> {
    try {
      if (!this.touchpointCollector || !lead) return;
      const suffix =
        eventName === 'generate_lead'
          ? 'init'
          : `${lead.status || 'upd'}_${lead.qualification?.qualifiedAt ? 'q' : ''}`;
      await this.touchpointCollector.recordConversionEvent({
        eventId: `${eventName}_${lead.leadId || lead._id}_${suffix}`,
        eventName,
        eventOrigin,
        leadObjectId: lead._id,
        crmLeadId: lead.leadId,
        visitorId: lead.visitorId,
        source: lead.utmSource || lead.source,
        medium: lead.utmMedium,
        campaign: lead.utmCampaign || lead.campaignName,
        serviceCategory: lead.serviceCategory,
        formType: lead.formType,
        value,
        currency: 'INR',
      });
    } catch (err: any) {
      console.error('Conversion event record failed (non-blocking):', err?.message || err);
    }
  }

  private enqueueMarketingSync(lead: any): void {
    if (!this.marketingSyncService || !lead) return;
    this.marketingSyncService.enqueueSync(lead);
  }

  private enqueueSheetsSync(
    lead: any,
    operation: 'create' | 'update' | 'archive',
    changedFields: Record<string, any> = {},
    user?: any,
  ): void {
    if (!lead) return;

    // Fire-and-forget Zero-PII push to HiveRift Marketing Intelligence (HMI)
    // Trigger on lead creation or status/assignment/city/value/campaign changes only
    const shouldPushHmi =
      operation === 'create' ||
      (operation === 'update' &&
        (changedFields.status !== undefined ||
          changedFields.assignedTo !== undefined ||
          changedFields.city !== undefined ||
          changedFields.estimatedValue !== undefined ||
          changedFields.utmCampaign !== undefined));
    if (shouldPushHmi) {
      void pushLeadToHmi(buildHmiPayloadFromLeadDoc(lead, new Date()));
    }

    if (!this.googleSyncService) return;
    setImmediate(async () => {
      try {
        const events = await this.googleSyncService!.enqueueCrmLeadChange(lead, operation, changedFields, {
          userId: user?._id ? String(user._id) : undefined,
          userName: user?.name || user?.email,
        });
        if (events?.length && this.googleSyncWorkerService) {
          this.googleSyncWorkerService.triggerImmediate();
        }
      } catch {
        // Non-blocking: Google Sheets outbox errors must never affect CRM Lead APIs
      }
    });
  }

  /**
   * Ensure newly created/imported CRM leads appear in WhatsApp Inbox automatically.
   */
  private async syncLeadsToWhatsappInbox(leads: LeadDocument[]): Promise<void> {
    if (!this.conversationModel || !leads?.length) return;
    try {
      const ops: any[] = [];
      const now = new Date();
      for (const lead of leads) {
        const cleanPhone = sanitizePhone(lead.whatsapp || lead.phone);
        if (!cleanPhone || cleanPhone.length < 7 || cleanPhone === '0000000000') continue;
        const assigneeId = lead.assignedTo || lead.createdBy || undefined;
        ops.push({
          updateOne: {
            filter: { phoneNumber: cleanPhone },
            update: {
              $setOnInsert: {
                phoneNumber: cleanPhone,
                contactName: lead.name || `Lead (${cleanPhone})`,
                sourceType: ConversationSourceType.CRM_LEAD,
                crmLeadId: lead._id,
                ownerId: lead.createdBy || assigneeId,
                assignedEmployeeId: assigneeId,
                status: ConversationStatus.ACTIVE,
                unreadCount: 0,
                isPinned: false,
                lastMessage: 'CRM Lead added — click to send template',
                lastMessageAt: now,
                lastMessageDirection: 'outgoing',
              },
            },
            upsert: true,
          },
        });
      }
      if (ops.length > 0) {
        await this.conversationModel.bulkWrite(ops, { ordered: false });
      }
    } catch {
      // Non-blocking: never fail lead creation if WhatsApp inbox sync hits an edge case
    }
  }

  private async generateLeadId(): Promise<string> {
    const leads = await this.leadModel.find({}, { leadId: 1 }).lean();
    let maxNum = 0;
    for (const l of leads) {
      if (l.leadId) {
        const match = l.leadId.match(/LEAD-(\d+)/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      }
    }
    let nextNum = maxNum + 1;
    while (await this.leadModel.findOne({ leadId: `LEAD-${String(nextNum).padStart(4, '0')}` })) {
      nextNum++;
    }
    return `LEAD-${String(nextNum).padStart(4, '0')}`;
  }

  private async generateClientId(): Promise<string> {
    const clients = await this.clientModel.find({}, { clientId: 1 }).lean();
    let maxNum = 0;
    for (const c of clients) {
      if (c.clientId) {
        const match = c.clientId.match(/CLT-(\d+)/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      }
    }
    let nextNum = maxNum + 1;
    while (await this.clientModel.findOne({ clientId: `CLT-${String(nextNum).padStart(4, '0')}` })) {
      nextNum++;
    }
    return `CLT-${String(nextNum).padStart(4, '0')}`;
  }

  async autoCreateClientFromWonLead(lead: LeadDocument, userId?: string): Promise<ClientDocument | null> {
    if (!lead || lead.status !== LeadStatus.WON) return null;

    // Check if client record already exists for this lead
    let existingClient = await this.clientModel.findOne({
      $or: [
        { leadRef: lead._id },
        ...(lead.email ? [{ email: lead.email.toLowerCase().trim() }] : []),
        ...(lead.phone ? [{ phone: lead.phone.trim() }] : []),
      ],
    });

    if (existingClient) {
      if (!existingClient.leadRef) {
        existingClient.leadRef = lead._id;
        await existingClient.save();
      }
      await this.leadModel.findByIdAndUpdate(lead._id, { clientRef: existingClient._id, isConverted: true });
      await this.quotationModel.updateMany({ lead: lead._id, client: { $exists: false } }, { client: existingClient._id });
      await this.paymentModel.updateMany({ lead: lead._id, client: { $exists: false } }, { client: existingClient._id });
      return existingClient;
    }

    // Automatically generate new client profile
    const clientId = await this.generateClientId();
    const newClient = new this.clientModel({
      clientId,
      name: lead.name,
      company: lead.company || lead.name,
      phone: lead.phone,
      whatsapp: lead.whatsapp || lead.phone,
      email: lead.email ? lead.email.toLowerCase().trim() : undefined,
      city: lead.city || undefined,
      address: lead.address || undefined,
      leadRef: lead._id,
      assignedSales: lead.assignedTo || undefined,
      createdBy: userId ? new Types.ObjectId(userId) : lead.createdBy,
      status: 'active',
      totalBusiness: lead.estimatedValue || 0,
      totalRevenue: 0,
      pendingAmount: lead.estimatedValue || 0,
    });

    const savedClient = await newClient.save();

    // Link lead to this newly converted client profile
    await this.leadModel.findByIdAndUpdate(lead._id, { clientRef: savedClient._id, isConverted: true });

    // Link quotations & payments of this lead to the newly created client
    await this.quotationModel.updateMany({ lead: lead._id }, { $set: { client: savedClient._id } });
    await this.paymentModel.updateMany({ lead: lead._id }, { $set: { client: savedClient._id } });

    // Auto-create Payment entry for this WON lead if no payment exists yet and lead has value
    let payment = await this.paymentModel.findOne({
      $or: [{ client: savedClient._id }, { lead: lead._id }],
    });

    if (!payment && (lead.estimatedValue || 0) > 0) {
      const year = new Date().getFullYear();
      const lastDoc = await this.paymentModel
        .findOne({ paymentNo: { $regex: new RegExp(`^PAY-${year}-\\d+$`) } })
        .sort({ paymentNo: -1, createdAt: -1 });

      let nextNum = 1;
      if (lastDoc && lastDoc.paymentNo) {
        const match = lastDoc.paymentNo.match(/PAY-\d+-(\d+)/);
        if (match) nextNum = parseInt(match[1], 10) + 1;
      }
      while (await this.paymentModel.findOne({ paymentNo: `PAY-${year}-${String(nextNum).padStart(4, '0')}` })) {
        nextNum++;
      }
      const paymentNo = `PAY-${year}-${String(nextNum).padStart(4, '0')}`;

      const newPayment = new this.paymentModel({
        paymentNo,
        client: savedClient._id,
        lead: lead._id,
        invoiceAmount: lead.estimatedValue || 0,
        receivedAmount: 0,
        pendingAmount: lead.estimatedValue || 0,
        status: 'pending',
        paymentMethod: 'bank_transfer',
        notes: `Automated payment ledger created for WON Lead (${lead.leadId}: ${lead.name})`,
        createdBy: userId ? new Types.ObjectId(userId) : lead.createdBy,
      });

      await newPayment.save();
    }

    return savedClient;
  }

  async createPublicLead(body: any): Promise<LeadDocument> {
    const rawPhone = body.phone || body.mobile || body.contact || body.whatsapp;
    const cleanPhone = sanitizePhone(rawPhone);
    const finalPhone = cleanPhone && cleanPhone.length === 10 ? cleanPhone : (rawPhone ? String(rawPhone).slice(-10) : '0000000000');

    const name = body.name || body.fullName || body.full_name || 'Website Visitor';
    const email = body.email ? String(body.email).toLowerCase().trim() : undefined;
    const company = body.company || body.organization || body.business || '';
    const requirement = body.requirement || body.message || body.service || body.notes || body.requirementDetails || '';
    const city = body.city || body.location || '';
    const validSources = Object.values(LeadSource) as string[];
    const rawSource = String(body.source || 'website').toLowerCase();
    const utmSource = body.utm_source || body.utmSource || undefined;
    const utmMedium = body.utm_medium || body.utmMedium || undefined;
    const utmCampaign = body.utm_campaign || body.utmCampaign || undefined;
    const utmContent = body.utm_content || body.utmContent || undefined;
    const utmTerm = body.utm_term || body.utmTerm || undefined;

    let source: string = validSources.includes(rawSource) ? rawSource : LeadSource.WEBSITE;
    const utmLower = String(utmSource || '').toLowerCase();
    if (!body.source && utmLower) {
      if (utmLower.includes('instagram') || utmLower === 'ig' || utmLower.includes('facebook') || utmLower.includes('meta') || utmLower === 'fb') {
        source = LeadSource.META;
      } else if (utmLower.includes('google') || utmLower.includes('adwords') || utmLower.includes('gads')) {
        source = LeadSource.GOOGLE;
      }
    }

    const platform =
      body.platform ||
      (utmSource ? String(utmSource).trim() : source === LeadSource.WEBSITE ? 'website_form' : source);

    const visitorId = body.visitorId || body.visitor_id || undefined;
    const originType = body.originType || (source === LeadSource.WEBSITE ? 'website_form' : source);
    const utmId = body.utm_id || body.utmId || undefined;
    const gclid = body.gclid || undefined;
    const gbraid = body.gbraid || undefined;
    const wbraid = body.wbraid || undefined;
    const fbclid = body.fbclid || undefined;
    const placement = body.placement || undefined;
    const landingPath = body.landingPath || body.landing_path || undefined;
    const referrerHost = body.referrerHost || body.referrer_host || undefined;
    const serviceCategory = body.serviceCategory || body.service_category || body.service || undefined;
    const formType = body.formType || body.form_type || undefined;

    // External Website Form Policy:
    // ALWAYS create a new lead even if phone/email already exists in CRM,
    // and mark it with isDuplicate + reference to the original lead.
    let duplicateMatch: { originalId: Types.ObjectId; originalLeadId: string; reason: string } | null = null;
    const dupConds: any[] = [];
    if (cleanPhone && cleanPhone.length === 10) {
      const phoneRegex = new RegExp(cleanPhone);
      dupConds.push({ phone: { $regex: phoneRegex } }, { whatsapp: { $regex: phoneRegex } });
    }
    if (email) {
      dupConds.push({
        email: new RegExp(`^${email.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i'),
      });
    }
    if (dupConds.length > 0 && typeof this.leadModel.findOne === 'function') {
      const dupQuery: any = this.leadModel.findOne({ $or: dupConds });
      const existingPublicLead =
        dupQuery && typeof dupQuery.sort === 'function'
          ? await dupQuery.sort({ createdAt: 1 }).select('_id leadId phone whatsapp email').lean()
          : await dupQuery;
      if (existingPublicLead) {
        const phoneMatched =
          Boolean(cleanPhone && cleanPhone.length === 10) &&
          (String(existingPublicLead.phone || '').includes(cleanPhone) ||
            String(existingPublicLead.whatsapp || '').includes(cleanPhone));
        const emailMatched =
          Boolean(email) &&
          String(existingPublicLead.email || '').toLowerCase().trim() === email;
        const reason =
          phoneMatched && emailMatched ? 'phone+email' : phoneMatched ? 'phone' : 'email';
        duplicateMatch = {
          originalId: existingPublicLead._id as Types.ObjectId,
          originalLeadId: existingPublicLead.leadId || String(existingPublicLead._id),
          reason,
        };
      }
    }

    // Auto-generate leadId
    const leadId = await this.generateLeadId();
    const assignee = this.leadRoundRobinService ? await this.leadRoundRobinService.getNextAssignee() : null;

    const initialNotes: any[] = [];
    if (assignee) {
      initialNotes.push({
        _id: new Types.ObjectId(),
        text: `Auto-assigned to ${assignee.name} via Round Robin`,
        createdAt: new Date(),
      });
    }
    if (duplicateMatch) {
      initialNotes.push({
        _id: new Types.ObjectId(),
        text: `Duplicate Lead detected (matched ${duplicateMatch.reason} with ${duplicateMatch.originalLeadId}). Created as a separate lead for new enquiry.`,
        createdAt: new Date(),
      });
    }

    const newLead = new this.leadModel({
      leadId,
      name,
      phone: finalPhone,
      whatsapp: finalPhone,
      email,
      company,
      requirement,
      city,
      source,
      platform,
      originType,
      visitorId,
      utmId,
      gclid,
      gbraid,
      wbraid,
      fbclid,
      placement,
      landingPath,
      referrerHost,
      serviceCategory,
      formType,
      campaignId: body.campaignId || body.campaign_id || undefined,
      campaignName: body.campaignName || body.campaign_name || utmCampaign || undefined,
      adSetId: body.adSetId || body.adset_id || body.adGroupId || body.adgroup_id || undefined,
      adSetName: body.adSetName || body.adset_name || undefined,
      adId: body.adId || body.ad_id || undefined,
      adName: body.adName || body.ad_name || utmContent || undefined,
      utmSource: utmSource ? String(utmSource).trim() : undefined,
      utmMedium: utmMedium ? String(utmMedium).trim() : undefined,
      utmCampaign: utmCampaign ? String(utmCampaign).trim() : undefined,
      utmContent: utmContent ? String(utmContent).trim() : undefined,
      utmTerm: utmTerm ? String(utmTerm).trim() : undefined,
      meetingMode: body.meetingMode || body.meeting_mode || '',
      status: assignee ? LeadStatus.ASSIGNED : LeadStatus.NEW,
      statusUpdatedAt: new Date(),
      assignedTo: assignee ? assignee._id : undefined,
      createdBy: undefined,
      isDuplicate: Boolean(duplicateMatch),
      duplicateOfId: duplicateMatch?.originalId,
      duplicateOfLeadId: duplicateMatch?.originalLeadId,
      duplicateMatchReason: duplicateMatch?.reason,
      notes: initialNotes,
    });

    const savedLead = await newLead.save();
    await this.syncLeadsToWhatsappInbox([savedLead]);
    this.triggerAutoFollowupTemplate(savedLead);
    this.enqueueSheetsSync(savedLead, 'create');
    this.enqueueMarketingSync(savedLead);
    await this.attachLeadAttribution(savedLead, originType, {
      visitorId,
      consentStatus: body.consentStatus,
      consentVersion: body.consentVersion,
    });
    await this.recordLeadEvent('generate_lead', savedLead, 'crm_server');

    // Trigger realtime notification to assigned rep & admin / management team
    const dupTag = duplicateMatch ? ' [DUPLICATE]' : '';
    const dupNote = duplicateMatch ? ` (Duplicate ${duplicateMatch.reason} of ${duplicateMatch.originalLeadId})` : '';
    try {
      if (assignee) {
        await this.notificationsService.create({
          userId: assignee._id.toString(),
          title: `🌐 New Website Lead Assigned${dupTag}: ${name}`,
          message: `A new incoming lead (${finalPhone})${dupNote} was auto-assigned to you.`,
          type: 'lead_assigned',
        });
      }

      const admins = await this.userModel.find({ role: { $in: ['admin', 'management'] } }, { _id: 1 }).lean();
      for (const admin of admins) {
        await this.notificationsService.create({
          userId: admin._id.toString(),
          title: `🌐 New Website Lead${dupTag}: ${name}`,
          message: `A new lead has been submitted via Landing Page form (${finalPhone})${dupNote}${assignee ? ` and auto-assigned to ${assignee.name}` : ''}.`,
          type: 'lead_assigned',
        });
      }
    } catch (e) {
      // Ignore notification error
    }

    void this.crmActivity?.recordEvent({
      eventType: 'lead_created',
      module: 'leads',
      entityType: 'lead',
      entityId: String(savedLead._id),
      leadId: savedLead.leadId,
      leadName: savedLead.name,
      leadSource: savedLead.source || 'website',
      newValue: { status: savedLead.status, phone: savedLead.phone },
      actionLabel: 'Public website lead created',
    });
    if (assignee && assignee.name) {
      void this.leadSlaService?.startSlaForLead(savedLead._id, assignee._id);
      void this.salesTelegram?.enqueueAssignmentAlert({
        eventType: 'new_assignment',
        leadObjectId: String(savedLead._id),
        leadName: savedLead.name,
        employeeId: assignee._id,
        employeeName: assignee.name,
      });
      void this.smartSalesAutomation?.emitAssignmentEventToN8n(savedLead, String(assignee._id), undefined, false);
    }
    return savedLead;
  }

  /**
   * Additive Google Ads Lead Form Extension Webhook handler.
   * Authenticates via timing-safe comparison against process.env.GOOGLE_ADS_WEBHOOK_KEY.
   */
  async ingestGoogleAdsWebhook(payload: any): Promise<{ lead: LeadDocument; duplicate: boolean }> {
    const expectedKey = process.env.GOOGLE_ADS_WEBHOOK_KEY;
    if (!expectedKey) {
      throw new ForbiddenException('Google Ads webhook key is not configured on the server');
    }

    const providedKey = String(payload?.google_key || '');
    const expectedBuf = Buffer.from(expectedKey, 'utf8');
    const providedBuf = Buffer.from(providedKey, 'utf8');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      throw new ForbiddenException('Invalid Google Ads webhook key');
    }

    const googleLeadId = payload?.lead_id ? String(payload.lead_id).trim() : '';
    if (googleLeadId) {
      const existingByGoogleId = await this.leadModel.findOne({ googleLeadId });
      if (existingByGoogleId) {
        return { lead: existingByGoogleId, duplicate: true };
      }
    }

    let name = '';
    let phone = '';
    let email: string | undefined;
    let company = '';
    let city = '';
    const extraFields: string[] = [];

    const columns = Array.isArray(payload?.user_column_data) ? payload.user_column_data : [];
    for (const col of columns) {
      const colId = String(col?.column_id || col?.column_name || '').toUpperCase();
      const val = col?.string_value ? String(col.string_value).trim() : '';
      if (!val) continue;

      if (colId.includes('FULL_NAME') || colId === 'NAME') {
        name = val;
      } else if (colId.includes('FIRST_NAME') && !name) {
        name = val;
      } else if (colId.includes('LAST_NAME')) {
        name = name ? `${name} ${val}`.trim() : val;
      } else if (colId.includes('PHONE')) {
        phone = val;
      } else if (colId.includes('EMAIL')) {
        email = val.toLowerCase().trim();
      } else if (colId.includes('COMPANY')) {
        company = val;
      } else if (colId.includes('CITY')) {
        city = val;
      } else {
        extraFields.push(`${col?.column_name || col?.column_id}: ${val}`);
      }
    }

    const cleanPhone = sanitizePhone(phone);
    const finalPhone = cleanPhone && cleanPhone.length === 10 ? cleanPhone : phone ? String(phone).slice(-10) : '0000000000';

    // Secondary deduplication on phone / email (enriches missing Google campaign metadata)
    const dupConditions: any[] = [];
    if (cleanPhone && cleanPhone.length === 10) {
      const phoneRegex = new RegExp(cleanPhone);
      dupConditions.push({ phone: { $regex: phoneRegex } }, { whatsapp: { $regex: phoneRegex } });
    }
    if (email) {
      dupConditions.push({ email: new RegExp(`^${email.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i') });
    }

    if (dupConditions.length > 0) {
      const existingLead = await this.leadModel.findOne({ $or: dupConditions });
      if (existingLead) {
        let updated = false;
        if (googleLeadId && !existingLead.googleLeadId) {
          existingLead.googleLeadId = googleLeadId;
          updated = true;
        }
        if (payload?.campaign_id && !existingLead.campaignId) {
          existingLead.campaignId = String(payload.campaign_id);
          updated = true;
        }
        if (payload?.adgroup_id && !existingLead.adSetId) {
          existingLead.adSetId = String(payload.adgroup_id);
          updated = true;
        }
        if (payload?.creative_id && !existingLead.adId) {
          existingLead.adId = String(payload.creative_id);
          updated = true;
        }
        if (payload?.form_id && !existingLead.formId) {
          existingLead.formId = String(payload.form_id);
          updated = true;
        }
        if (updated) {
          await existingLead.save();
        }
        return { lead: existingLead, duplicate: true };
      }
    }

    const leadId = await this.generateLeadId();
    const assignee = this.leadRoundRobinService ? await this.leadRoundRobinService.getNextAssignee() : null;

    const newLead = new this.leadModel({
      leadId,
      name: name || 'Google Ads Lead',
      phone: finalPhone,
      whatsapp: finalPhone,
      email,
      company,
      city,
      requirement:
        extraFields.length > 0
          ? extraFields.join(' | ')
          : `Submitted Google Ads Lead Form (${payload?.form_id || 'Lead Form'})`,
      source: LeadSource.GOOGLE,
      platform: 'google_ads',
      googleLeadId: googleLeadId || undefined,
      campaignId: payload?.campaign_id ? String(payload.campaign_id) : undefined,
      campaignName: payload?.campaign_name ? String(payload.campaign_name) : undefined,
      adSetId: payload?.adgroup_id ? String(payload.adgroup_id) : undefined,
      adSetName: payload?.adgroup_name ? String(payload.adgroup_name) : undefined,
      adId: payload?.creative_id ? String(payload.creative_id) : undefined,
      adName: payload?.creative_name ? String(payload.creative_name) : undefined,
      formId: payload?.form_id ? String(payload.form_id) : undefined,
      utmSource: payload?.utm_source || 'google',
      utmMedium: payload?.utm_medium || 'cpc',
      utmCampaign: payload?.campaign_name || payload?.utm_campaign || undefined,
      status: assignee ? LeadStatus.ASSIGNED : LeadStatus.NEW,
      statusUpdatedAt: new Date(),
      assignedTo: assignee ? assignee._id : undefined,
      notes: assignee
        ? [
            {
              _id: new Types.ObjectId(),
              text: `Google Ads Lead auto-assigned to ${assignee.name} via Round Robin`,
              createdAt: new Date(),
            },
          ]
        : [],
    });

    const savedLead = await newLead.save();
    await this.syncLeadsToWhatsappInbox([savedLead]);
    this.triggerAutoFollowupTemplate(savedLead);
    this.enqueueSheetsSync(savedLead, 'create');
    this.enqueueMarketingSync(savedLead);
    await this.attachLeadAttribution(savedLead, 'google_ads_lead_form', {
      source: 'google',
      medium: 'cpc',
      campaign: payload?.campaign_name || payload?.utm_campaign,
      gclid: payload?.gclid,
    });
    await this.recordLeadEvent('generate_lead', savedLead, 'google_ads_webhook');

    try {
      if (assignee) {
        await this.notificationsService.create({
          userId: assignee._id.toString(),
          title: `🔍 New Google Ads Lead: ${savedLead.name}`,
          message: `A new Google Ads lead (${finalPhone}) was auto-assigned to you.`,
          type: 'lead_assigned',
        });
      }
      const admins = await this.userModel.find({ role: { $in: ['admin', 'management'] } }, { _id: 1 }).lean();
      for (const admin of admins) {
        await this.notificationsService.create({
          userId: admin._id.toString(),
          title: `🔍 New Google Ads Lead: ${savedLead.name}`,
          message: `Lead ${savedLead.leadId} captured from Google Ads${assignee ? ` -> Assigned to ${assignee.name}` : ''}.`,
          type: 'lead_assigned',
        });
      }
    } catch {
      // Ignore notification error
    }

    if (assignee && assignee._id) {
      void this.leadSlaService?.startSlaForLead(savedLead._id, assignee._id);
      void this.salesTelegram?.enqueueAssignmentAlert({
        eventType: 'new_assignment',
        leadObjectId: String(savedLead._id),
        leadName: savedLead.name,
        employeeId: assignee._id,
        employeeName: assignee.name || 'Sales Representative',
      });
      void this.smartSalesAutomation?.emitAssignmentEventToN8n(savedLead, String(assignee._id), undefined, false);
    }
    void this.crmActivity?.recordEvent({
      eventType: 'lead_created',
      module: 'leads',
      entityType: 'lead',
      entityId: String(savedLead._id),
      leadId: savedLead.leadId,
      leadName: savedLead.name,
      leadSource: savedLead.source || 'google',
      newValue: { status: savedLead.status, assignedTo: assignee?.name || 'Unassigned' },
      actionLabel: 'Google Ads lead created',
    });
    return { lead: savedLead, duplicate: false };
  }

  async create(createLeadDto: CreateLeadDto, userId: string, user?: any): Promise<LeadDocument> {
    const cleanPhone = sanitizePhone(createLeadDto.phone);
    if (!cleanPhone || cleanPhone.length !== 10) {
      throw new BadRequestException('Phone number must be a valid 10-digit number (e.g. 9876543210)');
    }

    const cleanWhatsapp = createLeadDto.whatsapp ? sanitizePhone(createLeadDto.whatsapp) : cleanPhone;
    if (cleanWhatsapp && cleanWhatsapp.length !== 10) {
      throw new BadRequestException('WhatsApp number must be a valid 10-digit number');
    }

    const cleanEmail = createLeadDto.email ? createLeadDto.email.toLowerCase().trim() : undefined;

    // Check Duplicate Lead by Phone (regex matches any format e.g. +91 9876543210, 09876543210, 9876543210) or Email
    const phoneRegex = new RegExp(cleanPhone);
    const duplicateConditions: any[] = [
      { phone: { $regex: phoneRegex } },
      { whatsapp: { $regex: phoneRegex } },
    ];
    if (cleanEmail) {
      duplicateConditions.push({ email: new RegExp(`^${cleanEmail.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i') });
    }

    const existingLead = await this.leadModel.findOne({ $or: duplicateConditions });
    if (existingLead) {
      throw new ConflictException(
        `Duplicate Lead Error: A lead with phone ${cleanPhone}${cleanEmail ? ' or email' : ''} already exists! (Lead ID: ${existingLead.leadId}, Name: ${existingLead.name})`
      );
    }

    const leadId = await this.generateLeadId();
    const mode = createLeadDto.meetingMode || 'online';
    const payload: any = {
      ...createLeadDto,
      phone: cleanPhone,
      whatsapp: cleanWhatsapp,
      email: cleanEmail,
      meetingMode: mode,
      leadId,
      createdBy: new Types.ObjectId(userId),
    };

    // If user is sales executive, automatically assign to themselves
    if (user?.role === 'sales') {
      payload.assignedTo = new Types.ObjectId(userId);
      payload.status = LeadStatus.ASSIGNED;
    } else if (createLeadDto.assignedTo) {
      payload.assignedTo = new Types.ObjectId(createLeadDto.assignedTo);
      payload.status = LeadStatus.ASSIGNED;
    } else {
      payload.status = LeadStatus.NEW;
    }

    // Newly created / generated lead always starts in pipeline, never converted to client on generation
    payload.isConverted = false;
    payload.statusUpdatedAt = new Date();
    delete payload.clientRef;

    const lead = new this.leadModel(payload);
    const saved = await lead.save();
    await this.syncLeadsToWhatsappInbox([saved]);
    this.triggerAutoFollowupTemplate(saved);
    this.enqueueSheetsSync(saved, 'create', payload, user);
    this.enqueueMarketingSync(saved);
    const manualOrigin = createLeadDto.originType || (saved.source === 'website' ? 'website_form' : 'manual');
    await this.attachLeadAttribution(saved, manualOrigin);
    await this.recordLeadEvent('generate_lead', saved, 'crm_server');
    if (saved.assignedTo) {
      void this.leadSlaService?.startSlaForLead(saved._id, saved.assignedTo);
      void this.smartSalesAutomation?.emitAssignmentEventToN8n(saved, String(saved.assignedTo), userId, false);
      void this.userModel.findById(saved.assignedTo).select('name').lean().then((u) => {
        if (u?.name) {
          void this.salesTelegram?.enqueueAssignmentAlert({
            eventType: 'new_assignment',
            leadObjectId: String(saved._id),
            leadName: saved.name,
            employeeId: saved.assignedTo,
            employeeName: u.name,
          });
        }
      }).catch(() => {});
    }
    void this.crmActivity?.recordEvent({
      userId,
      userName: user?.name,
      role: user?.role,
      eventType: 'lead_created',
      module: 'leads',
      entityType: 'lead',
      entityId: String(saved._id),
      leadId: saved.leadId,
      leadName: saved.name,
      leadSource: saved.source,
      newValue: { status: saved.status, phone: saved.phone },
      actionLabel: 'Created new lead',
    });
    return saved;
  }

  async findAll(query: any, user: any): Promise<{ leads: LeadDocument[]; total: number }> {
    const { search, status, source, meetingMode, assignedTo, page = 1, limit = 20, startDate, endDate } = query;
    const filter: any = {};

    // Sales users see only their assigned leads or leads created by them
    if (user.role === 'sales') {
      const uId = user._id ? user._id.toString() : user.id;
      filter.$or = [
        { assignedTo: new Types.ObjectId(uId) },
        { assignedTo: uId },
        { createdBy: new Types.ObjectId(uId) },
        { createdBy: uId },
      ];
    }

    if (search) {
      // Find all users whose name or email matches search term
      const matchingUsers = await this.userModel.find(
        {
          $or: [
            { name: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
          ],
        },
        { _id: 1 },
      ).lean();

      const matchingUserIds = matchingUsers.map((u) => u._id);

      const searchConditions: any[] = [
        { name: { $regex: search, $options: 'i' } },
        { company: { $regex: search, $options: 'i' } },
        { phone: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { leadId: { $regex: search, $options: 'i' } },
        { city: { $regex: search, $options: 'i' } },
        { requirement: { $regex: search, $options: 'i' } },
      ];

      if (matchingUserIds.length > 0) {
        searchConditions.push(
          { assignedTo: { $in: matchingUserIds } },
          { createdBy: { $in: matchingUserIds } },
        );
      }

      if (filter.$or) {
        filter.$and = [
          { $or: filter.$or },
          { $or: searchConditions },
        ];
        delete filter.$or;
      } else {
        filter.$or = searchConditions;
      }
    }

    if (status && status !== 'all') {
      filter.status = status;
    }

    if (source && source !== 'all') {
      const srcStr = String(source).trim();
      if (/^facebook\s*ads$/i.test(srcStr)) {
        filter.source = { $regex: /^facebook\s*ads$/i };
      } else if (srcStr.toUpperCase() === 'META' || /^facebook$/i.test(srcStr) || /^meta$/i.test(srcStr)) {
        filter.source = { $in: ['META', 'facebook', 'META_LEAD_AD', /^meta$/i, /^facebook$/i, /^fb$/i] };
      } else {
        filter.source = { $regex: new RegExp(`^${srcStr}$`, 'i') };
      }
    }

    if (meetingMode && meetingMode !== 'all') {
      filter.meetingMode = meetingMode;
    }

    if (assignedTo && user.role !== 'sales') {
      filter.assignedTo = new Types.ObjectId(assignedTo);
    }

    // Followup specific filter (overdue / today / upcoming) using IST (+05:30) day boundaries
    if (query.followupFilter === 'overdue') {
      const { start: startOfToday } = this.getIstDayBounds();
      filter.nextFollowup = { $lt: startOfToday, $ne: null };
      filter.status = { $nin: ['won', 'lost'] };
    } else if (query.followupFilter === 'today') {
      const { start: startOfToday, end: endOfToday } = this.getIstDayBounds();
      filter.nextFollowup = { $gte: startOfToday, $lte: endOfToday };
      filter.status = { $nin: ['won', 'lost'] };
    } else if (query.followupFilter === 'upcoming') {
      const { end: endOfToday } = this.getIstDayBounds();
      filter.nextFollowup = { $gt: endOfToday };
      filter.status = { $nin: ['won', 'lost'] };
    }

    // Date range filter (IST +05:30 aligned to match Marketing & Dashboard)
    if (startDate || endDate) {
      const gte = startDate ? this.parseIstBoundaryDate(startDate, 'start') : null;
      const lte = endDate ? this.parseIstBoundaryDate(endDate, 'end') : null;
      if (gte || lte) {
        filter.createdAt = {};
        if (gte) filter.createdAt.$gte = gte;
        if (lte) filter.createdAt.$lte = lte;
      }
    }

    const sortOrder: any = query.followupFilter === 'upcoming' ? { nextFollowup: 1, createdAt: -1 } : { createdAt: -1 };
    const skip = (Number(page) - 1) * Number(limit);
    const [leads, total] = await Promise.all([
      this.leadModel
        .find(filter)
        .populate('assignedTo', 'name email role')
        .populate('createdBy', 'name email role')
        .skip(skip)
        .limit(Number(limit))
        .sort(sortOrder),
      this.leadModel.countDocuments(filter),
    ]);

    return { leads, total };
  }

  async findOne(id: string): Promise<any> {
    const lead = await this.leadModel
      .findById(id)
      .populate('assignedTo', 'name email role phone')
      .populate('createdBy', 'name email role')
      .populate('clientRef', 'clientId name company email phone')
      .populate('followups.createdBy', 'name email role')
      .populate('notes.createdBy', 'name email role');

    if (!lead) throw new NotFoundException('Lead not found');

    const quotations = await this.quotationModel
      .find({ lead: lead._id })
      .select('quotationNo status totalAmount subtotal discount validUntil templateType createdAt updatedAt')
      .sort({ createdAt: -1 })
      .lean();

    const obj = (lead.toObject ? lead.toObject() : lead) as any;
    obj.quotations = quotations || [];
    return obj;
  }

  async update(id: string, updateLeadDto: UpdateLeadDto, userId?: string, user?: any): Promise<LeadDocument> {
    const existing = await this.leadModel.findById(id);
    if (!existing) throw new NotFoundException('Lead not found');

    const payload: any = { ...updateLeadDto };

    if (updateLeadDto.phone) {
      const cleanPhone = sanitizePhone(updateLeadDto.phone);
      if (cleanPhone.length !== 10) {
        throw new BadRequestException('Phone number must be a valid 10-digit number');
      }
      payload.phone = cleanPhone;

      // Duplicate check for another lead using regex
      const phoneRegex = new RegExp(cleanPhone);
      const conflict = await this.leadModel.findOne({
        _id: { $ne: new Types.ObjectId(id) },
        $or: [{ phone: { $regex: phoneRegex } }, { whatsapp: { $regex: phoneRegex } }],
      });
      if (conflict) {
        throw new ConflictException(
          `Duplicate Lead Error: Phone number ${cleanPhone} already belongs to another lead (${conflict.leadId}: ${conflict.name}).`
        );
      }
    }

    if (updateLeadDto.whatsapp) {
      const cleanWhatsapp = sanitizePhone(updateLeadDto.whatsapp);
      if (cleanWhatsapp.length !== 10) {
        throw new BadRequestException('WhatsApp number must be a valid 10-digit number');
      }
      payload.whatsapp = cleanWhatsapp;
    }

    if (updateLeadDto.email) {
      const cleanEmail = updateLeadDto.email.toLowerCase().trim();
      payload.email = cleanEmail;

      const conflict = await this.leadModel.findOne({
        _id: { $ne: new Types.ObjectId(id) },
        email: cleanEmail,
      });
      if (conflict) {
        throw new ConflictException(
          `Duplicate Lead Error: Email address ${cleanEmail} already belongs to another lead (${conflict.leadId}: ${conflict.name}).`
        );
      }
    }

    if (updateLeadDto.meetingMode) {
      payload.meetingMode = updateLeadDto.meetingMode;
    }

    // If sales role, do not allow changing assignedTo
    const isSales = (user?.role || '').toLowerCase().trim() === 'sales';
    if (isSales) {
      delete payload.assignedTo;
    } else if (updateLeadDto.assignedTo && Types.ObjectId.isValid(updateLeadDto.assignedTo)) {
      payload.assignedTo = new Types.ObjectId(updateLeadDto.assignedTo);
      if (existing.status === LeadStatus.NEW && !payload.status) {
        payload.status = LeadStatus.ASSIGNED;
      }
    } else if (updateLeadDto.assignedTo === '' || updateLeadDto.assignedTo === null) {
      delete payload.assignedTo;
      payload.$unset = { ...(payload.$unset || {}), assignedTo: '' };
    }

    if (payload.status && payload.status !== existing.status) {
      payload.statusUpdatedAt = new Date();
    }

    const lead = await this.leadModel.findByIdAndUpdate(
      id,
      { ...payload, $inc: { syncVersion: 1 } },
      { returnDocument: 'after' },
    );
    if (!lead) throw new NotFoundException('Lead not found');

    if (lead.status === LeadStatus.WON) {
      await this.autoCreateClientFromWonLead(lead, userId);
      if (existing.status !== LeadStatus.WON) {
        await this.recordLeadEvent('close_convert_lead', lead, 'crm_server', lead.estimatedValue || 0);
      }
    }

    this.enqueueSheetsSync(lead, 'update', payload, user);
    this.enqueueMarketingSync(lead);
    if (payload.assignedTo && String(payload.assignedTo) !== String(existing.assignedTo || '')) {
      const prevAssignedId = existing.assignedTo ? String(existing.assignedTo) : null;
      if (!payload.status || payload.status === LeadStatus.ASSIGNED || payload.status === LeadStatus.NEW) {
        void this.leadSlaService?.startSlaForLead(lead._id, payload.assignedTo);
      }
      void this.smartSalesAutomation?.emitAssignmentEventToN8n(
        lead,
        String(payload.assignedTo),
        userId || (user?._id ? String(user._id) : undefined),
        Boolean(prevAssignedId),
      );
      void this.userModel.findById(payload.assignedTo).select('name').lean().then((u) => {
        if (u?.name) {
          void this.salesTelegram?.enqueueAssignmentAlert({
            eventType: prevAssignedId ? 'reassignment' : 'new_assignment',
            leadObjectId: String(lead._id),
            leadName: lead.name,
            employeeId: payload.assignedTo,
            employeeName: u.name,
          });
          void this.crmActivity?.recordEvent({
            userId: userId || user?._id,
            userName: user?.name,
            role: user?.role,
            eventType: prevAssignedId ? 'lead_reassigned' : 'lead_assigned',
            module: 'leads',
            entityType: 'lead',
            entityId: String(lead._id),
            leadId: lead.leadId,
            leadName: lead.name,
            leadSource: lead.source,
            previousValue: { assignedTo: prevAssignedId },
            newValue: { assignedTo: String(payload.assignedTo), assignedToName: u.name },
            actionLabel: prevAssignedId ? `Reassigned to ${u.name}` : `Assigned to ${u.name}`,
          });
        }
      }).catch(() => {});
    }
    // FULL_DIFF_UPGRADED
    if (payload.status && payload.status !== existing.status) {
      if (lead.status !== LeadStatus.NEW && lead.status !== LeadStatus.ASSIGNED) {
        void this.leadSlaService?.markSlaMet(lead._id);
      }
      if (lead.status === LeadStatus.INTERESTED) {
        void this.smartSalesAutomation?.emitInterestedEventToN8n(lead, userId || (user?._id ? String(user._id) : undefined), existing.status);
      }
      void this.salesTelegram?.enqueueStatusChangeAlert({
        leadObjectId: String(lead._id),
        leadName: lead.name,
        oldStatus: existing.status,
        newStatus: lead.status,
        updatedByName: user?.name,
        updatedByUserId: userId || (user?._id ? String(user._id) : undefined),
        assignedEmployeeId: lead.assignedTo,
      });
      void this.crmActivity?.recordEvent({
        userId: userId || user?._id,
        userName: user?.name,
        role: user?.role,
        eventType: 'lead_status_changed',
        module: 'leads',
        entityType: 'lead',
        entityId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        leadSource: lead.source,
        previousValue: { status: existing.status },
        newValue: { status: lead.status },
        metadata: { phone: lead.phone, company: lead.company, city: lead.city, nextFollowup: lead.nextFollowup, lostReason: lead.lostReason },
        actionLabel: `Status changed from ${existing.status} to ${lead.status}`,
      });
      if (lead.status === LeadStatus.WON || lead.status === LeadStatus.LOST) {
        void this.crmActivity?.recordEvent({
          userId: userId || user?._id,
          userName: user?.name,
          role: user?.role,
          eventType: lead.status === LeadStatus.WON ? 'deal_won' : 'deal_lost',
          module: 'leads',
          entityType: 'lead',
          entityId: String(lead._id),
          leadId: lead.leadId,
          leadName: lead.name,
          leadSource: lead.source,
          previousValue: { status: existing.status },
          newValue: { status: lead.status },
          actionLabel: lead.status === LeadStatus.WON ? 'Lead marked WON' : 'Lead marked LOST',
        });
      }
    } else {
      const prevDiff: Record<string, any> = {};
      const newDiff: Record<string, any> = {};
      for (const k of ['name', 'phone', 'email', 'company', 'city', 'estimatedValue', 'nextFollowup', 'requirement', 'source']) {
        if (payload[k] !== undefined && String((existing as any)[k] ?? '') !== String(payload[k] ?? '')) {
          prevDiff[k] = (existing as any)[k] ?? 'empty';
          newDiff[k] = payload[k];
        }
      }
      void this.crmActivity?.recordEvent({
        userId: userId || user?._id,
        userName: user?.name,
        role: user?.role,
        eventType: 'lead_edited',
        module: 'leads',
        entityType: 'lead',
        entityId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        leadSource: lead.source,
        previousValue: prevDiff,
        newValue: Object.keys(newDiff).length > 0 ? newDiff : { updatedFields: Object.keys(payload) },
        metadata: { phone: lead.phone, company: lead.company, city: lead.city },
        actionLabel: 'Updated lead details',
      });
    }
    return lead;
  }

  async updateStatus(id: string, status: string, lostReason?: string, userId?: string): Promise<any> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    const oldStatus = lead.status;
    lead.status = status;
    if (oldStatus !== status) {
      lead.statusUpdatedAt = new Date();
    }
    if (lostReason !== undefined) {
      lead.lostReason = lostReason;
    }
    if (status !== LeadStatus.LOST && !lostReason) {
      lead.lostReason = undefined as any;
    }

    // Auto-record stage change activity note
    if (oldStatus !== status) {
      const stageNote = status === LeadStatus.LOST
        ? `Pipeline stage marked CLOSED LOST${lostReason ? ` - Reason: ${lostReason}` : ''}`
        : status === LeadStatus.WON
        ? `Pipeline stage marked CLOSED WON - Converted to Active Client`
        : `Pipeline stage moved from ${oldStatus.toUpperCase()} to ${status.toUpperCase()}`;

      lead.notes.push({
        _id: new Types.ObjectId(),
        text: stageNote,
        createdBy: userId ? new Types.ObjectId(userId) : (undefined as any),
        createdAt: new Date(),
      } as any);
    }

    await lead.save();

    if (lead.status === LeadStatus.WON) {
      await this.autoCreateClientFromWonLead(lead, userId);
      if (oldStatus !== LeadStatus.WON) {
        await this.recordLeadEvent('close_convert_lead', lead, 'crm_server', lead.estimatedValue || 0);
      }
    }

    this.enqueueSheetsSync(lead, 'update', { status }, userId ? { _id: userId } : undefined);
    this.enqueueMarketingSync(lead);
    if (oldStatus !== status) {
      if (status !== LeadStatus.NEW && status !== LeadStatus.ASSIGNED) {
        void this.leadSlaService?.markSlaMet(lead._id);
      }
      if (status === LeadStatus.INTERESTED) {
        void this.smartSalesAutomation?.emitInterestedEventToN8n(lead, userId, oldStatus);
      }
      void this.salesTelegram?.enqueueStatusChangeAlert({
        leadObjectId: String(lead._id),
        leadName: lead.name,
        oldStatus,
        newStatus: status,
        updatedByUserId: userId,
        assignedEmployeeId: lead.assignedTo,
      });
      void this.crmActivity?.recordEvent({
        userId,
        eventType: 'lead_status_changed',
        module: 'leads',
        entityType: 'lead',
        entityId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        leadSource: lead.source,
        previousValue: { status: oldStatus },
        newValue: { status },
        metadata: {
          phone: lead.phone,
          company: lead.company,
          city: lead.city,
          nextFollowup: lead.nextFollowup,
          ...(lostReason ? { lostReason } : {}),
          ...(lead.notes?.length ? { remark: lead.notes[lead.notes.length - 1]?.text } : {}),
        },
        actionLabel: `Status changed from ${oldStatus} to ${status}`,
      });
      if (status === LeadStatus.WON || status === LeadStatus.LOST) {
        void this.crmActivity?.recordEvent({
          userId,
          eventType: status === LeadStatus.WON ? 'deal_won' : 'deal_lost',
          module: 'leads',
          entityType: 'lead',
          entityId: String(lead._id),
          leadId: lead.leadId,
          leadName: lead.name,
          leadSource: lead.source,
          previousValue: { status: oldStatus },
          newValue: { status, ...(lostReason ? { lostReason } : {}) },
          actionLabel: status === LeadStatus.WON ? 'Lead marked WON' : 'Lead marked LOST',
        });
      }
    }
    return this.findOne(id);
  }

  async assign(id: string, assignedTo: string, userId?: string): Promise<any> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    if (!assignedTo) {
      lead.assignedTo = undefined as any;
      lead.notes.push({
        _id: new Types.ObjectId(),
        text: 'Lead unassigned by admin',
        createdBy: userId ? new Types.ObjectId(userId) : (undefined as any),
        createdAt: new Date(),
      } as any);
      await lead.save();
    this.enqueueSheetsSync(lead, 'update', { assignedTo }, userId ? { _id: userId } : undefined);
    this.enqueueMarketingSync(lead);
      return this.findOne(id);
    }

    const prevAssigneeId = lead.assignedTo ? String(lead.assignedTo) : null;
    const prevAssignee = prevAssigneeId ? await this.userModel.findById(prevAssigneeId).select('name').lean() : null;
    const assignee = await this.userModel.findById(assignedTo).select('name email');
    if (!assignee) {
      throw new NotFoundException('Target assignee user not found');
    }

    lead.assignedTo = new Types.ObjectId(assignedTo);
    if (lead.status === LeadStatus.NEW) {
      lead.status = LeadStatus.ASSIGNED;
      lead.statusUpdatedAt = new Date();
    }

    lead.notes.push({
      _id: new Types.ObjectId(),
      text: `Lead assigned to ${assignee.name || 'Sales Representative'}`,
      createdBy: userId ? new Types.ObjectId(userId) : (undefined as any),
      createdAt: new Date(),
    } as any);

    await lead.save();
    this.enqueueSheetsSync(lead, 'update', { assignedTo }, userId ? { _id: userId } : undefined);
    this.enqueueMarketingSync(lead);

    try {
      await this.notificationsService.create({
        userId: assignedTo,
        title: `📌 Lead Assigned: ${lead.name}`,
        message: `Admin assigned lead ${lead.leadId} (${lead.phone}) to you.`,
        type: 'lead_assigned',
      });
    } catch {
      // Ignore notification error
    }

    if (prevAssigneeId !== String(assignedTo)) {
      void this.leadSlaService?.startSlaForLead(lead._id, assignedTo);
      void this.smartSalesAutomation?.emitAssignmentEventToN8n(lead, String(assignedTo), userId, Boolean(prevAssigneeId));
      void this.salesTelegram?.enqueueAssignmentAlert({
        eventType: prevAssigneeId ? 'reassignment' : 'new_assignment',
        leadObjectId: String(lead._id),
        leadName: lead.name,
        employeeId: assignedTo,
        employeeName: assignee.name || 'Sales Representative',
      });
    }
    void this.crmActivity?.recordEvent({
      userId,
      eventType: prevAssigneeId ? 'lead_reassigned' : 'lead_assigned',
      module: 'leads',
      entityType: 'lead',
      entityId: String(lead._id),
      leadId: lead.leadId,
      leadName: lead.name,
      leadSource: lead.source,
      previousValue: { assignedTo: prevAssigneeId, assignedToName: prevAssignee?.name || 'Unassigned' },
      newValue: { assignedTo, assignedToName: assignee.name || 'Employee' },
      actionLabel: prevAssigneeId ? `Reassigned from ${prevAssignee?.name || 'Previous'} to ${assignee.name}` : `Assigned to ${assignee.name}`,
    });

    return this.findOne(id);
  }

  async addFollowup(id: string, createFollowupDto: CreateFollowupDto, userId: string): Promise<LeadDocument> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    const followup = {
      ...createFollowupDto,
      _id: new Types.ObjectId(),
      createdBy: new Types.ObjectId(userId),
      createdAt: new Date(),
    };

    lead.followups.push(followup as any);
    if (createFollowupDto.date) {
      const followupDate = new Date(createFollowupDto.date);
      if (!Number.isNaN(followupDate.getTime()) && (createFollowupDto.nextAction || followupDate.getTime() > Date.now())) {
        lead.nextFollowup = followupDate;
      }
    }
    await lead.save();
    void this.leadSlaService?.markSlaMet(lead._id);
    this.enqueueSheetsSync(lead, 'update', { nextFollowup: lead.nextFollowup }, userId ? { _id: userId } : undefined);
    void this.crmActivity?.recordEvent({
      userId,
      eventType: 'followup_created',
      module: 'leads',
      entityType: 'lead',
      entityId: String(lead._id),
      leadId: lead.leadId,
      leadName: lead.name,
      leadSource: lead.source,
      newValue: { type: createFollowupDto.type || 'call', notes: createFollowupDto.notes, nextFollowup: lead.nextFollowup },
      actionLabel: 'Added lead follow-up',
    });
    const scheduledIst = lead.nextFollowup
      ? `${new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }).format(new Date(lead.nextFollowup))} IST`
      : undefined;
    void this.salesTelegram?.enqueueFollowupCreatedAlert({
      leadObjectId: String(lead._id),
      leadId: lead.leadId,
      leadName: lead.name,
      phone: lead.phone,
      currentStatus: lead.status,
      followupType: createFollowupDto.type || 'call',
      notes: createFollowupDto.notes,
      scheduledIst,
      assignedEmployeeId: lead.assignedTo,
      addedByUserId: userId,
    });
    return this.findOne(id);
  }

  async addNote(id: string, text: string, userId: string): Promise<LeadDocument> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    lead.notes.push({
      _id: new Types.ObjectId(),
      text,
      createdBy: new Types.ObjectId(userId),
      createdAt: new Date(),
    } as any);

    await lead.save();
    void this.leadSlaService?.markSlaMet(lead._id);
    this.enqueueSheetsSync(lead, 'update', { notes: text }, userId ? { _id: userId } : undefined);
    void this.crmActivity?.recordEvent({
      userId,
      eventType: 'remark_added',
      module: 'leads',
      entityType: 'lead',
      entityId: String(lead._id),
      leadId: lead.leadId,
      leadName: lead.name,
      leadSource: lead.source,
      newValue: { remark: text.slice(0, 200) },
      actionLabel: 'Added remark/note',
    });
    return this.findOne(id);
  }

  async remove(id: string): Promise<void> {
    const result = await this.leadModel.findByIdAndDelete(id);
    if (!result) throw new NotFoundException('Lead not found');
    this.marketingSyncService?.enqueueDelete([result._id]);
    void this.crmActivity?.recordEvent({
      eventType: 'lead_deleted',
      module: 'leads',
      entityType: 'lead',
      entityId: String(result._id),
      leadId: result.leadId,
      leadName: result.name,
      leadSource: result.source,
      previousValue: { status: result.status },
      actionLabel: 'Lead deleted',
    });
  }

  async delete(id: string): Promise<void> {
    return this.remove(id);
  }

  private getIstDayBounds(referenceDate = new Date()): { start: Date; end: Date } {
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(referenceDate);
    return {
      start: new Date(`${ymd}T00:00:00.000+05:30`),
      end: new Date(`${ymd}T23:59:59.999+05:30`),
    };
  }

  private parseIstBoundaryDate(value: string, boundary: 'start' | 'end'): Date | null {
    const trimmed = String(value || '').trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const suffix = boundary === 'start' ? 'T00:00:00.000+05:30' : 'T23:59:59.999+05:30';
      const parsed = new Date(`${trimmed}${suffix}`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  async getStats(user?: any): Promise<any> {
    const { start: todayStart, end: todayEnd } = this.getIstDayBounds();

    const filter: any = {};
    if (user?.role === 'sales') {
      const uId = user._id ? user._id.toString() : user.id;
      filter.$or = [
        { assignedTo: new Types.ObjectId(uId) },
        { assignedTo: uId },
      ];
    }

    const [total, byStatus, todayFollowups] = await Promise.all([
      this.leadModel.countDocuments(filter),
      this.leadModel.aggregate([
        ...(filter.$or ? [{ $match: filter }] : []),
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.leadModel.countDocuments({
        ...filter,
        nextFollowup: {
          $gte: todayStart,
          $lte: todayEnd,
        },
      }),
    ]);

    return { total, byStatus, todayFollowups };
  }

  async getTodayFollowups(user?: any): Promise<LeadDocument[]> {
    const { start: todayStart, end: todayEnd } = this.getIstDayBounds();

    const filter: any = { nextFollowup: { $gte: todayStart, $lte: todayEnd } };
    if (user?.role === 'sales') {
      const uId = user._id ? user._id.toString() : user.id;
      filter.$or = [
        { assignedTo: new Types.ObjectId(uId) },
        { assignedTo: uId },
      ];
    }

    return this.leadModel
      .find(filter)
      .populate('assignedTo', 'name email')
      .sort({ nextFollowup: 1 });
  }

  async importLeads(leadsArray: any[], userId: string, user?: any): Promise<{ importedCount: number; skippedCount: number; data: LeadDocument[] }> {
    if (!Array.isArray(leadsArray) || leadsArray.length === 0) {
      return { importedCount: 0, skippedCount: 0, data: [] };
    }

    const createdLeads: LeadDocument[] = [];
    let skippedCount = 0;
    const creatorId = new Types.ObjectId(userId);
    const processedPhones = new Set<string>();

    for (const raw of leadsArray) {
      if (!raw || (!raw.name && !raw.phone)) continue;

      const cleanPhone = sanitizePhone(raw.phone);
      const cleanEmail = raw.email ? String(raw.email).toLowerCase().trim() : undefined;

      // Validate 10 digit phone
      if (!cleanPhone || cleanPhone.length !== 10) {
        skippedCount++;
        continue;
      }

      // Check duplicates within batch
      if (processedPhones.has(cleanPhone)) {
        skippedCount++;
        continue;
      }

      const stripMetaPrefix = (val: any): string | undefined => {
        if (val === undefined || val === null) return undefined;
        const cleaned = String(val).trim().replace(/^(?:l|c|as|ag|f):/i, '').trim();
        return cleaned || undefined;
      };
      const metaLeadId = stripMetaPrefix(raw.metaLeadId || raw.leadgenId || raw.externalLeadId);

      // Check duplicates in DB with regex
      const phoneRegex = new RegExp(cleanPhone);
      const dupQuery: any[] = [{ phone: { $regex: phoneRegex } }, { whatsapp: { $regex: phoneRegex } }];
      if (cleanEmail) {
        dupQuery.push({ email: new RegExp(`^${cleanEmail.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i') });
      }
      if (metaLeadId) {
        dupQuery.push({ metaLeadId });
      }

      const existingInDb = await this.leadModel.findOne({ $or: dupQuery });
      if (existingInDb) {
        skippedCount++;
        continue;
      }

      processedPhones.add(cleanPhone);

      const leadId = await this.generateLeadId();
      const name = String(raw.name || 'Imported Prospect').trim();
      const company = raw.company ? String(raw.company).trim() : undefined;
      const city = raw.city ? String(raw.city).trim() : undefined;
      const requirement = raw.requirement ? String(raw.requirement).trim() : undefined;
      const estimatedValue = Number(raw.estimatedValue) || 0;
      const cleanWhatsapp = raw.whatsapp ? sanitizePhone(raw.whatsapp) : cleanPhone;

      const validSources = Object.values(LeadSource);
      const rawSource = raw.source ? String(raw.source).toLowerCase().trim() : 'other';
      const source = validSources.includes(rawSource as any) ? rawSource : LeadSource.OTHER;

      const validStatuses = Object.values(LeadStatus);
      const rawStatus = raw.status ? String(raw.status).toLowerCase().trim() : 'new';
      let status = validStatuses.includes(rawStatus as any) ? rawStatus : LeadStatus.NEW;

      let assignedTo: Types.ObjectId | undefined = undefined;
      if (user?.role === 'sales') {
        assignedTo = creatorId;
        status = LeadStatus.ASSIGNED;
      } else if (raw.assignedTo && Types.ObjectId.isValid(raw.assignedTo)) {
        assignedTo = new Types.ObjectId(raw.assignedTo);
        status = LeadStatus.ASSIGNED;
      }

      const payload: any = {
        leadId,
        name,
        phone: cleanPhone,
        whatsapp: cleanWhatsapp,
        email: cleanEmail,
        company,
        city,
        requirement,
        source,
        metaLeadId,
        platform: raw.platform ? String(raw.platform).trim() : undefined,
        campaignId: stripMetaPrefix(raw.campaignId),
        campaignName: raw.campaignName ? String(raw.campaignName).trim() : undefined,
        adSetId: stripMetaPrefix(raw.adSetId),
        adSetName: raw.adSetName ? String(raw.adSetName).trim() : undefined,
        adId: stripMetaPrefix(raw.adId),
        adName: raw.adName ? String(raw.adName).trim() : undefined,
        formId: stripMetaPrefix(raw.formId),
        formName: raw.formName ? String(raw.formName).trim() : undefined,
        status,
        statusUpdatedAt: new Date(),
        estimatedValue,
        assignedTo,
        createdBy: creatorId,
        meetingMode: raw.meetingMode || 'online',
      };

      const lead = new this.leadModel(payload);
      const saved = await lead.save();

      if (saved.status === LeadStatus.WON) {
        await this.autoCreateClientFromWonLead(saved, userId);
      }

      createdLeads.push(saved);
    }

    await this.syncLeadsToWhatsappInbox(createdLeads);
    for (const saved of createdLeads) {
      this.enqueueSheetsSync(saved, 'create', {}, user);
      this.enqueueMarketingSync(saved);
      void this.attachLeadAttribution(saved, saved.source === 'website' ? 'website_form' : 'csv_import');
      void this.recordLeadEvent('generate_lead', saved, 'crm_server');
    }

    if (createdLeads.length > 0) {
      void this.crmActivity?.recordEvent({
        userId,
        userName: user?.name,
        role: user?.role,
        eventType: 'lead_imported',
        module: 'leads',
        entityType: 'lead',
        newValue: { importedCount: createdLeads.length, skippedCount },
        actionLabel: `Imported ${createdLeads.length} leads`,
      });
    }

    return { importedCount: createdLeads.length, skippedCount, data: createdLeads };
  }

  async getUpcomingReminders(user: any) {
    const userObjId = Types.ObjectId.isValid(user._id?.toString()) ? new Types.ObjectId(user._id.toString()) : user._id;
    const roleLower = (user?.role || '').toLowerCase().trim();
    const isAdminOrManager = ['admin', 'management', 'super_admin', 'superadmin'].includes(roleLower);

    // Super Admin / Admin / Management never get popups (they only receive Notifications)
    if (isAdminOrManager) {
      return [];
    }

    // 3 minutes window before scheduled follow-up time:
    // Only fetch leads where nextFollowup is between (now - 30 mins) and (now + 3 mins)
    const now = Date.now();
    const windowStart = new Date(now - 30 * 60 * 1000); // 30 mins grace window for active shift
    const windowEnd = new Date(now + 3 * 60 * 1000);     // 3 mins pre-alarm window

    const query: any = {
      status: { $nin: ['won', 'lost'] },
      nextFollowup: { $gte: windowStart, $lte: windowEnd },
      $or: [
        { assignedTo: userObjId },
        { assignedTo: user._id.toString() },
        { createdBy: userObjId },
        { createdBy: user._id.toString() },
      ],
    };

    const leads = await this.leadModel
      .find(query)
      .populate('assignedTo', 'name email role phone')
      .populate('createdBy', 'name email')
      .sort({ nextFollowup: 1 })
      .lean();

    // Filter leads where lastReminderHandledAt is missing OR before nextFollowup
    const dueReminders = leads.filter((l: any) => {
      if (!l.nextFollowup) return false;
      if (!l.lastReminderHandledAt) return true;
      const followupTime = new Date(l.nextFollowup).getTime();
      const handledTime = new Date(l.lastReminderHandledAt).getTime();
      return handledTime < followupTime;
    });

    // Fire personal Telegram alert to the exact employee receiving the popup (once per scheduled timestamp)
    if (dueReminders.length > 0 && this.salesTelegram) {
      for (const l of dueReminders as any[]) {
        try {
          const dueDate = new Date(l.nextFollowup);
          const dueMs = dueDate.getTime();
          if (Number.isNaN(dueMs)) continue;
          const alreadyAlerted =
            l.lastFollowupDueAlertFor && new Date(l.lastFollowupDueAlertFor).getTime() === dueMs;
          if (alreadyAlerted) continue;

          const claimed = await this.leadModel
            .findOneAndUpdate(
              {
                _id: l._id,
                nextFollowup: dueDate,
                $expr: { $ne: ['$lastFollowupDueAlertFor', '$nextFollowup'] },
              },
              { $set: { lastFollowupDueAlertFor: dueDate } },
              { returnDocument: 'after' },
            )
            .select('_id leadId name phone status source nextFollowup')
            .lean();
          if (!claimed) continue;

          const dueIst = new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
          }).format(dueDate);
          const eventId = `followup_due_${claimed._id}_${dueMs}`;

          void this.salesTelegram.enqueueFollowupDueAlert({
            leadObjectId: String(claimed._id),
            leadId: claimed.leadId,
            leadName: claimed.name,
            phone: claimed.phone,
            currentStatus: claimed.status,
            scheduledIst: `${dueIst} IST`,
            employeeId: userObjId,
            dedupeKey: eventId,
          });
        } catch {}
      }
    }

    return dueReminders;
  }

  async logReminderOutcome(id: string, body: { note: string; nextFollowup?: string; status?: string }, user: any) {
    if (!body.note || !body.note.trim()) {
      throw new BadRequestException('Reminder outcome note is required');
    }

    const lead = await this.leadModel.findById(id);
    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    const userObjId = Types.ObjectId.isValid(user._id?.toString()) ? new Types.ObjectId(user._id.toString()) : user._id;
    const authorName = user.name || user.email || 'Sales Executive';

    // 1. Push to followups history
    lead.followups.push({
      date: new Date(),
      type: 'call',
      summary: body.note.trim(),
      nextFollowup: body.nextFollowup ? new Date(body.nextFollowup) : undefined,
      createdByName: authorName,
      createdAt: new Date(),
    } as any);

    // 2. Push to notes array
    lead.notes.push({
      text: `[Reminder Outcome]: ${body.note.trim()}`,
      createdBy: userObjId,
      createdByName: authorName,
      createdAt: new Date(),
    } as any);

    // 3. Update nextFollowup & lastReminderHandledAt
    if (body.nextFollowup) {
      lead.nextFollowup = new Date(body.nextFollowup);
    }
    lead.lastReminderHandledAt = new Date();

    // 4. Update status if provided
    if (body.status && Object.values(LeadStatus).includes(body.status as LeadStatus)) {
      const prevStatus = lead.status;
      if (lead.status !== body.status) {
        lead.statusUpdatedAt = new Date();
      }
      lead.status = body.status;
      if (body.status === LeadStatus.WON && !lead.isConverted) {
        await this.autoCreateClientFromWonLead(lead, user._id?.toString() || '');
        if (prevStatus !== LeadStatus.WON) {
          await this.recordLeadEvent('close_convert_lead', lead, 'crm_server', lead.estimatedValue || 0);
        }
      }
    }

    const updated = await lead.save();
    void this.leadSlaService?.markSlaMet(updated._id);
    this.enqueueSheetsSync(updated, 'update', { nextFollowup: updated.nextFollowup, status: updated.status, notes: body.note }, user);
    this.enqueueMarketingSync(updated);

    // 5. Send Real-Time Notifications to Super Admin & Admins
    try {
      const adminUsers = await this.userModel.find({
        role: { $in: ['admin', 'management', 'super_admin', 'superadmin'] },
        isActive: true,
      }).select('_id');

      for (const admin of adminUsers) {
        await this.notificationsService.create({
          userId: admin._id.toString(),
          title: `🔔 Reminder Note: ${updated.name}`,
          message: `${authorName} logged follow-up note for lead "${updated.name}": "${body.note.trim()}"`,
          type: 'lead',
          module: 'leads',
          referenceId: updated._id.toString(),
        });
      }
    } catch (notifErr) {
      console.error('Error sending reminder notifications to admins:', notifErr);
    }

    void this.crmActivity?.recordEvent({
      userId: user?._id || user?.id,
      userName: user?.name,
      role: user?.role,
      eventType: 'followup_completed',
      module: 'leads',
      entityType: 'lead',
      entityId: String(updated._id),
      leadId: updated.leadId,
      leadName: updated.name,
      leadSource: updated.source,
      newValue: { note: body.note?.trim()?.slice(0, 200), status: updated.status },
      actionLabel: 'Completed follow-up reminder',
    });

    return updated;
  }

  async bulkDelete(ids: string[]): Promise<{ count: number }> {
    if (!ids || !ids.length) return { count: 0 };
    const res = await this.leadModel.deleteMany({ _id: { $in: ids } });
    this.marketingSyncService?.enqueueDelete(ids);
    return { count: res.deletedCount || 0 };
  }

  async qualifyLead(id: string, dto: QualifyLeadDto, user: any): Promise<any> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    const role = String(user?.role || '').toLowerCase();
    const uId = String(user?._id || user?.id || '');
    if (
      role === 'sales' &&
      String(lead.assignedTo || '') !== uId &&
      String(lead.createdBy || '') !== uId
    ) {
      throw new ForbiddenException('You can only qualify leads assigned to or created by you');
    }

    const wasQualified = Boolean(lead.qualification?.isQualified);
    lead.qualification = {
      isQualified: Boolean(dto.isQualified),
      contactable: Boolean(dto.contactable),
      relevantServiceNeed: Boolean(dto.relevantServiceNeed),
      budgetFit: Boolean(dto.budgetFit),
      decisionAuthority: Boolean(dto.decisionAuthority),
      timeline: dto.timeline || '',
      qualifiedBy: uId && Types.ObjectId.isValid(uId) ? new Types.ObjectId(uId) : undefined,
      qualifiedAt: dto.isQualified ? new Date() : undefined,
      notes: dto.notes || '',
    };
    if (dto.serviceCategory) {
      lead.serviceCategory = dto.serviceCategory;
    }

    if (dto.isQualified && ['new', 'assigned', 'contacted', 'followup'].includes(lead.status)) {
      lead.status = LeadStatus.INTERESTED;
      lead.statusUpdatedAt = new Date();
    }

    lead.notes = lead.notes || [];
    lead.notes.push({
      _id: new Types.ObjectId(),
      text: `Sales Qualification marked ${dto.isQualified ? 'QUALIFIED' : 'NOT QUALIFIED'}${dto.notes ? ` — ${dto.notes}` : ''}`,
      createdBy: uId && Types.ObjectId.isValid(uId) ? new Types.ObjectId(uId) : (undefined as any),
      createdAt: new Date(),
    } as any);

    const saved = await lead.save();
    this.enqueueMarketingSync(saved);

    if (dto.isQualified && !wasQualified) {
      await this.recordLeadEvent('qualify_lead', saved, 'crm_server', saved.estimatedValue || 0);
    }
    return this.findOne(id);
  }

  async bookAppointment(id: string, dto: BookAppointmentDto, user: any): Promise<any> {
    const lead = await this.leadModel.findById(id);
    if (!lead) throw new NotFoundException('Lead not found');

    const role = String(user?.role || '').toLowerCase();
    const uId = String(user?._id || user?.id || '');
    if (
      role === 'sales' &&
      String(lead.assignedTo || '') !== uId &&
      String(lead.createdBy || '') !== uId
    ) {
      throw new ForbiddenException('You can only book appointments for your own leads');
    }

    const apptDate = new Date(dto.appointmentDate);
    lead.appointmentBookedAt = apptDate;
    lead.appointmentNotes = dto.notes || '';
    if (dto.meetingMode) {
      lead.meetingMode = dto.meetingMode;
    }
    if (!lead.nextFollowup) {
      lead.nextFollowup = apptDate;
    }

    lead.notes = lead.notes || [];
    lead.notes.push({
      _id: new Types.ObjectId(),
      text: `Appointment booked for ${apptDate.toLocaleString('en-IN')}${dto.notes ? ` — ${dto.notes}` : ''}`,
      createdBy: uId && Types.ObjectId.isValid(uId) ? new Types.ObjectId(uId) : (undefined as any),
      createdAt: new Date(),
    } as any);

    const saved = await lead.save();
    this.enqueueMarketingSync(saved);
    await this.recordLeadEvent('appointment_booked', saved, 'crm_server');
    return this.findOne(id);
  }
}
