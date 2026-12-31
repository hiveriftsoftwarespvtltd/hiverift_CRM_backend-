import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { CrmActivityLog, CrmActivityLogDocument } from '../schemas/crm-activity-log.schema';
import { TelegramDelivery, TelegramDeliveryDocument, TelegramDeliveryStatus } from '../schemas/telegram-delivery.schema';
import { TelegramConfig, TelegramConfigDocument, DEFAULT_NOTIFY_EVENTS } from '../schemas/telegram-config.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import { Lead, LeadDocument } from '../../leads/schemas/lead.schema';
import { formatIst, getIstDayBounds } from '../utils/ist-time.util';

export interface RecordActivityInput {
  eventId?: string;
  userId?: string | Types.ObjectId;
  userName?: string;
  role?: string;
  eventType: string;
  module: string;
  tabName?: string;
  entityType?: string;
  entityId?: string;
  leadId?: string;
  leadName?: string;
  leadSource?: string;
  previousValue?: Record<string, any>;
  newValue?: Record<string, any>;
  metadata?: Record<string, any>;
  sessionId?: string;
  route?: string;
  ipAddress?: string;
  actionLabel?: string;
  skipTelegram?: boolean;
}

const EVENT_TITLES: Record<string, string> = {
  lead_created: 'LEAD CREATED',
  lead_viewed: 'LEAD VIEWED',
  lead_edited: 'LEAD DETAILS MODIFIED',
  lead_status_changed: 'LEAD STATUS UPDATED',
  lead_assigned: 'LEAD ASSIGNED',
  lead_reassigned: 'LEAD REASSIGNED',
  lead_sla_reassigned: '10-MIN SLA BREACH & REASSIGNED',
  lead_transferred: 'LEAD TRANSFERRED',
  lead_deleted: 'LEAD DELETED',
  lead_restored: 'LEAD RESTORED',
  lead_duplicated: 'LEAD DUPLICATED',
  lead_imported: 'LEADS IMPORTED',
  lead_exported: 'LEADS EXPORTED',
  call_initiated: 'CALL INITIATED',
  call_completed: 'CALL COMPLETED',
  call_outcome_recorded: 'CALL OUTCOME RECORDED',
  whatsapp_sent: 'WHATSAPP MESSAGE SENT',
  email_sent: 'EMAIL SENT',
  followup_created: 'FOLLOW-UP CREATED',
  followup_rescheduled: 'FOLLOW-UP RESCHEDULED',
  followup_completed: 'FOLLOW-UP COMPLETED',
  followup_due: 'FOLLOW-UP DUE ALERT',
  followup_missed: 'FOLLOW-UP MISSED',
  meeting_scheduled: 'MEETING SCHEDULED',
  quotation_created: 'QUOTATION GENERATED',
  quotation_updated: 'QUOTATION UPDATED',
  quotation_approval_pending: 'QUOTATION APPROVAL PENDING',
  quotation_approved: 'QUOTATION APPROVED',
  quotation_rejected: 'QUOTATION REJECTED',
  quotation_accepted: 'QUOTATION ACCEPTED BY CLIENT',
  invoice_created: 'INVOICE CREATED',
  invoice_updated: 'INVOICE UPDATED',
  invoice_payment_received: 'INVOICE PAYMENT RECEIVED',
  payment_recorded: 'PAYMENT RECORDED',
  deal_won: 'DEAL WON',
  deal_lost: 'DEAL LOST',
  remark_added: 'REMARK ADDED',
  nav_tab_opened: 'CRM TAB OPENED',
  nav_lead_opened: 'LEAD DETAILS OPENED',
  employee_action: 'CRM EMPLOYEE ACTIVITY',
};

@Injectable()
export class CrmActivityService {
  private readonly logger = new Logger(CrmActivityService.name);
  private flushHandler: (() => void) | null = null;

  constructor(
    @InjectModel(CrmActivityLog.name) private readonly activityModel: Model<CrmActivityLogDocument>,
    @InjectModel(TelegramDelivery.name) private readonly deliveryModel: Model<TelegramDeliveryDocument>,
    @InjectModel(TelegramConfig.name) private readonly configModel: Model<TelegramConfigDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    private readonly configService: ConfigService,
  ) {}

  registerFlushHandler(fn: () => void): void {
    this.flushHandler = fn;
  }

