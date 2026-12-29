import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { Lead, LeadDocument, LeadStatus } from '../../leads/schemas/lead.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import { CrmActivityLog, CrmActivityLogDocument } from '../../telegram-intel/schemas/crm-activity-log.schema';
import { TelegramBotService } from '../../telegram-intel/services/telegram-bot.service';
import { CrmActivityService } from '../../telegram-intel/services/crm-activity.service';
import { SalesEmployeeChat, SalesEmployeeChatDocument } from '../schemas/sales-employee-chat.schema';
import { SalesTelegramDelivery, SalesTelegramDeliveryDocument, SalesDeliveryStatus } from '../schemas/sales-telegram-delivery.schema';
import { SalesTelegramService } from './sales-telegram.service';
import { formatMentionOrName, matchTelegramUsername } from '../utils/username-matcher.util';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function formatIstFull(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
      .format(date)
      .replace(' am', ' AM')
      .replace(' pm', ' PM');
  } catch {
    return date.toISOString();
  }
}

function formatIstTimeOnly(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
      .format(date)
      .toUpperCase();
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

function formatIstDateOnly(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function getIstDayBounds(offsetDays = 0, now: Date = new Date()): { start: Date; end: Date; dateKey: string } {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const d = ist.getUTCDate() + offsetDays;
  const start = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - IST_OFFSET_MS);
  const end = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - IST_OFFSET_MS);
  const dateKey = new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
  return { start, end, dateKey };
}

