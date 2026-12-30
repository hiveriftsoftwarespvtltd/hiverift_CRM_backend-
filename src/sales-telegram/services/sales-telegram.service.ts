import { Injectable, Logger, OnModuleInit, OnModuleDestroy, BadRequestException, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import {
  SalesTelegramDelivery,
  SalesTelegramDeliveryDocument,
  SalesDeliveryStatus,
} from '../schemas/sales-telegram-delivery.schema';
import {
  SalesEmployeeChat,
  SalesEmployeeChatDocument,
} from '../schemas/sales-employee-chat.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import { LeadsService } from '../../leads/leads.service';

export interface SalesAssignmentAlertInput {
  eventType: 'new_assignment' | 'reassignment';
  leadObjectId?: string;
  leadName: string;
  employeeId?: string | Types.ObjectId;
  employeeName: string;
  dedupeKey?: string;
}

export interface SalesStatusChangeAlertInput {
  leadObjectId?: string;
  leadName: string;
  oldStatus: string;
  newStatus: string;
  updatedByName?: string;
  updatedByUserId?: string;
  assignedEmployeeId?: string | Types.ObjectId;
  /** Chat ID that already had its message edited in-place via callback_query */
  excludeChatId?: string;
}

const STATUS_BUTTONS: Array<{ status: string; label: string }> = [
  { status: 'contacted', label: '📞 Contacted' },
  { status: 'interested', label: '🔥 Interested' },
  { status: 'not_connected', label: '🚫 Not Connected' },
  { status: 'quotation', label: '📄 Quotation' },
  { status: 'won', label: '🏆 Won' },
  { status: 'lost', label: '❌ Lost' },
];

const STATUS_DISPLAY: Record<string, string> = {
  new: '🆕 New',
  assigned: '🟢 Assigned',
  contacted: '📞 Contacted',
  interested: '🔥 Interested',
  not_connected: '🚫 Not Connected',
  not_picked: '📵 Not Picked',
  requirement: '📋 Requirement',
  quotation: '📄 Quotation',
  negotiation: '🤝 Negotiation',
  won: '🏆 Won',
  lost: '❌ Lost',
};

const ALLOWED_CALLBACK_STATUSES = new Set(STATUS_BUTTONS.map((b) => b.status));

function escapeHtml(value: any): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatStatusLabel(status?: string): string {
  const key = String(status || '').toLowerCase().trim();
  if (!key) return 'N/A';
  return STATUS_DISPLAY[key] || escapeHtml(key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()));
}