  async getOrCreateConfig(): Promise<TelegramConfigDocument> {
    let cfg = await this.configModel.findOne({ key: 'singleton' });
    if (!cfg) {
      const envChats = (this.configService.get<string>('TELEGRAM_ALLOWED_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      cfg = await this.configModel.create({
        key: 'singleton',
        enabled: true,
        allowedChatIds: envChats,
        enabledEventTypes: DEFAULT_NOTIFY_EVENTS,
        mutedEmployeeIds: [],
        hourlyReportEnabled: true,
        dailyReportEnabled: true,
        dailyReportHourIst: 20,
      });
    } else if (cfg.allowedChatIds.length === 0) {
      const envChats = (this.configService.get<string>('TELEGRAM_ALLOWED_CHAT_IDS') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (envChats.length > 0) {
        cfg.allowedChatIds = envChats;
        await cfg.save();
      }
    }
    return cfg;
  }

  async updateConfig(patch: Partial<TelegramConfig>): Promise<TelegramConfigDocument> {
    const cfg = await this.getOrCreateConfig();
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
    if (Array.isArray(patch.allowedChatIds)) {
      cfg.allowedChatIds = Array.from(
        new Set(patch.allowedChatIds.map((c) => String(c).trim()).filter(Boolean)),
      );
    }
    if (Array.isArray(patch.enabledEventTypes)) {
      cfg.enabledEventTypes = Array.from(
        new Set(patch.enabledEventTypes.map((e) => String(e).trim()).filter(Boolean)),
      );
    }
    if (Array.isArray(patch.mutedEmployeeIds)) {
      cfg.mutedEmployeeIds = Array.from(
        new Set(patch.mutedEmployeeIds.map((e) => String(e).trim()).filter(Boolean)),
      );
    }
    if (typeof patch.hourlyReportEnabled === 'boolean') cfg.hourlyReportEnabled = patch.hourlyReportEnabled;
    if (typeof patch.dailyReportEnabled === 'boolean') cfg.dailyReportEnabled = patch.dailyReportEnabled;
    if (typeof patch.dailyReportHourIst === 'number' && patch.dailyReportHourIst >= 0 && patch.dailyReportHourIst <= 23) {
      cfg.dailyReportHourIst = patch.dailyReportHourIst;
    }
    await cfg.save();
    return cfg;
  }

  async recordEvent(input: RecordActivityInput): Promise<CrmActivityLogDocument | null> {
    try {
      const eventId =
        input.eventId ||
        `evt_${input.eventType}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      let userName = input.userName || 'System';
      let role = input.role || 'system';
      let userObjectId: Types.ObjectId | undefined;

      if (input.userId && Types.ObjectId.isValid(String(input.userId))) {
        userObjectId = new Types.ObjectId(String(input.userId));
        if (!input.userName || !input.role) {
          const u = await this.userModel.findById(userObjectId).select('name role').lean();
          if (u) {
            userName = u.name || userName;
            role = u.role || role;
          }
        }
      }

      const doc = await this.activityModel.create({
        eventId,
        userId: userObjectId,
        userName,
        role,
        eventType: input.eventType,
        module: input.module,
        tabName: input.tabName,
        entityType: input.entityType,
        entityId: input.entityId ? String(input.entityId) : undefined,
        leadId: input.leadId,
        leadName: input.leadName,
        leadSource: input.leadSource,
        previousValue: input.previousValue,
        newValue: input.newValue,
        metadata: input.metadata || {},
        sessionId: input.sessionId,
        route: input.route,
        ipAddress: input.ipAddress,
      });

      if (!input.skipTelegram) {
        await this.enqueueTelegramIfEligible(doc, input.actionLabel);
      }

      return doc;
    } catch (err: any) {
      if (err?.code === 11000) {
        return null;
      }
      this.logger.warn(`Failed to record CRM activity (${input.eventType}): ${err?.message}`);
      return null;
    }
  }

  private async enqueueTelegramIfEligible(doc: CrmActivityLogDocument, actionLabel?: string): Promise<void> {
    try {
      const cfg = await this.getOrCreateConfig();
      if (!cfg.enabled || !cfg.allowedChatIds || cfg.allowedChatIds.length === 0) return;
      if (!cfg.enabledEventTypes.includes(doc.eventType)) return;
      if (doc.userId && cfg.mutedEmployeeIds.includes(doc.userId.toString())) return;

      const text = this.formatEventNotification(doc, actionLabel);
      await this.enqueueBroadcast(doc.eventId, doc.eventType, text, cfg.allowedChatIds);
    } catch (err: any) {
      this.logger.warn(`Failed to enqueue Telegram notification: ${err?.message}`);
    }
  }

  async enqueueBroadcast(eventId: string, eventType: string, messageText: string, chatIds?: string[]): Promise<number> {
    const cfg = await this.getOrCreateConfig();
    const targets = chatIds && chatIds.length > 0 ? chatIds : cfg.allowedChatIds;
    if (!targets || targets.length === 0) return 0;

    let count = 0;
    for (const chatId of targets) {
      const dedupeKey = `${eventId}:${chatId}`;
      try {
        await this.deliveryModel.create({
          dedupeKey,
          eventId,
          chatId: String(chatId),
          eventType,
          messageText,
          status: TelegramDeliveryStatus.PENDING,
          attempts: 0,
          maxAttempts: 5,
          nextRetryAt: new Date(),
        });
        count++;
      } catch (err: any) {
        if (err?.code !== 11000) {
          this.logger.warn(`Enqueue failed for chat ${chatId}: ${err?.message}`);
        }
      }
    }

    // Trigger immediate real-time async flush (never blocks caller)
    if (count > 0 && this.flushHandler) {
      setImmediate(() => {
        try {
          this.flushHandler?.();
        } catch {}
      });
    }

    return count;
  }

  formatEventNotification(doc: CrmActivityLogDocument, actionLabel?: string): string {
    const title = EVENT_TITLES[doc.eventType] || doc.eventType.toUpperCase().replace(/_/g, ' ');
    const lines: string[] = [`EVENT: ${title}`, ''];

    if (doc.leadName) lines.push(`Lead Name: ${doc.leadName}`);
    if (doc.leadId) lines.push(`Lead ID: ${doc.leadId}`);
    if (doc.metadata?.phone) lines.push(`Phone: ${doc.metadata.phone}`);
    if (doc.metadata?.company) lines.push(`Company: ${doc.metadata.company}`);
    if (doc.metadata?.city) lines.push(`City: ${doc.metadata.city}`);
    lines.push(`Employee: ${doc.userName || 'System'}${doc.role && doc.role !== 'system' ? ` (${doc.role})` : ''}`);

    if (doc.previousValue?.status !== undefined || doc.newValue?.status !== undefined) {
      lines.push(`Previous Status: ${doc.previousValue?.status ?? 'N/A'}`);
      lines.push(`New Status: ${doc.newValue?.status ?? 'N/A'}`);
    } else if (doc.previousValue?.assignedToName !== undefined || doc.newValue?.assignedToName !== undefined) {
      lines.push(`Previous Employee: ${doc.previousValue?.assignedToName ?? 'Unassigned'}`);
      lines.push(`New Employee: ${doc.newValue?.assignedToName ?? 'Unassigned'}`);
    } else if (doc.previousValue && doc.newValue && Object.keys(doc.newValue).length > 0) {
      const diffs: string[] = [];
      for (const k of Object.keys(doc.newValue).slice(0, 6)) {
        const oldV = doc.previousValue[k];
        const newV = doc.newValue[k];
        if (oldV !== undefined) {
          diffs.push(`${k}: ${String(oldV)} -> ${String(newV)}`);
        } else {
          diffs.push(`${k}: ${typeof newV === 'object' ? JSON.stringify(newV) : String(newV)}`);
        }
      }
      if (diffs.length > 0) {
        lines.push('Changes:');
        diffs.forEach((d) => lines.push(`- ${d}`));
      }
    } else if (doc.newValue && Object.keys(doc.newValue).length > 0) {
      const summary = Object.entries(doc.newValue)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .slice(0, 5)
        .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' | ');
      if (summary) lines.push(`Details: ${summary}`);
    }

    if (doc.metadata?.lostReason) lines.push(`Lost Reason: ${doc.metadata.lostReason}`);
    if (doc.metadata?.remark) lines.push(`Remark: ${doc.metadata.remark}`);
    if (doc.metadata?.nextFollowup) lines.push(`Next Follow-up: ${formatIst(doc.metadata.nextFollowup)}`);
    if (doc.leadSource) lines.push(`Source: ${doc.leadSource}`);

    lines.push(`Timestamp: ${formatIst(doc.createdAt || new Date())}`);
    lines.push('');
    lines.push(`CRM Module: ${doc.module}`);
    if (doc.tabName) lines.push(`Tab: ${doc.tabName}`);
    if (doc.route) lines.push(`Route: ${doc.route}`);
    lines.push(`Action: ${actionLabel || doc.eventType.replace(/_/g, ' ')}`);

    return lines.join('\n');
  }

  async queryActivity(query: {
    from?: string;
    to?: string;
    userId?: string;
    eventType?: string;
    module?: string;
    leadStatus?: string;
    leadId?: string;
    page?: number;
    limit?: number;
  }) {
    const filter: any = {};
    const parseIstStart = (val: string) => {
      const trimmed = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return new Date(`${trimmed}T00:00:00.000+05:30`);
      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const parseIstEnd = (val: string) => {
      const trimmed = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return new Date(`${trimmed}T23:59:59.999+05:30`);
      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    if (query.from || query.to) {
      filter.createdAt = {};
      if (query.from) {
        const s = parseIstStart(query.from);
        if (s) filter.createdAt.$gte = s;
        // If only a single YYYY-MM-DD date is provided, bound it to that exact IST day
        if (!query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(query.from).trim())) {
          const e = parseIstEnd(query.from);
          if (e) filter.createdAt.$lte = e;
        }
      }
      if (query.to) {
        const e = parseIstEnd(query.to);
        if (e) filter.createdAt.$lte = e;
      }
      if (Object.keys(filter.createdAt).length === 0) delete filter.createdAt;
    }
    if (query.userId && Types.ObjectId.isValid(query.userId)) {
      filter.userId = new Types.ObjectId(query.userId);
    }
    if (query.eventType && query.eventType !== 'all') filter.eventType = query.eventType;
    if (query.module && query.module !== 'all') filter.module = query.module;
    if (query.leadId && query.leadId.trim()) {
      const escaped = query.leadId.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      filter.$or = [{ leadId: rx }, { leadName: rx }, { entityId: rx }, { tabName: rx }];
    }
    if (query.leadStatus && query.leadStatus !== 'all') {
      filter['newValue.status'] = query.leadStatus;
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.activityModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.activityModel.countDocuments(filter),
    ]);

    return {
      items: items.map((i) => ({ ...i, istTimestamp: formatIst(i.createdAt) })),
      total,
      page,
      limit,
    };
  }

  async deleteActivityLogs(ids: string[]): Promise<{ deletedCount: number }> {
    const validIds = (Array.isArray(ids) ? ids : [])
      .map((id) => String(id || '').trim())
      .filter((id) => Types.ObjectId.isValid(id))
      .map((id) => new Types.ObjectId(id));
    if (validIds.length === 0) return { deletedCount: 0 };

    const res = await this.activityModel.deleteMany({ _id: { $in: validIds } });
    return { deletedCount: res?.deletedCount || 0 };
  }

  async getDashboardSummary() {
    const { start, end, label } = getIstDayBounds(0);
    const [
      totalEventsToday,
      leadsCreatedToday,
      statusChangesToday,
      interestedToday,
      employeeActivity,
      moduleActivity,
      sourceAnalytics,
      deliveryStats,
      config,
    ] = await Promise.all([
      this.activityModel.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      this.leadModel.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      this.activityModel.countDocuments({
        eventType: 'lead_status_changed',
        createdAt: { $gte: start, $lte: end },
      }),
      this.leadModel.countDocuments({
        status: 'interested',
        updatedAt: { $gte: start, $lte: end },
      }),
      this.activityModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        {
          $group: {
            _id: '$userName',
            userId: { $first: '$userId' },
            role: { $first: '$role' },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 15 },
      ]),
      this.activityModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: '$module', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.aggregate([
        { $group: { _id: { $ifNull: ['$source', 'other'] }, total: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]),
      this.deliveryModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.getOrCreateConfig(),
    ]);

    const deliverySummary: Record<string, number> = { sent: 0, pending: 0, failed: 0 };
    for (const d of deliveryStats) deliverySummary[d._id] = d.count;

    return {
      dateIst: label,
      totalEventsToday,
      leadsCreatedToday,
      statusChangesToday,
      interestedToday,
      employeeActivity,
      moduleActivity,
      sourceAnalytics,
      deliverySummary,
      telegramEnabled: config.enabled,
      allowedChatIdsCount: config.allowedChatIds.length,
    };
  }

  async getDeliveries(limit = 50) {
    const items = await this.deliveryModel
      .find()
      .sort({ createdAt: -1 })
      .limit(Math.min(100, Math.max(1, limit)))
      .lean();
    return items.map((d) => ({ ...d, istTimestamp: formatIst(d.createdAt) }));
  }
}