@Injectable()
export class SmartSalesAutomationService {
  private readonly logger = new Logger(SmartSalesAutomationService.name);

  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(CrmActivityLog.name) private readonly activityModel: Model<CrmActivityLogDocument>,
    @InjectModel(SalesEmployeeChat.name) private readonly employeeChatModel: Model<SalesEmployeeChatDocument>,
    @InjectModel(SalesTelegramDelivery.name) private readonly salesDeliveryModel: Model<SalesTelegramDeliveryDocument>,
    private readonly salesTelegramService: SalesTelegramService,
    private readonly mgmtBotService: TelegramBotService,
    private readonly mgmtActivityService: CrmActivityService,
    private readonly configService: ConfigService,
  ) {}

  private async getMappingIndex(): Promise<Map<string, SalesEmployeeChatDocument>> {
    const mappings = await this.employeeChatModel.find({ isActive: true }).lean();
    return new Map(mappings.map((m: any) => [String(m.userId), m]));
  }

  async resolveUserDisplay(userId?: string | Types.ObjectId | null): Promise<{
    userId: string | null;
    crmName: string;
    telegramChatId: string | null;
    telegramUsername: string | null;
    mention: string;
  }> {
    if (!userId || !Types.ObjectId.isValid(String(userId))) {
      return { userId: null, crmName: 'Unassigned', telegramChatId: null, telegramUsername: null, mention: 'Unassigned' };
    }
    const uid = String(userId);
    const [user, mapping] = await Promise.all([
      this.userModel.findById(uid).select('name email role').lean(),
      this.employeeChatModel.findOne({ userId: new Types.ObjectId(uid), isActive: true }).lean(),
    ]);
    const crmName = user?.name || mapping?.employeeName || 'Sales Representative';
    const username = mapping?.telegramUsername ? `@${mapping.telegramUsername.replace(/^@+/, '')}` : null;
    return {
      userId: uid,
      crmName,
      telegramChatId: mapping?.telegramChatId || null,
      telegramUsername: username,
      mention: formatMentionOrName(crmName, username),
    };
  }

  /**
   * Event-driven webhook trigger to n8n (WF-01 & WF-02).
   * Always non-blocking so n8n downtime never impacts CRM operations.
   */
  triggerN8nWebhook(webhookPath: string, payload: Record<string, any>): void {
    const baseUrl = (this.configService.get<string>('N8N_WEBHOOK_BASE_URL') || 'https://automation.hiverift.com/webhook').replace(/\/+$/, '');
    const secret = this.configService.get<string>('N8N_AUTOMATION_KEY') || '';
    if (!baseUrl) return;

    setImmediate(async () => {
      try {
        await fetch(`${baseUrl}/${webhookPath.replace(/^\/+/, '')}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(secret ? { 'x-n8n-automation-key': secret } : {}),
          },
          body: JSON.stringify(payload),
        });
      } catch (err: any) {
        this.logger.warn(`n8n webhook trigger (${webhookPath}) warning: ${err?.message}`);
      }
    });
  }

  async emitInterestedEventToN8n(lead: any, updatedByUserId?: string, previousStatus?: string): Promise<void> {
    try {
      const [salesperson, updater] = await Promise.all([
        this.resolveUserDisplay(lead.assignedTo),
        this.resolveUserDisplay(updatedByUserId),
      ]);
      const now = new Date();
      const eventId = `wf01_interested_${lead._id}_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
      this.triggerN8nWebhook('hr-crm-wf01-interested', {
        eventId,
        leadObjectId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        previousStatus: previousStatus || 'unknown',
        currentStatus: 'INTERESTED',
        salesperson,
        updatedBy: updater,
        updatedAtIst: formatIstFull(now),
        updatedAtUtc: now.toISOString(),
      });
    } catch (err: any) {
      this.logger.warn(`emitInterestedEventToN8n failed: ${err?.message}`);
    }
  }

  async emitAssignmentEventToN8n(
    lead: any,
    newAssigneeId: string,
    assignedByUserId?: string,
    isReassignment = false,
  ): Promise<void> {
    try {
      const [assignedTo, assignedBy] = await Promise.all([
        this.resolveUserDisplay(newAssigneeId),
        this.resolveUserDisplay(assignedByUserId),
      ]);
      const now = new Date();
      const eventId = `wf02_assign_${lead._id}_${newAssigneeId}_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
      this.triggerN8nWebhook('hr-crm-wf02-assignment', {
        eventId,
        isReassignment,
        leadObjectId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        assignedTo,
        assignedBy,
        assignmentTimeIst: formatIstFull(now),
        assignmentTimeUtc: now.toISOString(),
      });
    } catch (err: any) {
      this.logger.warn(`emitAssignmentEventToN8n failed: ${err?.message}`);
    }
  }

  // WF-03: Hourly Lead Status Report (previous 60 minutes, Asia/Kolkata)
  async getHourlyReportData() {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const mapIdx = await this.getMappingIndex();

    const [
      newLeadsCount,
      newLeadsStatusAgg,
      statusEvents,
      totalNotConnectedNow,
      users,
    ] = await Promise.all([
      this.leadModel.countDocuments({ createdAt: { $gte: hourAgo, $lte: now } }),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: hourAgo, $lte: now } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.activityModel
        .find({
          createdAt: { $gte: hourAgo, $lte: now },
          eventType: { $in: ['lead_status_changed', 'lead_assigned', 'lead_reassigned', 'followup_created', 'followup_completed', 'call_outcome_recorded'] },
        })
        .select('userId userName eventType leadId newValue')
        .lean(),
      this.leadModel.countDocuments({ status: LeadStatus.NOT_CONNECTED }),
      this.userModel.find({ isActive: true }).select('name role').lean(),
    ]);

    const statusCounts: Record<string, number> = {
      new: 0,
      not_connected: 0,
      contacted: 0,
      interested: 0,
      followup: 0,
      won: 0,
      lost: 0,
    };
    for (const s of newLeadsStatusAgg) {
      const k = String(s._id || '').toLowerCase();
      if (k in statusCounts) statusCounts[k] += s.count;
    }

    // Count status transitions in the last 60 min + unique leads handled per salesperson
    const repUniqueLeads = new Map<string, Set<string>>();
    const userNameById = new Map(users.map((u: any) => [String(u._id), u.name]));

    for (const ev of statusEvents) {
      const newSt = String(ev.newValue?.status || '').toLowerCase();
      if (ev.eventType === 'lead_status_changed' && newSt) {
        if (newSt === 'contacted') statusCounts.contacted += 1;
        else if (newSt === 'interested') statusCounts.interested += 1;
        else if (newSt === 'won') statusCounts.won += 1;
        else if (newSt === 'lost' || newSt === 'not_interested') statusCounts.lost += 1;
        else if (newSt === 'not_connected') statusCounts.not_connected += 1;
      }
      if (ev.eventType === 'followup_created' || ev.eventType === 'followup_completed') {
        statusCounts.followup += 1;
      }
      if (ev.userId) {
        const uid = String(ev.userId);
        if (!repUniqueLeads.has(uid)) repUniqueLeads.set(uid, new Set());
        repUniqueLeads.get(uid)!.add(ev.leadId || String(ev._id));
      }
    }

    const salesPerformance = Array.from(repUniqueLeads.entries())
      .map(([uid, leadSet]) => {
        const m = mapIdx.get(uid);
        const name = userNameById.get(uid) || m?.employeeName || 'Employee';
        return {
          userId: uid,
          mention: formatMentionOrName(name, m?.telegramUsername),
          leadsHandled: leadSet.size,
        };
      })
      .sort((a, b) => b.leadsHandled - a.leadsHandled);

    const periodLabel = `${formatIstTimeOnly(hourAgo)} – ${formatIstTimeOnly(now)}`;
    const generatedAt = formatIstTimeOnly(now);

    const lines = [
      '📊 HIVERIFT – HOURLY SALES REPORT',
      '',
      `Reporting Period: ${periodLabel}`,
      '',
      'NEW LEAD ACTIVITY',
      '',
      `Total New Leads: ${newLeadsCount}`,
      '',
      'LEAD STATUS BREAKDOWN',
      '',
      `- New: ${statusCounts.new}`,
      `- Not Connected: ${statusCounts.not_connected}`,
      `- Connected: ${statusCounts.contacted}`,
      `- Interested: ${statusCounts.interested}`,
      `- Follow-up: ${statusCounts.followup}`,
      `- Converted: ${statusCounts.won}`,
      `- Not Interested / Lost: ${statusCounts.lost}`,
      '',
      'SALES TEAM PERFORMANCE',
      '',
      ...(salesPerformance.length > 0
        ? salesPerformance.map((p) => `- ${p.mention} – ${p.leadsHandled} leads handled`)
        : ['- No sales activity in the last hour']),
      '',
      'PENDING FOLLOW-UPS',
      '',
      `Total Not Connected: ${totalNotConnectedNow}`,
      '',
      `Report Generated: ${generatedAt}`,
    ];

    return {
      periodLabel,
      generatedAt,
      newLeadsCount,
      statusCounts,
      salesPerformance,
      totalNotConnectedNow,
      formattedReport: lines.join('\n'),
    };
  }

  // WF-04: Same-Day Not Connected Reminders (current IST calendar date)
  async getSameDayPendingData() {
    const { start, end, dateKey } = getIstDayBounds(0);
    const mapIdx = await this.getMappingIndex();

    const leads = await this.leadModel
      .find({
        createdAt: { $gte: start, $lte: end },
        status: LeadStatus.NOT_CONNECTED,
      })
      .populate('assignedTo', 'name')
      .sort({ createdAt: 1 })
      .lean();

    const byRep = new Map<string, { userId: string | null; mention: string; chatId: string | null; leads: any[] }>();
    const flatList: any[] = [];

    for (const l of leads as any[]) {
      const uid = l.assignedTo?._id ? String(l.assignedTo._id) : null;
      const m = uid ? mapIdx.get(uid) : undefined;
      const mention = formatMentionOrName(l.assignedTo?.name, m?.telegramUsername);
      const item = {
        leadId: l.leadId,
        leadName: l.name,
        assignedToMention: mention,
        receivedAtIst: formatIstTimeOnly(new Date(l.createdAt)),
      };
      flatList.push(item);

      const key = uid || 'unassigned';
      if (!byRep.has(key)) {
        byRep.set(key, { userId: uid, mention, chatId: m?.telegramChatId || null, leads: [] });
      }
      byRep.get(key)!.leads.push(item);
    }

    const lines = [
      '⚠️ HIVERIFT – SAME-DAY PENDING LEADS',
      '',
      'These leads have not been connected yet.',
      '',
      'SALES TEAM – PENDING FOLLOW-UPS',
      '',
      ...flatList.map(
        (it, i) => `${i + 1}. ${it.leadName}\n   Assigned To: ${it.assignedToMention}\n   Lead Received: ${it.receivedAtIst}`,
      ),
      '',
      `TOTAL PENDING LEADS: ${flatList.length}`,
      '',
      'ACTION REQUIRED:',
      'Please connect with all pending leads and update their actual status in CRM.',
    ];

    return {
      dateKey,
      totalPending: flatList.length,
      leads: flatList,
      groupedBySalesperson: Array.from(byRep.values()),
      formattedReport: lines.join('\n'),
    };
  }

  // WF-05: 24-Hour Unconnected Lead Report (at least 24h old, within previous 2 calendar days IST)
  async get24HourPendingData() {
    const now = new Date();
    const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const { start: twoDaysAgoStart } = getIstDayBounds(-2, now);
    const mapIdx = await this.getMappingIndex();

    const leads = await this.leadModel
      .find({
        createdAt: { $gte: twoDaysAgoStart, $lte: cutoff24h },
        status: LeadStatus.NOT_CONNECTED,
      })
      .populate('assignedTo', 'name')
      .sort({ createdAt: 1 })
      .lean();

    const byRep = new Map<string, { userId: string | null; mention: string; chatId: string | null; leads: any[] }>();
    const items = (leads as any[]).map((l) => {
      const uid = l.assignedTo?._id ? String(l.assignedTo._id) : null;
      const m = uid ? mapIdx.get(uid) : undefined;
      const mention = formatMentionOrName(l.assignedTo?.name, m?.telegramUsername);
      const ageHours = Math.floor((now.getTime() - new Date(l.createdAt).getTime()) / (60 * 60 * 1000));
      const item = {
        leadId: l.leadId,
        leadName: l.name,
        salespersonMention: mention,
        createdIst: formatIstDateOnly(new Date(l.createdAt)),
        ageHours,
      };
      const key = uid || 'unassigned';
      if (!byRep.has(key)) {
        byRep.set(key, { userId: uid, mention, chatId: m?.telegramChatId || null, leads: [] });
      }
      byRep.get(key)!.leads.push(item);
      return item;
    });

    const lines = [
      '🚨 HIVERIFT – 24-HOUR PENDING LEAD REPORT',
      '',
      'The following leads have remained unconnected for more than 24 hours.',
      '',
      'PENDING LEADS:',
      '',
      ...items.map(
        (it, i) => `${i + 1}. ${it.leadName}\n   Sales Person: ${it.salespersonMention}\n   Created: ${it.createdIst}\n   Pending Since: ${it.ageHours}+ Hours`,
      ),
      '',
      `TOTAL UNCONNECTED LEADS: ${items.length}`,
      '',
      'ACTION REQUIRED:',
      'Salespeople must contact these leads immediately and update their status in CRM.',
    ];

    return {
      totalUnconnected: items.length,
      leads: items,
      groupedBySalesperson: Array.from(byRep.values()),
      formattedReport: lines.join('\n'),
    };
  }

  // WF-06: 5-Day Unconnected Lead Escalation (>= 5 days old, status still not_connected)
  async get5DayEscalationData() {
    const now = new Date();
    const cutoff5d = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
    const mapIdx = await this.getMappingIndex();

    const leads = await this.leadModel
      .find({
        createdAt: { $lte: cutoff5d },
        status: LeadStatus.NOT_CONNECTED,
      })
      .populate('assignedTo', 'name')
      .sort({ createdAt: 1 })
      .limit(50)
      .lean();

    const byRep = new Map<string, { userId: string | null; mention: string; chatId: string | null; leads: any[] }>();
    const items = (leads as any[]).map((l) => {
      const uid = l.assignedTo?._id ? String(l.assignedTo._id) : null;
      const m = uid ? mapIdx.get(uid) : undefined;
      const mention = formatMentionOrName(l.assignedTo?.name, m?.telegramUsername);
      const ageDays = Math.floor((now.getTime() - new Date(l.createdAt).getTime()) / (24 * 60 * 60 * 1000));
      const item = {
        leadId: l.leadId,
        leadName: l.name,
        assignedToMention: mention,
        createdIst: formatIstDateOnly(new Date(l.createdAt)),
        ageDays,
      };
      const key = uid || 'unassigned';
      if (!byRep.has(key)) {
        byRep.set(key, { userId: uid, mention, chatId: m?.telegramChatId || null, leads: [] });
      }
      byRep.get(key)!.leads.push(item);
      return item;
    });

    const lines = [
      '🔴 HIVERIFT – 5-DAY UNCONNECTED LEAD ESCALATION',
      '',
      'The following leads have not been connected for five days or more.',
      '',
      'PENDING LEAD LIST:',
      '',
      ...items.map(
        (it, i) => `${i + 1}. ${it.leadName}\n   Assigned To: ${it.assignedToMention}\n   Created: ${it.createdIst}\n   Pending Age: ${it.ageDays} Days`,
      ),
      '',
      `TOTAL ESCALATED LEADS: ${items.length}`,
      '',
      'ACTION REQUIRED:',
      '- Contact all pending leads.',
      '- Update the actual lead status in CRM.',
      '- Add follow-up notes.',
      '- Explain the reason for delayed contact where applicable.',
    ];

    return {
      totalEscalated: items.length,
      leads: items,
      groupedBySalesperson: Array.from(byRep.values()),
      formattedReport: lines.join('\n'),
    };
  }

  /**
   * Secure Telegram relay called by n8n workflows so bot tokens NEVER live inside n8n JSON.
   * Supports deduplication via dedupeKey and uses existing Management / Sales bot queues.
   */
  async relayTelegramFromN8n(body: {
    bot: 'management' | 'sales';
    chatId?: string;
    messageText: string;
    eventId?: string;
    eventType?: string;
  }) {
    if (!body?.messageText) return { ok: false, error: 'messageText required' };

    if (body.bot === 'management') {
      const cfg = await this.mgmtActivityService.getOrCreateConfig();
      const targets = body.chatId ? [String(body.chatId)] : cfg.allowedChatIds;
      const queued = await this.mgmtActivityService.enqueueBroadcast(
        body.eventId || `n8n_mgmt_${Date.now()}`,
        body.eventType || 'n8n_report',
        body.messageText,
        targets,
      );
      await this.mgmtBotService.processDeliveryQueue();
      return { ok: true, queued, bot: 'management' };
    }

    // Sales bot DM relay (strictly positive private DM Chat IDs)
    const chatId = String(body.chatId || '').trim();
    if (!/^\d+$/.test(chatId)) {
      return { ok: false, error: 'Valid private DM chatId required for sales bot' };
    }
    const dedupeKey = `${body.eventId || Date.now()}:${chatId}`;
    try {
      await this.salesDeliveryModel.create({
        dedupeKey,
        eventId: body.eventId || `n8n_sales_${Date.now()}`,
        eventType: body.eventType || 'n8n_report',
        recipientChatId: chatId,
        messageText: body.messageText,
        status: SalesDeliveryStatus.PENDING,
        attempts: 0,
        maxAttempts: 5,
        nextRetryAt: new Date(),
      });
      await this.salesTelegramService.processQueue();
      return { ok: true, queued: 1, bot: 'sales' };
    } catch (err: any) {
      if (err?.code === 11000) return { ok: true, duplicate: true, queued: 0 };
      return { ok: false, error: err?.message };
    }
  }

  testUsernameMatching(crmName: string, candidates: Array<{ telegramUserId: string; telegramUsername: string }>) {
    return matchTelegramUsername(crmName, candidates);
  }
}