@Injectable()
export class SalesTelegramService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SalesTelegramService.name);
  private workerTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  // In-memory callback/update idempotency & in-place edit suppression (auto-pruned)
  private readonly processedCallbacks = new Map<string, number>();
  private readonly processedUpdateIds = new Map<number, number>();
  private readonly inflightUpdates = new Set<string>();
  private readonly suppressChatByLeadStatus = new Map<string, { chatId: string; expiresAt: number }>();

  constructor(
    @InjectModel(SalesTelegramDelivery.name)
    private readonly deliveryModel: Model<SalesTelegramDeliveryDocument>,
    @InjectModel(SalesEmployeeChat.name)
    private readonly employeeChatModel: Model<SalesEmployeeChatDocument>,
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    @InjectModel(Lead.name)
    private readonly leadModel: Model<LeadDocument>,
    private readonly configService: ConfigService,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit() {
    if (!this.isEnabled()) {
      this.logger.warn('SALES_TELEGRAM_ENABLED=false — Sales Alert Bot notifications disabled.');
    } else if (!this.botToken) {
      this.logger.warn('SALES_TELEGRAM_BOT_TOKEN is not set — Sales Bot delivery disabled.');
    }
    if (!this.configService.get<string>('SALES_TELEGRAM_WEBHOOK_SECRET')) {
      this.logger.warn('SALES_TELEGRAM_WEBHOOK_SECRET is not set — Sales webhook will reject requests.');
    }
    this.workerTimer = setInterval(() => {
      void this.processQueue();
    }, 5000);
    this.logger.log('HiveRift Sales Alert Bot Worker started (HTML templates + 2-col inline keyboard)');
  }

  onModuleDestroy() {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  private isEnabled(): boolean {
    return String(this.configService.get<string>('SALES_TELEGRAM_ENABLED') || 'true').toLowerCase() === 'true';
  }

  private isEventEnabled(eventType: 'new_assignment' | 'reassignment'): boolean {
    if (eventType === 'new_assignment') {
      return String(this.configService.get<string>('SALES_TELEGRAM_NOTIFY_NEW_ASSIGNMENT') || 'true').toLowerCase() === 'true';
    }
    return String(this.configService.get<string>('SALES_TELEGRAM_NOTIFY_REASSIGNMENT') || 'true').toLowerCase() === 'true';
  }

  private get botToken(): string {
    return (this.configService.get<string>('SALES_TELEGRAM_BOT_TOKEN') || '').trim();
  }

  private assertPrivateChatId(chatId: string): string {
    const clean = String(chatId || '').trim();
    if (!/^\d+$/.test(clean)) {
      throw new BadRequestException('Only positive private Telegram DM Chat IDs are allowed (group Chat IDs are prohibited).');
    }
    return clean;
  }

  private pruneMemoryMaps(): void {
    const now = Date.now();
    for (const [k, ts] of this.processedCallbacks.entries()) {
      if (now - ts > 5 * 60 * 1000) this.processedCallbacks.delete(k);
    }
    for (const [k, ts] of this.processedUpdateIds.entries()) {
      if (now - ts > 5 * 60 * 1000) this.processedUpdateIds.delete(k);
    }
    for (const [k, v] of this.suppressChatByLeadStatus.entries()) {
      if (now > v.expiresAt) this.suppressChatByLeadStatus.delete(k);
    }
  }

  /**
   * STRICT DATA RESTRICTION:
   * Only Lead Name and Assigned Employee Name are permitted on assignment alerts.
   * Dynamic values are HTML-escaped to prevent formatting errors.
   */
  formatAssignmentHtml(
    eventType: 'new_assignment' | 'reassignment',
    leadName: string,
    employeeName: string,
    extraLine?: string,
  ): string {
    const safeLead = escapeHtml(String(leadName || 'Unnamed Lead').trim());
    const safeEmployee = escapeHtml(String(employeeName || 'Sales Representative').trim());
    const heading = eventType === 'reassignment' ? '🔄 LEAD REASSIGNED' : '🆕 NEW LEAD ASSIGNED';

    const lines = [
      '🔔 <b>HIVERIFT SALES ALERT</b>',
      '',
      heading,
      '',
      `<b>Lead Name:</b> ${safeLead}`,
      `<b>Assigned To:</b> ${safeEmployee}`,
      '<b>Status:</b> 🟢 Assigned',
    ];
    if (extraLine) {
      lines.push(extraLine);
    }
    lines.push('', '<i>HiveRift CRM | Live Notification</i>');
    return lines.join('\n');
  }

  formatStatusUpdateHtml(leadName: string, oldStatus: string, newStatus: string, updatedBy: string): string {
    const safeLead = escapeHtml(String(leadName || 'Unnamed Lead').trim());
    const safeActor = escapeHtml(String(updatedBy || 'CRM User').trim());

    return [
      '📌 <b>LEAD STATUS UPDATED</b>',
      '',
      `<b>Lead Name:</b> ${safeLead}`,
      `<b>Previous Status:</b> ${formatStatusLabel(oldStatus)}`,
      `<b>Current Status:</b> ${formatStatusLabel(newStatus)}`,
      `<b>Updated By:</b> ${safeActor}`,
      '',
      '<i>HiveRift CRM | Live Notification</i>',
    ].join('\n');
  }

  buildStatusKeyboard(leadObjectId?: string, activeStatus?: string) {
    if (!leadObjectId || !Types.ObjectId.isValid(leadObjectId)) return undefined;
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let i = 0; i < STATUS_BUTTONS.length; i += 2) {
      const pair = STATUS_BUTTONS.slice(i, i + 2).map((b) => ({
        text: activeStatus === b.status ? `✅ ${b.label}` : b.label,
        callback_data: `st:${leadObjectId}:${b.status}`,
      }));
      rows.push(pair);
    }
    return { inline_keyboard: rows };
  }

  async registerEmployeeChat(userId: string, telegramChatId: string, telegramUsername?: string): Promise<SalesEmployeeChatDocument> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new BadRequestException('Invalid employee userId');
    }
    const cleanChatId = this.assertPrivateChatId(telegramChatId);
    const user = await this.userModel.findById(userId).select('name email role').lean();
    if (!user) throw new NotFoundException('Employee not found');

    const conflict = await this.employeeChatModel
      .findOne({
        telegramChatId: cleanChatId,
        userId: { $ne: new Types.ObjectId(userId) },
        isActive: true,
      })
      .select('employeeName employeeEmail')
      .lean();
    if (conflict) {
      throw new BadRequestException(
        `Telegram Chat ID ${cleanChatId} is already linked to ${conflict.employeeName} (${conflict.employeeEmail || 'another employee'}).`,
      );
    }

    return this.employeeChatModel.findOneAndUpdate(
      { userId: new Types.ObjectId(userId) },
      {
        $set: {
          employeeName: user.name,
          employeeEmail: (user.email || '').toLowerCase(),
          telegramChatId: cleanChatId,
          telegramUsername: telegramUsername || undefined,
          isActive: true,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
  }

  async listMappings() {
    const [users, mappings] = await Promise.all([
      this.userModel.find({ isActive: true }).select('name email role').sort({ role: 1, name: 1 }).lean(),
      this.employeeChatModel.find().lean(),
    ]);
    const mapByUid = new Map(mappings.map((m) => [String(m.userId), m]));
    return users.map((u: any) => {
      const m = mapByUid.get(String(u._id));
      return {
        userId: String(u._id),
        name: u.name,
        email: u.email,
        role: u.role,
        telegramChatId: m?.telegramChatId || null,
        telegramUsername: m?.telegramUsername || null,
        isActive: m ? m.isActive : false,
      };
    });
  }

  async enqueueAssignmentAlert(input: SalesAssignmentAlertInput): Promise<void> {
    try {
      if (!this.isEnabled()) return;
      if (!this.isEventEnabled(input.eventType)) return;
      if (!this.botToken) return;
      if (!input.employeeId || !Types.ObjectId.isValid(String(input.employeeId))) return;

      const employeeObjId = new Types.ObjectId(String(input.employeeId));
      const [assignedUser, allSalesUsers, allActiveMappings] = await Promise.all([
        this.userModel.findById(employeeObjId).select('name email role').lean(),
        this.userModel.find({ role: 'sales', isActive: { $ne: false } }).select('_id name email').lean(),
        this.employeeChatModel.find({ isActive: true }).lean(),
      ]);

      const mappingByUserId = new Map(allActiveMappings.map((m) => [String(m.userId), m]));
      const mapping = mappingByUserId.get(String(employeeObjId));
      const assignedEmpName = input.employeeName || mapping?.employeeName || assignedUser?.name || 'Sales Representative';
      const assignedChatId =
        mapping?.telegramChatId && /^\d+$/.test(String(mapping.telegramChatId).trim())
          ? String(mapping.telegramChatId).trim()
          : null;

      const adminCcChats = (this.configService.get<string>('SALES_TELEGRAM_ADMIN_CC_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));

      // Build ordered recipient list (no duplicates per chatId):
      // 1) Assigned sales rep (with 6 status buttons)
      // 2) Admin CC (with clear rep Telegram delivery status + 6 status buttons)
      // 3) All other linked active sales reps (read-only notice, no buttons)
      const recipients: Array<{ chatId: string; messageText: string; leadObjectId?: string }> = [];
      const seenChatIds = new Set<string>();

      if (assignedChatId) {
        seenChatIds.add(assignedChatId);
        recipients.push({
          chatId: assignedChatId,
          messageText: this.formatAssignmentHtml(input.eventType, input.leadName, assignedEmpName),
          leadObjectId: input.leadObjectId ? String(input.leadObjectId) : undefined,
        });
      }

      const repTgHandle = mapping?.telegramUsername ? `@${escapeHtml(mapping.telegramUsername)}` : '';
      const repDeliveryLine = assignedChatId
        ? `<b>Employee Telegram:</b> ✅ Sent to ${escapeHtml(assignedEmpName)}${repTgHandle ? ` (${repTgHandle})` : ''} [${escapeHtml(assignedChatId)}]`
        : `<b>Employee Telegram:</b> ⚠️ Not linked yet (${escapeHtml(assignedEmpName)} ko /link ${escapeHtml(assignedUser?.email || 'email')} bhejna hoga)`;

      for (const adminChatId of adminCcChats) {
        if (seenChatIds.has(adminChatId)) continue;
        seenChatIds.add(adminChatId);
        recipients.push({
          chatId: adminChatId,
          messageText: this.formatAssignmentHtml(input.eventType, input.leadName, assignedEmpName, repDeliveryLine),
          leadObjectId: input.leadObjectId ? String(input.leadObjectId) : undefined,
        });
      }

      for (const sUser of allSalesUsers) {
        const sMap = mappingByUserId.get(String(sUser._id));
        const sChatId =
          sMap?.telegramChatId && /^\d+$/.test(String(sMap.telegramChatId).trim())
            ? String(sMap.telegramChatId).trim()
            : null;
        if (!sChatId || seenChatIds.has(sChatId)) continue;
        seenChatIds.add(sChatId);
        recipients.push({
          chatId: sChatId,
          messageText: this.formatAssignmentHtml(
            input.eventType,
            input.leadName,
            assignedEmpName,
            '<i>(Team Update — Assigned to another rep)</i>',
          ),
          leadObjectId: undefined,
        });
      }

      if (recipients.length === 0) {
        this.logger.debug(`No registered Telegram DM Chat IDs for assignment alert (${assignedEmpName}); skipping.`);
        return;
      }

      const eventId = `sales_dm_${input.eventType}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      let queued = 0;
      for (const rec of recipients) {
        const dedupeKey = input.dedupeKey ? `${input.dedupeKey}:${rec.chatId}` : `${eventId}:${rec.chatId}`;
        try {
          await this.deliveryModel.create({
            dedupeKey,
            eventId,
            eventType: input.eventType,
            employeeId: employeeObjId,
            leadObjectId: rec.leadObjectId,
            recipientChatId: rec.chatId,
            messageText: rec.messageText,
            status: SalesDeliveryStatus.PENDING,
            attempts: 0,
            maxAttempts: 5,
            nextRetryAt: new Date(),
          });
          queued++;
        } catch (dupErr: any) {
          if (dupErr?.code !== 11000) throw dupErr;
        }
      }

      if (queued > 0) {
        setImmediate(() => {
          void this.processQueue();
        });
      }
    } catch (err: any) {
      if (err?.code === 11000) return;
      this.logger.warn(`Failed to enqueue sales DM alert: ${err?.message}`);
    }
  }

  async enqueueStatusChangeAlert(input: SalesStatusChangeAlertInput): Promise<void> {
    try {
      if (!this.isEnabled() || !this.botToken) return;
      this.pruneMemoryMaps();

      let actorName = input.updatedByName || '';
      if (!actorName && input.updatedByUserId && Types.ObjectId.isValid(String(input.updatedByUserId))) {
        const u = await this.userModel.findById(input.updatedByUserId).select('name').lean();
        actorName = u?.name || 'CRM User';
      }
      if (!actorName) actorName = 'CRM User';

      const adminCcChats = (this.configService.get<string>('SALES_TELEGRAM_ADMIN_CC_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));

      const recipientSet = new Set<string>(adminCcChats);
      let employeeObjId: Types.ObjectId | undefined;
      if (input.assignedEmployeeId && Types.ObjectId.isValid(String(input.assignedEmployeeId))) {
        employeeObjId = new Types.ObjectId(String(input.assignedEmployeeId));
        const mapping = await this.employeeChatModel.findOne({ userId: employeeObjId, isActive: true }).lean();
        if (mapping?.telegramChatId && /^\d+$/.test(String(mapping.telegramChatId).trim())) {
          recipientSet.add(String(mapping.telegramChatId).trim());
        }
      }

      // Suppress duplicate message to the chat that just edited its message in-place via callback_query
      const suppressKey = `${input.leadObjectId || ''}:${input.newStatus}`;
      const suppressed = this.suppressChatByLeadStatus.get(suppressKey);
      const excludeChat = input.excludeChatId || (suppressed && Date.now() <= suppressed.expiresAt ? suppressed.chatId : undefined);
      if (excludeChat) {
        recipientSet.delete(excludeChat);
      }

      if (recipientSet.size === 0) return;

      const messageText = this.formatStatusUpdateHtml(input.leadName, input.oldStatus, input.newStatus, actorName);
      const eventId = `sales_dm_status_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      let queued = 0;
      for (const recipientChatId of recipientSet) {
        const dedupeKey = `${eventId}:${recipientChatId}`;
        try {
          await this.deliveryModel.create({
            dedupeKey,
            eventId,
            eventType: 'status_changed',
            employeeId: employeeObjId,
            leadObjectId: input.leadObjectId ? String(input.leadObjectId) : undefined,
            recipientChatId,
            messageText,
            status: SalesDeliveryStatus.PENDING,
            attempts: 0,
            maxAttempts: 5,
            nextRetryAt: new Date(),
          });
          queued++;
        } catch (dupErr: any) {
          if (dupErr?.code !== 11000) throw dupErr;
        }
      }

      if (queued > 0) {
        setImmediate(() => {
          void this.processQueue();
        });
      }
    } catch (err: any) {
      this.logger.warn(`Failed to enqueue sales status-change DM: ${err?.message}`);
    }
  }

  /**
   * Sends a Follow-Up Added alert on @hiveriftsalesbot (HiveRift Sales Team):
   * - Assigned Sales Rep & Admin CC (with 6 one-tap CRM buttons)
   * - Other linked active Sales Reps (read-only team update)
   * - SALES_TELEGRAM_GROUP_CHAT_ID (if configured in .env, read-only group alert)
   */
  async enqueueFollowupCreatedAlert(input: {
    leadObjectId: string;
    leadId?: string;
    leadName: string;
    phone?: string;
    currentStatus?: string;
    followupType?: string;
    notes?: string;
    scheduledIst?: string;
    assignedEmployeeId?: string | Types.ObjectId;
    addedByUserId?: string | Types.ObjectId;
    dedupeKey?: string;
  }): Promise<void> {
    try {
      if (!this.isEnabled() || !this.botToken) return;

      const [addedByUser, allSalesUsers, allActiveMappings] = await Promise.all([
        input.addedByUserId && Types.ObjectId.isValid(String(input.addedByUserId))
          ? this.userModel.findById(input.addedByUserId).select('name').lean()
          : Promise.resolve(null),
        this.userModel.find({ role: 'sales', isActive: { $ne: false } }).select('_id name').lean(),
        this.employeeChatModel.find({ isActive: true }).lean(),
      ]);

      const addedByName = addedByUser?.name || 'CRM User';
      const mappingByUserId = new Map(allActiveMappings.map((m) => [String(m.userId), m]));
      const assignedIdStr = input.assignedEmployeeId ? String(input.assignedEmployeeId) : '';
      const assignedMapping = assignedIdStr ? mappingByUserId.get(assignedIdStr) : undefined;
      const assignedChatId =
        assignedMapping?.telegramChatId && /^\d+$/.test(String(assignedMapping.telegramChatId).trim())
          ? String(assignedMapping.telegramChatId).trim()
          : null;

      const adminCcChats = (this.configService.get<string>('SALES_TELEGRAM_ADMIN_CC_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));

      const groupChatIdRaw = (this.configService.get<string>('SALES_TELEGRAM_GROUP_CHAT_ID') || '').trim();
      const groupChatId = /^-?\d+$/.test(groupChatIdRaw) ? groupChatIdRaw : '';

      const lines = [
        '🗓️ <b>FOLLOW-UP ADDED</b>',
        '',
        `<b>Lead:</b> ${escapeHtml(input.leadName)} (${escapeHtml(input.leadId || '-')})`,
        `<b>Phone:</b> ${escapeHtml(input.phone || '-')}`,
        `<b>Added By:</b> ${escapeHtml(addedByName)}`,
        `<b>Type:</b> ${escapeHtml(String(input.followupType || 'call').toUpperCase())}`,
        `<b>Status:</b> ${formatStatusLabel(input.currentStatus)}`,
      ];
      if (input.scheduledIst) {
        lines.push(`<b>Next Follow-Up:</b> ${escapeHtml(input.scheduledIst)}`);
      }
      if (input.notes && String(input.notes).trim()) {
        lines.push(`<b>Notes:</b> ${escapeHtml(String(input.notes).trim().slice(0, 400))}`);
      }
      lines.push('', '<i>HiveRift Sales Team | Live Notification</i>');
      const messageText = lines.join('\n');

      const recipients: Array<{ chatId: string; leadObjectId?: string; employeeId?: Types.ObjectId }> = [];
      const seenChatIds = new Set<string>();
      const assignedObjId =
        assignedIdStr && Types.ObjectId.isValid(assignedIdStr) ? new Types.ObjectId(assignedIdStr) : undefined;

      if (assignedChatId) {
        seenChatIds.add(assignedChatId);
        recipients.push({ chatId: assignedChatId, leadObjectId: String(input.leadObjectId), employeeId: assignedObjId });
      }
      for (const adminChatId of adminCcChats) {
        if (seenChatIds.has(adminChatId)) continue;
        seenChatIds.add(adminChatId);
        recipients.push({ chatId: adminChatId, leadObjectId: String(input.leadObjectId), employeeId: assignedObjId });
      }
      for (const sUser of allSalesUsers) {
        const sMap = mappingByUserId.get(String(sUser._id));
        const sChatId =
          sMap?.telegramChatId && /^\d+$/.test(String(sMap.telegramChatId).trim())
            ? String(sMap.telegramChatId).trim()
            : null;
        if (!sChatId || seenChatIds.has(sChatId)) continue;
        seenChatIds.add(sChatId);
        recipients.push({ chatId: sChatId, leadObjectId: undefined, employeeId: sUser._id as Types.ObjectId });
      }
      if (groupChatId && !seenChatIds.has(groupChatId)) {
        seenChatIds.add(groupChatId);
        recipients.push({ chatId: groupChatId, leadObjectId: undefined, employeeId: assignedObjId });
      }

      if (recipients.length === 0) return;

      const eventId = input.dedupeKey || `followup_created_${input.leadObjectId}_${Date.now()}`;
      let queued = 0;
      for (const rec of recipients) {
        const dedupeKey = `${eventId}:${rec.chatId}`;
        try {
          await this.deliveryModel.create({
            dedupeKey,
            eventId,
            eventType: 'followup_created',
            employeeId: rec.employeeId,
            leadObjectId: rec.leadObjectId,
            recipientChatId: rec.chatId,
            messageText,
            status: SalesDeliveryStatus.PENDING,
            attempts: 0,
            maxAttempts: 5,
            nextRetryAt: new Date(),
          });
          queued++;
        } catch (dupErr: any) {
          if (dupErr?.code !== 11000) throw dupErr;
        }
      }

      if (queued > 0) {
        setImmediate(() => {
          void this.processQueue();
        });
      }
    } catch (err: any) {
      if (err?.code === 11000) return;
      this.logger.warn(`Failed to enqueue follow-up created alert: ${err?.message}`);
    }
  }

  /**
   * Sends a Follow-Up DUE alert at the exact scheduled date & time on @hiveriftsalesbot:
   * - Assigned Sales Rep & Admin CC (with 6 one-tap CRM buttons)
   * - Other linked active Sales Reps (read-only team update)
   * - SALES_TELEGRAM_GROUP_CHAT_ID (if configured in .env, read-only group alert)
   */
  async enqueueFollowupDueAlert(input: {
    leadObjectId: string;
    leadId?: string;
    leadName: string;
    phone?: string;
    currentStatus?: string;
    scheduledIst: string;
    employeeId?: string | Types.ObjectId;
    dedupeKey?: string;
  }): Promise<void> {
    try {
      if (!this.isEnabled() || !this.botToken) return;

      const employeeObjId =
        input.employeeId && Types.ObjectId.isValid(String(input.employeeId))
          ? new Types.ObjectId(String(input.employeeId))
          : undefined;

      const [assignedUser, allSalesUsers, allActiveMappings] = await Promise.all([
        employeeObjId ? this.userModel.findById(employeeObjId).select('name').lean() : Promise.resolve(null),
        this.userModel.find({ role: 'sales', isActive: { $ne: false } }).select('_id name').lean(),
        this.employeeChatModel.find({ isActive: true }).lean(),
      ]);

      const mappingByUserId = new Map(allActiveMappings.map((m) => [String(m.userId), m]));
      const assignedMapping = employeeObjId ? mappingByUserId.get(String(employeeObjId)) : undefined;
      const assignedName = assignedUser?.name || assignedMapping?.employeeName || 'Sales Representative';
      const assignedChatId =
        assignedMapping?.telegramChatId && /^\d+$/.test(String(assignedMapping.telegramChatId).trim())
          ? String(assignedMapping.telegramChatId).trim()
          : null;

      const adminCcChats = (this.configService.get<string>('SALES_TELEGRAM_ADMIN_CC_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));

      const groupChatIdRaw = (this.configService.get<string>('SALES_TELEGRAM_GROUP_CHAT_ID') || '').trim();
      const groupChatId = /^-?\d+$/.test(groupChatIdRaw) ? groupChatIdRaw : '';

      const messageText = [
        '⏰ <b>FOLLOW-UP DUE ALERT</b>',
        '',
        `<b>Lead:</b> ${escapeHtml(input.leadName)} (${escapeHtml(input.leadId || '-')})`,
        `<b>Phone:</b> ${escapeHtml(input.phone || '-')}`,
        `<b>Assigned To:</b> ${escapeHtml(assignedName)}`,
        `<b>Scheduled Time:</b> ${escapeHtml(input.scheduledIst)}`,
        `<b>Current Status:</b> ${formatStatusLabel(input.currentStatus)}`,
        '',
        '<i>HiveRift Sales Team | Please call/follow up now</i>',
      ].join('\n');

      const recipients: Array<{ chatId: string; leadObjectId?: string; employeeId?: Types.ObjectId }> = [];
      const seenChatIds = new Set<string>();

      if (assignedChatId) {
        seenChatIds.add(assignedChatId);
        recipients.push({ chatId: assignedChatId, leadObjectId: String(input.leadObjectId), employeeId: employeeObjId });
      }
      for (const adminChatId of adminCcChats) {
        if (seenChatIds.has(adminChatId)) continue;
        seenChatIds.add(adminChatId);
        recipients.push({ chatId: adminChatId, leadObjectId: String(input.leadObjectId), employeeId: employeeObjId });
      }
      for (const sUser of allSalesUsers) {
        const sMap = mappingByUserId.get(String(sUser._id));
        const sChatId =
          sMap?.telegramChatId && /^\d+$/.test(String(sMap.telegramChatId).trim())
            ? String(sMap.telegramChatId).trim()
            : null;
        if (!sChatId || seenChatIds.has(sChatId)) continue;
        seenChatIds.add(sChatId);
        recipients.push({ chatId: sChatId, leadObjectId: undefined, employeeId: sUser._id as Types.ObjectId });
      }
      if (groupChatId && !seenChatIds.has(groupChatId)) {
        seenChatIds.add(groupChatId);
        recipients.push({ chatId: groupChatId, leadObjectId: undefined, employeeId: employeeObjId });
      }

      if (recipients.length === 0) return;

      const eventId = input.dedupeKey || `followup_due_${input.leadObjectId}_${Date.now()}`;
      let queued = 0;
      for (const rec of recipients) {
        const dedupeKey = `${eventId}:${rec.chatId}`;
        try {
          await this.deliveryModel.create({
            dedupeKey,
            eventId,
            eventType: 'followup_due',
            employeeId: rec.employeeId,
            leadObjectId: rec.leadObjectId,
            recipientChatId: rec.chatId,
            messageText,
            status: SalesDeliveryStatus.PENDING,
            attempts: 0,
            maxAttempts: 5,
            nextRetryAt: new Date(),
          });
          queued++;
        } catch (dupErr: any) {
          if (dupErr?.code !== 11000) throw dupErr;
        }
      }

      if (queued > 0) {
        setImmediate(() => {
          void this.processQueue();
        });
      }
    } catch (err: any) {
      if (err?.code === 11000) return;
      this.logger.warn(`Failed to enqueue follow-up due alert: ${err?.message}`);
    }
  }

  /**
   * Sends a personal informational DM (e.g. quotation approval/rejection) to a mapped employee.
   */
  async enqueueEmployeeDirectNotice(input: {
    employeeId?: string | Types.ObjectId;
    messageHtml: string;
    eventType: string;
    dedupeKey?: string;
  }): Promise<void> {
    try {
      if (!this.isEnabled() || !this.botToken) return;
      if (!input.employeeId || !Types.ObjectId.isValid(String(input.employeeId))) return;

      const employeeObjId = new Types.ObjectId(String(input.employeeId));
      const mapping = await this.employeeChatModel.findOne({ userId: employeeObjId, isActive: true }).lean();
      if (!mapping?.telegramChatId || !/^\d+$/.test(String(mapping.telegramChatId).trim())) return;

      const recipientChatId = String(mapping.telegramChatId).trim();
      const eventId = input.dedupeKey || `notice_${input.eventType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const dedupeKey = `${eventId}:${recipientChatId}`;

      await this.deliveryModel.create({
        dedupeKey,
        eventId,
        eventType: input.eventType,
        employeeId: employeeObjId,
        recipientChatId,
        messageText: input.messageHtml,
        status: SalesDeliveryStatus.PENDING,
        attempts: 0,
        maxAttempts: 5,
        nextRetryAt: new Date(),
      });

      setImmediate(() => {
        void this.processQueue();
      });
    } catch (err: any) {
      if (err?.code === 11000) return;
      this.logger.warn(`Failed to enqueue employee notice DM: ${err?.message}`);
    }
  }

  async listDeliveries(limit = 50) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    return this.deliveryModel.find().sort({ createdAt: -1 }).limit(safeLimit).lean();
  }

  async handleWebhookUpdate(update: any): Promise<void> {
    this.pruneMemoryMaps();
    const updateId = typeof update?.update_id === 'number' ? update.update_id : null;
    if (updateId !== null) {
      if (this.processedUpdateIds.has(updateId)) return;
      this.processedUpdateIds.set(updateId, Date.now());
    }

    if (update?.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }

    const msg = update?.message;
    if (!msg || !msg.chat || !msg.text) return;

    if (msg.chat.type !== 'private') return;

    const chatId = String(msg.chat.id);
    const username = msg.from?.username || '';
    const text = String(msg.text).trim();

    if (text.startsWith('/start') || text.startsWith('/myid')) {
      await this.sendDirectMessage(
        chatId,
        [
          '🔔 <b>HiveRift Sales Alert Bot</b> (@hiveriftsalesbot)',
          '',
          `<b>Your Personal Telegram Chat ID:</b> <code>${escapeHtml(chatId)}</code>`,
          '',
          'To link your CRM account automatically, reply with:',
          '<code>/link your_crm_email@hiverift.com</code>',
          '',
          '<i>HiveRift CRM | Live Notification</i>',
        ].join('\n'),
      );
      return;
    }

    if (text.toLowerCase().startsWith('/link')) {
      const email = text.replace(/^\/link(@\S+)?\s*/i, '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        await this.sendDirectMessage(
          chatId,
          'Usage: <code>/link your_email@hiverift.com</code>\nPlease enter your registered CRM employee email.',
        );
        return;
      }

      const user = await this.userModel.findOne({ email, isActive: true }).select('name email role').lean();
      if (!user) {
        await this.sendDirectMessage(chatId, `❌ No active CRM employee found with email: <code>${escapeHtml(email)}</code>`);
        return;
      }

      // Guard 1: Prevent same Telegram chat from binding another employee account
      const chatOwner = await this.employeeChatModel
        .findOne({ telegramChatId: chatId, userId: { $ne: user._id }, isActive: true })
        .select('employeeName employeeEmail')
        .lean();
      if (chatOwner) {
        await this.sendDirectMessage(
          chatId,
          `⚠️ This Telegram account is already linked to <b>${escapeHtml(chatOwner.employeeName)}</b>. Contact Admin to unlink before switching accounts.`,
        );
        return;
      }

      // Guard 2: Prevent unauthorized Chat ID takeover of an already-linked employee
      const existingMapping = await this.employeeChatModel
        .findOne({ userId: user._id, isActive: true })
        .select('telegramChatId')
        .lean();
      if (existingMapping && String(existingMapping.telegramChatId) !== chatId) {
        await this.sendDirectMessage(
          chatId,
          `🔒 Account <code>${escapeHtml(email)}</code> is already linked to another Telegram account. Ask an Admin to update the mapping in CRM.`,
        );
        return;
      }

      await this.registerEmployeeChat(String(user._id), chatId, username);
      await this.sendDirectMessage(
        chatId,
        [
          '✅ <b>Account Linked Successfully</b>',
          '',
          `<b>Employee:</b> ${escapeHtml(user.name)}`,
          `<b>Chat ID:</b> <code>${escapeHtml(chatId)}</code>`,
          '',
          'You will now receive instant lead alerts with 1-tap CRM status buttons.',
          '',
          '<i>HiveRift CRM | Live Notification</i>',
        ].join('\n'),
      );
    }
  }

  private async handleCallbackQuery(cb: any): Promise<void> {
    this.pruneMemoryMaps();

    const callbackId = String(cb.id || '');
    const chat = cb.message?.chat;
    const messageId = cb.message?.message_id;
    const data = String(cb.data || '');

    // 1. Callback idempotency guard (prevent duplicate processing of the same callback ID)
    if (callbackId && this.processedCallbacks.has(callbackId)) {
      await this.answerCallbackQuery(callbackId, 'Already processed.', false);
      return;
    }
    if (callbackId) this.processedCallbacks.set(callbackId, Date.now());

    if (!chat || chat.type !== 'private') {
      await this.answerCallbackQuery(callbackId, 'Only private DM actions are allowed.', true);
      return;
    }

    const chatId = String(chat.id);
    const parts = data.split(':');
    if (parts.length !== 3 || parts[0] !== 'st') {
      await this.answerCallbackQuery(callbackId, 'Invalid action.', true);
      return;
    }

    const [, leadObjectId, newStatus] = parts;
    if (!Types.ObjectId.isValid(leadObjectId) || !ALLOWED_CALLBACK_STATUSES.has(newStatus)) {
      await this.answerCallbackQuery(callbackId, 'Invalid lead or status.', true);
      return;
    }

    // 2. Verify caller Telegram identity & CRM mapping
    const mapping = await this.employeeChatModel.findOne({ telegramChatId: chatId, isActive: true }).lean();
    if (!mapping) {
      await this.answerCallbackQuery(callbackId, 'Unauthorized: link your CRM account with /link first.', true);
      return;
    }

    const [employeeUser, lead] = await Promise.all([
      this.userModel.findById(mapping.userId).select('name role isActive').lean(),
      this.leadModel.findById(leadObjectId).select('name assignedTo status').lean(),
    ]);

    if (!employeeUser || !employeeUser.isActive) {
      await this.answerCallbackQuery(callbackId, 'Your CRM account is inactive.', true);
      return;
    }
    if (!lead) {
      await this.answerCallbackQuery(callbackId, 'Lead not found in CRM.', true);
      return;
    }

    const isPrivileged = ['admin', 'management', 'super_admin', 'superadmin'].includes(
      String(employeeUser.role || '').toLowerCase(),
    );
    const assignedToStr = lead.assignedTo ? String(lead.assignedTo) : '';
    if (!isPrivileged && assignedToStr !== String(mapping.userId)) {
      await this.answerCallbackQuery(callbackId, 'Unauthorized: this lead is not assigned to you.', true);
      return;
    }

    // 3. Guard duplicate button click / already in same status
    const currentStatus = String(lead.status || '').toLowerCase();
    if (currentStatus === newStatus) {
      await this.answerCallbackQuery(callbackId, `Already marked as ${formatStatusLabel(newStatus)}.`, false);
      return;
    }

    // 4. Guard closed deals (Won / Lost) for non-admin sales employees
    if (!isPrivileged && (currentStatus === 'won' || currentStatus === 'lost')) {
      await this.answerCallbackQuery(
        callbackId,
        `Lead is already closed (${formatStatusLabel(currentStatus)}). Contact Admin to reopen.`,
        true,
      );
      return;
    }

    // 5. In-flight lock to prevent rapid double-click race conditions
    const lockKey = `${leadObjectId}:${newStatus}`;
    if (this.inflightUpdates.has(lockKey)) {
      await this.answerCallbackQuery(callbackId, 'Update already in progress...', false);
      return;
    }
    this.inflightUpdates.add(lockKey);

    try {
      // Suppress redundant status-change DM to the chat that is getting edited in-place
      this.suppressChatByLeadStatus.set(lockKey, { chatId, expiresAt: Date.now() + 15000 });

      const leadsService = this.moduleRef.get(LeadsService, { strict: false });
      await leadsService.updateStatus(leadObjectId, newStatus, undefined, String(mapping.userId));

      await this.answerCallbackQuery(callbackId, `✅ Updated to ${formatStatusLabel(newStatus)}`, false);

      // Edit existing Telegram message in-place with clean 📌 LEAD STATUS UPDATED HTML format
      if (messageId) {
        const updatedHtml = this.formatStatusUpdateHtml(
          lead.name,
          currentStatus,
          newStatus,
          employeeUser.name || mapping.employeeName,
        );
        const replyMarkup = this.buildStatusKeyboard(leadObjectId, newStatus);
        await this.editMessageText(chatId, messageId, updatedHtml, replyMarkup);
      }
    } catch (err: any) {
      this.logger.warn(`Failed callback status update (${leadObjectId} -> ${newStatus}): ${err?.message}`);
      await this.answerCallbackQuery(callbackId, 'CRM update failed temporarily. Please try again.', true);
    } finally {
      this.inflightUpdates.delete(lockKey);
    }
  }

  async processQueue(): Promise<void> {
    if (this.isProcessing || !this.botToken) return;
    this.isProcessing = true;
    try {
      const now = new Date();
      const pending = await this.deliveryModel
        .find({
          status: SalesDeliveryStatus.PENDING,
          $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
        })
        .sort({ createdAt: 1 })
        .limit(15);

      for (const item of pending) {
        const replyMarkup = this.buildStatusKeyboard(item.leadObjectId);
        const res = await this.sendDirectMessage(item.recipientChatId, item.messageText, replyMarkup);
        if (res.ok) {
          item.status = SalesDeliveryStatus.SENT;
          item.attempts += 1;
          item.sentAt = new Date();
          item.telegramMessageId = res.messageId;
          item.lastError = undefined;
          await item.save();
        } else {
          item.attempts += 1;
          item.lastError = res.error;
          if (item.attempts >= item.maxAttempts) {
            item.status = SalesDeliveryStatus.FAILED;
          } else {
            const backoffSec = Math.min(300, Math.pow(2, item.attempts) * 10);
            item.nextRetryAt = new Date(Date.now() + backoffSec * 1000);
          }
          await item.save();
        }
      }
    } catch (err: any) {
      this.logger.warn(`Sales DM queue worker error: ${err?.message}`);
    } finally {
      this.isProcessing = false;
    }
  }

  private splitMessageChunks(text: string, maxLen = 3900): string[] {
    const raw = String(text ?? '');
    if (raw.length <= maxLen) return [raw];
    const chunks: string[] = [];
    let remaining = raw;
    while (remaining.length > maxLen) {
      let cut = remaining.lastIndexOf('\n', maxLen);
      if (cut < 500) cut = maxLen;
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining) chunks.push(remaining);
    return chunks;
  }

  private async sendDirectMessage(
    chatId: string,
    text: string,
    replyMarkup?: any,
  ): Promise<{ ok: boolean; messageId?: number; error?: string }> {
    if (!this.botToken) {
      return { ok: false, error: 'SALES_TELEGRAM_BOT_TOKEN not configured' };
    }
    const chunks = this.splitMessageChunks(text, 3900);
    let lastMsgId: number | undefined;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isLast = i === chunks.length - 1;
      try {
        // Avoid parse_mode HTML error if an HTML tag was split across chunks
        const hasUnbalancedHtml = /<\/?(b|i|code|pre|a)\b[^>]*$/i.test(chunk) || (chunks.length > 1 && /<(b|i|code|pre)\b/i.test(chunk) && !/<\/(b|i|code|pre)>/i.test(chunk));
        const payload: any = {
          chat_id: chatId,
          text: chunk,
          ...(hasUnbalancedHtml ? {} : { parse_mode: 'HTML' }),
          disable_web_page_preview: true,
        };
        if (isLast && replyMarkup) payload.reply_markup = replyMarkup;

        const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json: any = await res.json();
        if (!json?.ok) {
          return { ok: false, error: json?.description || `HTTP ${res.status}` };
        }
        lastMsgId = json?.result?.message_id;
      } catch (err: any) {
        return { ok: false, error: err?.message || 'Network error' };
      }
    }
    return { ok: true, messageId: lastMsgId };
  }

  private async answerCallbackQuery(callbackQueryId: string, text: string, showAlert = false): Promise<void> {
    if (!callbackQueryId || !this.botToken) return;
    try {
      await fetch(`https://api.telegram.org/bot${this.botToken}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
          text,
          show_alert: showAlert,
        }),
      });
    } catch {}
  }

  private async editMessageText(chatId: string, messageId: number, text: string, replyMarkup?: any): Promise<void> {
    if (!this.botToken) return;
    try {
      const payload: any = {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      };
      if (replyMarkup) payload.reply_markup = replyMarkup;

      await fetch(`https://api.telegram.org/bot${this.botToken}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {}
  }
}
