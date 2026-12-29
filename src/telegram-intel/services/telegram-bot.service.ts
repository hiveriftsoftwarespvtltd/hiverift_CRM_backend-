import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import { Lead, LeadDocument, LeadStatus } from '../../leads/schemas/lead.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import { Quotation, QuotationDocument } from '../../quotations/schemas/quotation.schema';
import { Deal, DealDocument } from '../../deals/schemas/deal.schema';
import { CrmActivityLog, CrmActivityLogDocument } from '../schemas/crm-activity-log.schema';
import { TelegramDelivery, TelegramDeliveryDocument, TelegramDeliveryStatus } from '../schemas/telegram-delivery.schema';
import { CrmActivityService } from './crm-activity.service';
import { formatIst, getIstDayBounds, getIstLastHourBounds } from '../utils/ist-time.util';

const ALL_STATUSES: string[] = Object.values(LeadStatus);

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

@Injectable()
export class TelegramBotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramBotService.name);
  private workerTimer: NodeJS.Timeout | null = null;
  private isProcessingQueue = false;
  private readonly rateMap = new Map<string, number[]>();
  private readonly processedUpdateIds = new Map<number, number>();

  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Quotation.name) private readonly quotationModel: Model<QuotationDocument>,
    @InjectModel(Deal.name) private readonly dealModel: Model<DealDocument>,
    @InjectModel(CrmActivityLog.name) private readonly activityModel: Model<CrmActivityLogDocument>,
    @InjectModel(TelegramDelivery.name) private readonly deliveryModel: Model<TelegramDeliveryDocument>,
    private readonly activityService: CrmActivityService,
    private readonly configService: ConfigService,
  ) {}

  onModuleInit() {
    if (!this.botToken) {
      this.logger.warn('TELEGRAM_BOT_TOKEN is not set — Management Bot delivery disabled.');
    }
    if (!this.configService.get<string>('TELEGRAM_WEBHOOK_SECRET')) {
      this.logger.warn('TELEGRAM_WEBHOOK_SECRET is not set — webhook requests will be rejected.');
    }
    this.activityService.registerFlushHandler(() => {
      void this.processDeliveryQueue();
    });
    this.workerTimer = setInterval(() => this.processDeliveryQueue(), 5000);
    this.logger.log('Telegram Real-Time + Async Retry Delivery Worker started');
  }

  onModuleDestroy() {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  private get botToken(): string {
    return this.configService.get<string>('TELEGRAM_BOT_TOKEN') || '';
  }

  async sendTelegramMessage(chatId: string, text: string): Promise<{ ok: boolean; messageId?: number; error?: string }> {
    const token = this.botToken;
    if (!token) return { ok: false, error: 'TELEGRAM_BOT_TOKEN not configured' };

    // Split messages > 3900 chars cleanly for Telegram's 4096-char limit
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > 3900) {
      let cut = remaining.lastIndexOf('\n', 3900);
      if (cut < 500) cut = 3900;
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).trimStart();
    }
    chunks.push(remaining);

    let lastMsgId: number | undefined;
    for (const chunk of chunks) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: chunk,
            disable_web_page_preview: true,
          }),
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

  async processDeliveryQueue(): Promise<void> {
    if (this.isProcessingQueue || !this.botToken) return;
    this.isProcessingQueue = true;
    try {
      const now = new Date();
      const batch = await this.deliveryModel
        .find({
          status: TelegramDeliveryStatus.PENDING,
          $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }],
        })
        .sort({ createdAt: 1 })
        .limit(15);

      for (const item of batch) {
        const res = await this.sendTelegramMessage(item.chatId, item.messageText);
        if (res.ok) {
          item.status = TelegramDeliveryStatus.SENT;
          item.attempts += 1;
          item.sentAt = new Date();
          item.telegramMessageId = res.messageId;
          item.lastError = undefined;
          await item.save();
        } else {
          item.attempts += 1;
          item.lastError = res.error;
          if (item.attempts >= item.maxAttempts) {
            item.status = TelegramDeliveryStatus.FAILED;
          } else {
            const backoffSec = Math.min(300, Math.pow(2, item.attempts) * 10);
            item.nextRetryAt = new Date(Date.now() + backoffSec * 1000);
          }
          await item.save();
        }
      }
    } catch (err: any) {
      this.logger.warn(`Delivery queue error: ${err?.message}`);
    } finally {
      this.isProcessingQueue = false;
    }
  }

  private checkRateLimit(chatId: string): boolean {
    const now = Date.now();
    const windowMs = 60 * 1000;
    const maxPerMin = 20;
    const arr = (this.rateMap.get(chatId) || []).filter((t) => now - t < windowMs);
    if (arr.length >= maxPerMin) {
      this.rateMap.set(chatId, arr);
      return false;
    }
    arr.push(now);
    this.rateMap.set(chatId, arr);
    return true;
  }

  async handleWebhookUpdate(update: any): Promise<void> {
    const now = Date.now();
    for (const [uid, ts] of this.processedUpdateIds.entries()) {
      if (now - ts > 5 * 60 * 1000) this.processedUpdateIds.delete(uid);
    }
    const updateId = typeof update?.update_id === 'number' ? update.update_id : null;
    if (updateId !== null) {
      if (this.processedUpdateIds.has(updateId)) return;
      this.processedUpdateIds.set(updateId, now);
    }

    const msg = update?.message || update?.edited_message;
    if (!msg || !msg.chat || !msg.text) return;

    const chatId = String(msg.chat.id);
    const text = String(msg.text).trim();
    if (!text.startsWith('/')) return;

    const [rawCmd, ...argParts] = text.split(/\s+/);
    const cmd = rawCmd.split('@')[0].toLowerCase();
    const arg = argParts.join(' ').trim();

    if (!this.checkRateLimit(chatId)) {
      await this.sendTelegramMessage(chatId, 'Rate limit exceeded. Please wait a minute before sending more commands.');
      return;
    }

    // /myid is always allowed so the owner can obtain their Chat ID safely
    if (cmd === '/myid') {
      await this.sendTelegramMessage(
        chatId,
        `Your Telegram Chat ID: ${chatId}\nChat Type: ${msg.chat.type}\n\nAdd this ID in HiveRift CRM -> Telegram & Live Intel -> Allowed Chat IDs (or TELEGRAM_ALLOWED_CHAT_IDS) to authorize CRM access.`,
      );
      return;
    }

    // Enforce strict Chat ID whitelist for all CRM data commands
    const cfg = await this.activityService.getOrCreateConfig();
    if (!cfg.allowedChatIds.includes(chatId)) {
      await this.sendTelegramMessage(
        chatId,
        `Unauthorized chat (${chatId}). Send /myid to get your Chat ID and ask an Admin to authorize it in HiveRift CRM.`,
      );
      return;
    }

    const reply = await this.executeCommand(cmd, arg);
    await this.sendTelegramMessage(chatId, reply);
  }

  async executeCommand(cmd: string, arg = ''): Promise<string> {
    try {
      switch (cmd) {
        case '/start':
        case '/help':
          return this.cmdHelp();
        case '/today':
          return this.buildDayReport(0);
        case '/yesterday':
          return this.buildDayReport(-1);
        case '/status':
        case '/pipeline':
          return this.cmdStatusPipeline();
        case '/activity':
          return this.cmdActivity();
        case '/newleads':
          return this.cmdLeadsByStatus(LeadStatus.NEW, 'NEW LEADS');
        case '/interested':
          return this.cmdLeadsByStatus(LeadStatus.INTERESTED, 'INTERESTED LEADS');
        case '/contacted':
          return this.cmdLeadsByStatus(LeadStatus.CONTACTED, 'CONTACTED LEADS');
        case '/notconnected':
          return this.cmdLeadsByStatus(LeadStatus.NOT_CONNECTED, 'NOT CONNECTED LEADS');
        case '/notinterested':
          return this.cmdLeadsByStatus('not_interested', 'NOT INTERESTED LEADS');
        case '/followups':
          return this.cmdFollowups();
        case '/quotation':
          return this.cmdLeadsByStatus(LeadStatus.QUOTATION, 'QUOTATION LEADS');
        case '/won':
          return this.cmdLeadsByStatus(LeadStatus.WON, 'WON LEADS');
        case '/lost':
          return this.cmdLeadsByStatus(LeadStatus.LOST, 'LOST LEADS');
        case '/reps':
        case '/employees':
          return this.cmdReps();
        case '/sources':
          return this.cmdSources();
        case '/hourly':
          return this.buildHourlyReport();
        case '/lead':
          return this.cmdLeadDetail(arg);
        case '/employee':
          return this.cmdEmployeeDetail(arg);
        default:
          return `Unknown command: ${cmd}\nSend /help to see all available commands.`;
      }
    } catch (err: any) {
      this.logger.error(`Command ${cmd} failed: ${err?.message}`);
      return `Error processing ${cmd}. Please try again shortly.`;
    }
  }

  private cmdHelp(): string {
    return [
      'HIVERIFT CRM LIVE INTELLIGENCE BOT',
      '',
      'Daily & Pipeline Reports:',
      '/today - Today summary (IST)',
      '/yesterday - Yesterday summary (IST)',
      '/hourly - Hourly lead & follow-up summary',
      '/status or /pipeline - Full CRM pipeline breakdown',
      '/sources - Lead source-wise analytics',
      '/followups - Pending & due follow-ups today',
      '',
      'Lead Status Lists:',
      '/newleads - New leads',
      '/interested - Interested leads',
      '/contacted - Contacted leads',
      '/notconnected - Not connected leads',
      '/quotation - Quotation stage leads',
      '/won - Won leads',
      '/lost - Lost leads',
      '',
      'Team & Deep Inspection:',
      '/reps or /employees - Employee-wise summary',
      '/employee [NAME] - Detailed employee activity',
      '/lead [LEAD_ID] - Complete lead timeline & history',
      '/activity - Latest 50 CRM activities',
      '/myid - Show your Telegram Chat ID',
    ].join('\n');
  }

  async buildDayReport(offsetDays: number): Promise<string> {
    const { start, end, label } = getIstDayBounds(offsetDays);
    const title = offsetDays === 0 ? `TODAY CRM REPORT (${label} IST)` : `YESTERDAY CRM REPORT (${label} IST)`;

    const [
      totalNew,
      statusAgg,
      sourceAgg,
      repAgg,
      dueFollowups,
      wonCount,
      lostCount,
      interestedUpdatedToday,
    ] = await Promise.all([
      this.leadModel.countDocuments({ createdAt: { $gte: start, $lte: end } }),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: { $ifNull: ['$source', 'other'] }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: '$assignedTo', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.countDocuments({ nextFollowup: { $gte: start, $lte: end } }),
      this.leadModel.countDocuments({ status: LeadStatus.WON, updatedAt: { $gte: start, $lte: end } }),
      this.leadModel.countDocuments({ status: LeadStatus.LOST, updatedAt: { $gte: start, $lte: end } }),
      this.leadModel.countDocuments({ status: LeadStatus.INTERESTED, updatedAt: { $gte: start, $lte: end } }),
    ]);

    const userIds = repAgg.map((r) => r._id).filter(Boolean);
    const users = await this.userModel.find({ _id: { $in: userIds } }).select('name').lean();
    const nameMap = new Map(users.map((u: any) => [String(u._id), u.name]));

    const lines = [
      title,
      `Generated: ${formatIst()}`,
      '',
      `Total New Leads Received: ${totalNew}`,
      `Marked Interested (updated): ${interestedUpdatedToday}`,
      `Follow-ups Due: ${dueFollowups}`,
      `Deals Won: ${wonCount} | Lost: ${lostCount}`,
      '',
      'Status Breakdown (New Leads):',
      ...(statusAgg.length
        ? statusAgg.map((s) => `- ${s._id}: ${s.count}`)
        : ['- None']),
      '',
      'Source Breakdown:',
      ...(sourceAgg.length
        ? sourceAgg.map((s) => `- ${s._id}: ${s.count}`)
        : ['- None']),
      '',
      'Employee Breakdown:',
      ...(repAgg.length
        ? repAgg.map((r) => `- ${r._id ? nameMap.get(String(r._id)) || 'Unknown' : 'Unassigned'}: ${r.count}`)
        : ['- None']),
    ];

    return lines.join('\n');
  }

  async buildHourlyReport(): Promise<string> {
    const { start: dayStart, end: dayEnd, label } = getIstDayBounds(0);
    const { start: hourStart, end: hourEnd } = getIstLastHourBounds();

    const [
      totalToday,
      lastHourNew,
      statusAgg,
      sourceAgg,
      repAgg,
      followupsCompletedToday,
      followupsPendingToday,
    ] = await Promise.all([
      this.leadModel.countDocuments({ createdAt: { $gte: dayStart, $lte: dayEnd } }),
      this.leadModel.countDocuments({ createdAt: { $gte: hourStart, $lte: hourEnd } }),
      this.leadModel.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: dayStart, $lte: dayEnd } } },
        { $group: { _id: { $ifNull: ['$source', 'other'] }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: dayStart, $lte: dayEnd } } },
        { $group: { _id: '$assignedTo', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      this.activityModel.countDocuments({
        eventType: { $in: ['followup_completed', 'followup_created'] },
        createdAt: { $gte: dayStart, $lte: dayEnd },
      }),
      this.leadModel.countDocuments({
        nextFollowup: { $lte: dayEnd },
        status: { $nin: [LeadStatus.WON, LeadStatus.LOST] },
      }),
    ]);

    const userIds = repAgg.map((r) => r._id).filter(Boolean);
    const users = await this.userModel.find({ _id: { $in: userIds } }).select('name').lean();
    const nameMap = new Map(users.map((u: any) => [String(u._id), u.name]));

    return [
      `HOURLY CRM SUMMARY (${label} IST)`,
      `Time: ${formatIst()}`,
      '',
      `Total Leads Received Today: ${totalToday}`,
      `New Leads (Last 1 Hour): ${lastHourNew}`,
      `Follow-ups Logged Today: ${followupsCompletedToday} | Pending: ${followupsPendingToday}`,
      '',
      'Total Pipeline by Status:',
      ...statusAgg.map((s) => `- ${s._id}: ${s.count}`),
      '',
      'Today Sources:',
      ...(sourceAgg.length ? sourceAgg.map((s) => `- ${s._id}: ${s.count}`) : ['- None yet']),
      '',
      'Today Employee Assignments:',
      ...(repAgg.length
        ? repAgg.map((r) => `- ${r._id ? nameMap.get(String(r._id)) || 'Unknown' : 'Unassigned'}: ${r.count}`)
        : ['- None yet']),
    ].join('\n');
  }

  private async cmdStatusPipeline(): Promise<string> {
    const [total, statusAgg, distinctStatuses, unassigned, dupPhones] = await Promise.all([
      this.leadModel.countDocuments(),
      this.leadModel.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      this.leadModel.distinct('status'),
      this.leadModel.countDocuments({ $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }] }),
      this.leadModel.aggregate([
        { $match: { phone: { $exists: true, $ne: '' } } },
        { $group: { _id: '$phone', c: { $sum: 1 } } },
        { $match: { c: { $gt: 1 } } },
        { $count: 'dups' },
      ]),
    ]);

    const counts = new Map<string, number>(statusAgg.map((s) => [String(s._id || 'unknown'), s.count]));
    const allKnownStatuses = Array.from(
      new Set([...ALL_STATUSES, ...distinctStatuses.filter(Boolean).map((s) => String(s))]),
    );
    const dupCount = dupPhones[0]?.dups || 0;

    const lines = [
      'CRM LEAD PIPELINE STATUS',
      `As of: ${formatIst()}`,
      `Total Leads: ${total}`,
      `Unassigned Leads: ${unassigned}`,
      `Duplicate Phone Groups: ${dupCount}`,
      '',
      'Status Distribution (All Actual CRM Statuses):',
    ];

    for (const st of allKnownStatuses) {
      const c = counts.get(st) || 0;
      const pct = total > 0 ? ((c / total) * 100).toFixed(1) : '0.0';
      lines.push(`- ${st}: ${c} (${pct}%)`);
    }

    return lines.join('\n');
  }

  private async cmdActivity(): Promise<string> {
    const logs = await this.activityModel.find().sort({ createdAt: -1 }).limit(50).lean();
    if (logs.length === 0) return 'No CRM activities recorded yet.';

    const lines = [`LATEST ${logs.length} CRM ACTIVITIES`, ''];
    logs.forEach((l, idx) => {
      const leadPart = l.leadId ? ` | ${l.leadId}` : '';
      const tabPart = l.tabName ? `/${l.tabName}` : '';
      lines.push(
        `${idx + 1}. [${formatIst(l.createdAt)}] ${l.userName} -> ${l.eventType}${leadPart} (${l.module}${tabPart})`,
      );
    });
    return lines.join('\n');
  }

  private async cmdLeadsByStatus(status: string, title: string): Promise<string> {
    const { start, end } = getIstDayBounds(0);
    const [total, todayCount, recent] = await Promise.all([
      this.leadModel.countDocuments({ status }),
      this.leadModel.countDocuments({ status, updatedAt: { $gte: start, $lte: end } }),
      this.leadModel
        .find({ status })
        .populate('assignedTo', 'name')
        .sort({ updatedAt: -1 })
        .limit(15)
        .lean(),
    ]);

    const lines = [
      `${title}`,
      `Total: ${total} | Updated Today: ${todayCount}`,
      '',
      'Latest 15 Leads:',
    ];
    if (recent.length === 0) {
      lines.push('- None');
    } else {
      recent.forEach((l: any, idx) => {
        const rep = l.assignedTo?.name || 'Unassigned';
        lines.push(`${idx + 1}. ${l.leadId || l._id} | ${l.name} | ${l.phone || '-'} | ${l.source || '-'} | ${rep}`);
      });
    }
    return lines.join('\n');
  }

  private async cmdFollowups(): Promise<string> {
    const { start, end, label } = getIstDayBounds(0);
    const [dueToday, overdue] = await Promise.all([
      this.leadModel
        .find({
          nextFollowup: { $gte: start, $lte: end },
          status: { $nin: [LeadStatus.WON, LeadStatus.LOST] },
        })
        .populate('assignedTo', 'name')
        .sort({ nextFollowup: 1 })
        .limit(20)
        .lean(),
      this.leadModel.countDocuments({
        nextFollowup: { $lt: start },
        status: { $nin: [LeadStatus.WON, LeadStatus.LOST] },
      }),
    ]);

    const lines = [
      `FOLLOW-UPS REPORT (${label} IST)`,
      `Due Today: ${dueToday.length} | Overdue: ${overdue}`,
      '',
    ];
    if (dueToday.length === 0) {
      lines.push('No follow-ups due today.');
    } else {
      dueToday.forEach((l: any, i) => {
        lines.push(
          `${i + 1}. ${l.leadId} | ${l.name} (${l.status}) | Rep: ${l.assignedTo?.name || 'Unassigned'} | ${formatIst(l.nextFollowup)}`,
        );
      });
    }
    return lines.join('\n');
  }

  private async cmdReps(): Promise<string> {
    const { start, end } = getIstDayBounds(0);
    const users = await this.userModel.find({ isActive: true }).select('name role').lean();

    const rows = await Promise.all(
      users.map(async (u: any) => {
        const [assigned, interested, won, actionsToday] = await Promise.all([
          this.leadModel.countDocuments({ assignedTo: u._id }),
          this.leadModel.countDocuments({ assignedTo: u._id, status: LeadStatus.INTERESTED }),
          this.leadModel.countDocuments({ assignedTo: u._id, status: LeadStatus.WON }),
          this.activityModel.countDocuments({ userId: u._id, createdAt: { $gte: start, $lte: end } }),
        ]);
        return { name: u.name, role: u.role, assigned, interested, won, actionsToday };
      }),
    );

    rows.sort((a, b) => b.assigned - a.assigned || b.actionsToday - a.actionsToday);
    const lines = ['EMPLOYEE PERFORMANCE SUMMARY', `As of: ${formatIst()}`, ''];
    rows.forEach((r) => {
      lines.push(
        `- ${r.name} (${r.role}): Leads=${r.assigned} | Interested=${r.interested} | Won=${r.won} | ActionsToday=${r.actionsToday}`,
      );
    });
    return lines.join('\n');
  }

  private async cmdSources(): Promise<string> {
    const { start, end } = getIstDayBounds(0);
    const [allAgg, todayAgg] = await Promise.all([
      this.leadModel.aggregate([
        { $group: { _id: { $ifNull: ['$source', 'other'] }, total: { $sum: 1 }, interested: { $sum: { $cond: [{ $eq: ['$status', 'interested'] }, 1, 0] } }, won: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } } } },
        { $sort: { total: -1 } },
      ]),
      this.leadModel.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: { $ifNull: ['$source', 'other'] }, count: { $sum: 1 } } },
      ]),
    ]);

    const todayMap = new Map(todayAgg.map((t) => [t._id, t.count]));
    const lines = ['LEAD SOURCES ANALYTICS', `As of: ${formatIst()}`, ''];
    allAgg.forEach((s) => {
      lines.push(
        `- ${s._id}: Total=${s.total} | Today=${todayMap.get(s._id) || 0} | Interested=${s.interested} | Won=${s.won}`,
      );
    });
    return lines.join('\n');
  }

  private async cmdEmployeeDetail(nameQuery: string): Promise<string> {
    if (!nameQuery) return 'Usage: /employee [EMPLOYEE_NAME]';
    const user: any = await this.userModel
      .findOne({ name: { $regex: escapeRegex(nameQuery), $options: 'i' } })
      .select('name email role department')
      .lean();
    if (!user) return `No employee found matching "${nameQuery}".`;

    const { end: dayEnd } = getIstDayBounds(0);
    const [
      assigned,
      contacted,
      interested,
      won,
      lost,
      followupsCompleted,
      followupsPending,
      totalActions,
    ] = await Promise.all([
      this.leadModel.countDocuments({ assignedTo: user._id }),
      this.leadModel.countDocuments({ assignedTo: user._id, status: LeadStatus.CONTACTED }),
      this.leadModel.countDocuments({ assignedTo: user._id, status: LeadStatus.INTERESTED }),
      this.leadModel.countDocuments({ assignedTo: user._id, status: LeadStatus.WON }),
      this.leadModel.countDocuments({ assignedTo: user._id, status: LeadStatus.LOST }),
      this.activityModel.countDocuments({ userId: user._id, eventType: { $in: ['followup_completed', 'followup_created'] } }),
      this.leadModel.countDocuments({
        assignedTo: user._id,
        nextFollowup: { $lte: dayEnd },
        status: { $nin: [LeadStatus.WON, LeadStatus.LOST] },
      }),
      this.activityModel.countDocuments({ userId: user._id }),
    ]);

    return [
      `EMPLOYEE REPORT: ${user.name}`,
      `Role: ${user.role} | Dept: ${user.department || '-'}`,
      `As of: ${formatIst()}`,
      '',
      `Leads Assigned: ${assigned}`,
      `Leads Contacted: ${contacted}`,
      `Interested Leads: ${interested}`,
      `Follow-ups Completed/Logged: ${followupsCompleted}`,
      `Follow-ups Pending: ${followupsPending}`,
      `Deals Won: ${won} | Lost: ${lost}`,
      `Total CRM Actions Logged: ${totalActions}`,
    ].join('\n');
  }

  private async cmdLeadDetail(leadIdArg: string): Promise<string> {
    if (!leadIdArg) return 'Usage: /lead [LEAD_ID] (e.g. /lead LEAD-1515)';
    const lead: any = await this.leadModel
      .findOne({
        $or: [
          { leadId: { $regex: `^${escapeRegex(leadIdArg)}$`, $options: 'i' } },
          ...(leadIdArg.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: leadIdArg }] : []),
        ],
      })
      .populate('assignedTo', 'name email')
      .lean();

    if (!lead) return `Lead not found: ${leadIdArg}`;

    const [quotations, deals, activities] = await Promise.all([
      this.quotationModel.find({ lead: lead._id }).select('quotationNo status totalAmount createdAt').sort({ createdAt: -1 }).limit(5).lean(),
      this.dealModel.find({ lead: lead._id }).select('title stage value createdAt').sort({ createdAt: -1 }).limit(5).lean(),
      this.activityModel.find({ $or: [{ leadId: lead.leadId }, { entityId: String(lead._id) }] }).sort({ createdAt: -1 }).limit(15).lean(),
    ]);

    const lines = [
      `LEAD PROFILE: ${lead.leadId}`,
      `Name: ${lead.name}`,
      `Phone: ${lead.phone || '-'} | Email: ${lead.email || '-'}`,
      `Company: ${lead.company || '-'} | City: ${lead.city || '-'}`,
      `Current Status: ${lead.status}`,
      `Source: ${lead.source || '-'}`,
      `Assigned Employee: ${lead.assignedTo?.name || 'Unassigned'}`,
      `Created: ${formatIst(lead.createdAt)}`,
      `Next Follow-up: ${lead.nextFollowup ? formatIst(lead.nextFollowup) : 'None'}`,
    ];

    const followups = Array.isArray(lead.followups) ? lead.followups.slice(-5) : [];
    lines.push('', `Follow-up History (${lead.followups?.length || 0}):`);
    if (followups.length === 0) lines.push('- None');
    else followups.forEach((f: any) => lines.push(`- [${formatIst(f.date || f.createdAt)}] ${f.type}: ${f.notes || f.outcome || '-'}`));

    const notes = Array.isArray(lead.notes) ? lead.notes.slice(-5) : [];
    lines.push('', `Notes & Remarks (${lead.notes?.length || 0}):`);
    if (notes.length === 0) lines.push('- None');
    else notes.forEach((n: any) => lines.push(`- [${formatIst(n.createdAt)}] ${n.text}`));

    lines.push('', `Quotations (${quotations.length}):`);
    if (quotations.length === 0) lines.push('- None');
    else quotations.forEach((q: any) => lines.push(`- ${q.quotationNo || q._id}: ${q.status} (INR ${q.totalAmount || 0})`));

    lines.push('', `Deals (${deals.length}):`);
    if (deals.length === 0) lines.push('- None');
    else deals.forEach((d: any) => lines.push(`- ${d.title || d._id}: ${d.stage} (INR ${d.value || 0})`));

    lines.push('', `Activity Timeline (${activities.length} recent):`);
    if (activities.length === 0) lines.push('- None logged yet');
    else {
      activities.forEach((a: any) => {
        const diff = a.previousValue?.status && a.newValue?.status
          ? ` (${a.previousValue.status} -> ${a.newValue.status})`
          : '';
        lines.push(`- [${formatIst(a.createdAt)}] ${a.userName}: ${a.eventType}${diff}`);
      });
    }

    return lines.join('\n');
  }
}
