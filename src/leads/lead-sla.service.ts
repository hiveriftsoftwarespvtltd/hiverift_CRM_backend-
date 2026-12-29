import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Lead, LeadDocument, LeadStatus } from './schemas/lead.schema';
import { User, UserDocument, UserRole } from '../users/schemas/user.schema';
import { Setting, SettingDocument } from '../settings/schemas/setting.schema';
import { Leave, LeaveDocument } from '../leaves/schemas/leave.schema';
import { Attendance, AttendanceDocument } from '../attendance/schemas/attendance.schema';
import { LeadRoundRobinService } from './lead-round-robin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { GoogleSyncService } from '../google-sheets/services/google-sync.service';
import { MarketingSyncService } from '../marketing/services/marketing-sync.service';
import { CrmActivityService } from '../telegram-intel/services/crm-activity.service';
import { SalesTelegramService } from '../sales-telegram/services/sales-telegram.service';
import { SmartSalesAutomationService } from '../sales-telegram/services/smart-sales-automation.service';
import { formatIst } from '../telegram-intel/utils/ist-time.util';

export const LEAD_SLA_MINUTES = 10;
export const LEAD_SLA_MS = LEAD_SLA_MINUTES * 60 * 1000;
const SHIFT_START_MINUTES = 9 * 60 + 30;  // 09:30 AM IST (570)
const SHIFT_END_MINUTES = 18 * 60 + 30;   // 06:30 PM IST (1110)
const LEAVE_REDISTRIBUTE_START_MINUTES = 10 * 60; // 10:00 AM IST grace window for check-in

@Injectable()
export class LeadSlaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LeadSlaService.name);
  private workerTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private isProcessingFollowups = false;
  private isRedistributingLeave = false;

  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(Setting.name) private readonly settingModel: Model<SettingDocument>,
    @InjectModel(Leave.name) private readonly leaveModel: Model<LeaveDocument>,
    @InjectModel(Attendance.name) private readonly attendanceModel: Model<AttendanceDocument>,
    private readonly roundRobinService: LeadRoundRobinService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly googleSyncService?: GoogleSyncService,
    @Optional() private readonly marketingSyncService?: MarketingSyncService,
    @Optional() private readonly crmActivity?: CrmActivityService,
    @Optional() private readonly salesTelegram?: SalesTelegramService,
    @Optional() private readonly smartSalesAutomation?: SmartSalesAutomationService,
  ) {}

  onModuleInit() {
    this.workerTimer = setInterval(() => {
      void this.redistributeUnavailableEmployeeLeads();
      void this.processOverdueSlaLeads();
      void this.processDueFollowupReminders();
    }, 30 * 1000);
    this.logger.log(`10-Minute Lead Response SLA + Leave Redistribution + Exact-Time Follow-Up Due Worker started (checks every 30s)`);
  }

  onModuleDestroy() {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  private getIstDateStr(date: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
  }

  private getIstMinutes(date: Date = new Date()): number {
    try {
      const istStr = date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
      const d = new Date(istStr);
      return d.getHours() * 60 + d.getMinutes();
    } catch {
      return (date.getUTCHours() * 60 + date.getUTCMinutes() + 330) % 1440;
    }
  }

  /**
   * Returns true only during active office shift hours: 09:30 AM <= IST time < 06:30 PM.
   */
  isWithinShiftHours(date: Date = new Date()): boolean {
    const mins = this.getIstMinutes(date);
    return mins >= SHIFT_START_MINUTES && mins < SHIFT_END_MINUTES;
  }

  private getIstDayWindow(date: Date = new Date()): { dateStr: string; dayStart: Date; dayEnd: Date } {
    const dateStr = this.getIstDateStr(date);
    return {
      dateStr,
      dayStart: new Date(`${dateStr}T00:00:00.000+05:30`),
      dayEnd: new Date(`${dateStr}T23:59:59.999+05:30`),
    };
  }

  /**
   * Returns true if the given timestamp falls on a Sunday (IST) or a CRM Company Holiday (scope === 'all').
   * Matches AttendanceService holiday rules exactly.
   */
  async isCompanyOffDay(referenceDate: Date = new Date()): Promise<{ off: boolean; reason?: string }> {
    const istDay = referenceDate.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' });
    if (istDay === 'Sun') {
      return { off: true, reason: 'Sunday' };
    }

    const todayIst = this.getIstDateStr(referenceDate);
    const settings = await this.settingModel.findOne().select('companyHolidays').lean();
    const holidays: any[] = settings?.companyHolidays || [];
    const companyHoliday = holidays.find((h) => h?.dateStr === todayIst && h?.scope === 'all');
    if (companyHoliday) {
      return { off: true, reason: `Company Holiday (${companyHoliday.title || todayIst})` };
    }
    return { off: false };
  }

  /**
   * Returns true if an individual employee has a CRM Holiday (scope === 'individual')
   * or an approved Leave covering the given IST date.
   */
  async isEmployeeOnOffOrLeave(employeeUserId?: string | Types.ObjectId | null, referenceDate: Date = new Date()): Promise<boolean> {
    if (!employeeUserId || !Types.ObjectId.isValid(String(employeeUserId))) return false;
    const empIdStr = String(employeeUserId);
    const empObjId = new Types.ObjectId(empIdStr);
    const { dateStr, dayStart, dayEnd } = this.getIstDayWindow(referenceDate);

    const [settings, approvedLeave] = await Promise.all([
      this.settingModel.findOne().select('companyHolidays').lean(),
      this.leaveModel
        .findOne({
          employee: empObjId,
          status: 'approved',
          fromDate: { $lte: dayEnd },
          toDate: { $gte: dayStart },
        })
        .select('_id')
        .lean(),
    ]);

    if (approvedLeave) return true;

    const holidays: any[] = settings?.companyHolidays || [];
    return holidays.some(
      (h) =>
        h?.dateStr === dateStr &&
        h?.scope === 'individual' &&
        (h?.employee?._id?.toString() === empIdStr || h?.employeeId?.toString() === empIdStr),
    );
  }

  /**
   * Returns active break startTime if the employee currently has an open break (e.g. Lunch Break)
   * on today's IST attendance record and has not checked out.
   */
  async getActiveBreakStart(
    employeeUserId?: string | Types.ObjectId | null,
    referenceDate: Date = new Date(),
  ): Promise<Date | null> {
    if (!employeeUserId || !Types.ObjectId.isValid(String(employeeUserId))) return null;
    const { dayStart, dayEnd } = this.getIstDayWindow(referenceDate);
    const att = await this.attendanceModel
      .findOne({
        employee: new Types.ObjectId(String(employeeUserId)),
        date: { $gte: dayStart, $lte: dayEnd },
        checkOut: { $exists: false },
        'activeBreak.startTime': { $exists: true, $ne: null },
      })
      .select('activeBreak')
      .lean();
    return att?.activeBreak?.startTime ? new Date(att.activeBreak.startTime) : null;
  }

  /**
   * Pauses the 10-minute SLA timer while an employee is on Lunch/Tea break so the lead stays
   * assigned to them during break, and resumes the countdown once they end their break.
   */
  async syncBreakPausedSlaLeads(referenceNow: Date = new Date()): Promise<void> {
    try {
      const { dayStart, dayEnd } = this.getIstDayWindow(referenceNow);
      const activeBreakAtts = await this.attendanceModel
        .find({
          date: { $gte: dayStart, $lte: dayEnd },
          checkOut: { $exists: false },
          'activeBreak.startTime': { $exists: true, $ne: null },
        })
        .select('employee activeBreak')
        .lean();

      const onBreakMap = new Map<string, Date>();
      const onBreakObjectIds: Types.ObjectId[] = [];
      for (const att of activeBreakAtts) {
        if (att.employee && att.activeBreak?.startTime) {
          onBreakMap.set(String(att.employee), new Date(att.activeBreak.startTime));
          onBreakObjectIds.push(new Types.ObjectId(String(att.employee)));
        }
      }

      const candidateLeads = await this.leadModel
        .find({
          slaStatus: 'pending',
          status: { $in: [LeadStatus.NEW, LeadStatus.ASSIGNED] },
          isArchived: { $ne: true },
          $or: [
            ...(onBreakObjectIds.length ? [{ assignedTo: { $in: onBreakObjectIds } }] : []),
            { slaBreakPausedAt: { $exists: true, $ne: null } },
          ],
        })
        .select('_id assignedTo slaAssignedAt slaDeadlineAt slaBreakPausedAt slaRemainingMsOnBreak')
        .lean();

      for (const lead of candidateLeads as any[]) {
        const uidStr = lead.assignedTo ? String(lead.assignedTo) : '';
        const breakStart = uidStr ? onBreakMap.get(uidStr) : undefined;

        if (breakStart) {
          // Employee is currently ON break -> freeze remaining SLA time & hold lead assigned to them
          let remainingMs = Number(lead.slaRemainingMsOnBreak) || 0;
          const isNewlyPaused = !lead.slaBreakPausedAt;

          if (isNewlyPaused) {
            const assignedTs = lead.slaAssignedAt ? new Date(lead.slaAssignedAt).getTime() : 0;
            if (assignedTs >= breakStart.getTime()) {
              // Lead arrived while employee was already on break -> full 10 mins after break ends
              remainingMs = LEAD_SLA_MS;
            } else {
              const origDeadlineTs = lead.slaDeadlineAt ? new Date(lead.slaDeadlineAt).getTime() : referenceNow.getTime() + LEAD_SLA_MS;
              remainingMs = Math.min(LEAD_SLA_MS, Math.max(60 * 1000, origDeadlineTs - breakStart.getTime()));
            }
          } else if (remainingMs <= 0) {
            remainingMs = LEAD_SLA_MS;
          }

          const heldDeadline = new Date(referenceNow.getTime() + Math.max(remainingMs, 120 * 1000));
          const currentDeadlineTs = lead.slaDeadlineAt ? new Date(lead.slaDeadlineAt).getTime() : 0;

          if (isNewlyPaused || currentDeadlineTs < referenceNow.getTime() + 90 * 1000) {
            await this.leadModel.updateOne(
              { _id: lead._id, slaStatus: 'pending' },
              {
                $set: {
                  slaBreakPausedAt: isNewlyPaused ? breakStart : lead.slaBreakPausedAt,
                  slaRemainingMsOnBreak: remainingMs,
                  slaDeadlineAt: heldDeadline,
                },
              },
            );
          }
        } else if (lead.slaBreakPausedAt && uidStr && Types.ObjectId.isValid(uidStr)) {
          // Employee ENDED their break -> resume countdown from break endTime (or referenceNow)
          const pausedAt = new Date(lead.slaBreakPausedAt);
          const att = await this.attendanceModel
            .findOne({
              employee: new Types.ObjectId(uidStr),
              date: { $gte: dayStart, $lte: dayEnd },
            })
            .select('breaks')
            .lean();

          let resumeAt = referenceNow;
          const breaksArr: any[] = Array.isArray(att?.breaks) ? att.breaks : [];
          for (let i = breaksArr.length - 1; i >= 0; i--) {
            if (breaksArr[i]?.endTime) {
              const endTs = new Date(breaksArr[i].endTime);
              if (endTs.getTime() >= pausedAt.getTime() - 60 * 1000 && endTs.getTime() <= referenceNow.getTime()) {
                resumeAt = endTs;
              }
              break;
            }
          }

          const remainingMs = Math.min(LEAD_SLA_MS, Math.max(60 * 1000, Number(lead.slaRemainingMsOnBreak) || LEAD_SLA_MS));
          const resumedDeadline = new Date(resumeAt.getTime() + remainingMs);

          await this.leadModel.updateOne(
            { _id: lead._id, slaStatus: 'pending' },
            {
              $set: { slaDeadlineAt: resumedDeadline },
              $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' },
            },
          );
        }
      }
    } catch (err: any) {
      this.logger.warn(`Break SLA sync error: ${err?.message}`);
    }
  }

  /**
   * Starts or resets the 10-minute SLA timer when a lead is assigned to an active sales employee
   * and has not yet progressed past initial 'new'/'assigned' status.
   * Skipped outside shift hours (09:30 AM - 06:30 PM IST), on Sundays, CRM Company Holidays, and Employee Approved Holidays/Leaves.
   */
  async startSlaForLead(leadId: string | Types.ObjectId, assigneeUserId?: string | Types.ObjectId, referenceNow: Date = new Date()): Promise<void> {
    try {
      if (!leadId || !assigneeUserId || !Types.ObjectId.isValid(String(assigneeUserId))) return;
      const now = referenceNow;
      if (!this.isWithinShiftHours(now)) return;
      const companyOff = await this.isCompanyOffDay(now);
      if (companyOff.off) return;

      const empOff = await this.isEmployeeOnOffOrLeave(assigneeUserId, now);
      if (empOff) return;

      const assignee = await this.userModel
        .findById(assigneeUserId)
        .select('role isActive')
        .lean();
      if (!assignee || assignee.isActive === false) return;
      if (String(assignee.role || '').toLowerCase() !== UserRole.SALES) return;

      const deadline = new Date(now.getTime() + LEAD_SLA_MS);
      const uid = new Types.ObjectId(String(assigneeUserId));
      const activeBreakStart = await this.getActiveBreakStart(uid, now);

      const updateSet: Record<string, any> = {
        slaAssignedAt: now,
        slaDeadlineAt: deadline,
        slaStatus: 'pending',
      };
      const updateOp: Record<string, any> = {
        $set: updateSet,
        $addToSet: { slaVisitedUserIds: uid },
      };

      if (activeBreakStart) {
        updateSet.slaBreakPausedAt = now;
        updateSet.slaRemainingMsOnBreak = LEAD_SLA_MS;
      } else {
        updateOp.$unset = { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' };
      }

      await this.leadModel.updateOne(
        {
          _id: new Types.ObjectId(String(leadId)),
          status: { $in: [LeadStatus.NEW, LeadStatus.ASSIGNED] },
        },
        updateOp,
      );
    } catch (err: any) {
      this.logger.warn(`Failed to initialize SLA timer for lead ${leadId}: ${err?.message}`);
    }
  }

  /**
   * Marks the lead's 10-minute SLA as satisfied when a rep contacts the lead, adds a follow-up/note,
   * or updates its status past initial 'new'/'assigned'.
   */
  async markSlaMet(leadId: string | Types.ObjectId): Promise<void> {
    try {
      if (!leadId || !Types.ObjectId.isValid(String(leadId))) return;
      await this.leadModel.updateOne(
        {
          _id: new Types.ObjectId(String(leadId)),
          slaStatus: { $in: ['pending', 'processing', 'escalated'] },
        },
        {
          $set: { slaStatus: 'met' },
          $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' },
        },
      );
    } catch (err: any) {
      this.logger.warn(`Failed to mark SLA met for lead ${leadId}: ${err?.message}`);
    }
  }

  private hasContactActivitySinceAssignment(lead: any): boolean {
    const st = String(lead.status || '').toLowerCase();
    if (st && st !== LeadStatus.NEW && st !== LeadStatus.ASSIGNED) {
      return true;
    }
    const assignedTs = lead.slaAssignedAt ? new Date(lead.slaAssignedAt).getTime() : 0;
    if (Array.isArray(lead.followups)) {
      for (const f of lead.followups) {
        const ts = f?.createdAt ? new Date(f.createdAt).getTime() : 0;
        if (ts >= assignedTs && assignedTs > 0) return true;
      }
    }
    if (Array.isArray(lead.notes)) {
      for (const n of lead.notes) {
        const ts = n?.createdAt ? new Date(n.createdAt).getTime() : 0;
        if (n?.createdBy && ts >= assignedTs && assignedTs > 0) return true;
      }
    }
    return false;
  }

  async processOverdueSlaLeads(referenceNow: Date = new Date()): Promise<{ processed: number; reassigned: number; escalated: number; skippedReason?: string }> {
    if (this.isProcessing) return { processed: 0, reassigned: 0, escalated: 0 };
    this.isProcessing = true;

    let processed = 0;
    let reassigned = 0;
    let escalated = 0;

    try {
      if (!this.isWithinShiftHours(referenceNow)) {
        return { processed: 0, reassigned: 0, escalated: 0, skippedReason: 'Off-shift hours (outside 09:30 AM - 06:30 PM IST)' };
      }
      const companyOff = await this.isCompanyOffDay(referenceNow);
      if (companyOff.off) {
        return { processed: 0, reassigned: 0, escalated: 0, skippedReason: companyOff.reason };
      }

      await this.syncBreakPausedSlaLeads(referenceNow);

      const dueIds = await this.leadModel
        .find({
          slaStatus: 'pending',
          slaDeadlineAt: { $lte: referenceNow },
          status: { $in: [LeadStatus.NEW, LeadStatus.ASSIGNED] },
          isArchived: { $ne: true },
        })
        .select('_id')
        .sort({ slaDeadlineAt: 1 })
        .limit(20)
        .lean();

      for (const item of dueIds) {
        const claimed: any = await this.leadModel.findOneAndUpdate(
          {
            _id: item._id,
            slaStatus: 'pending',
            slaDeadlineAt: { $lte: referenceNow },
          },
          { $set: { slaStatus: 'processing' } },
          { returnDocument: 'after' },
        );
        if (!claimed) continue;

        processed++;
        const outcome = await this.handleSingleExpiredLead(claimed, referenceNow);
        if (outcome === 'reassigned') reassigned++;
        else if (outcome === 'escalated') escalated++;
      }
    } catch (err: any) {
      this.logger.warn(`Lead SLA sweep error: ${err?.message}`);
    } finally {
      this.isProcessing = false;
    }

    return { processed, reassigned, escalated };
  }

  async handleSingleExpiredLead(lead: LeadDocument, now: Date = new Date()): Promise<'met' | 'reassigned' | 'escalated' | 'holiday_skipped' | 'break_paused'> {
    if (this.hasContactActivitySinceAssignment(lead)) {
      await this.leadModel.updateOne(
        { _id: lead._id },
        { $set: { slaStatus: 'met' }, $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' } },
      );
      return 'met';
    }

    const fromUserId = lead.assignedTo ? new Types.ObjectId(String(lead.assignedTo)) : null;

    // If the assigned employee has an individual CRM holiday or approved leave today, keep existing assignment unchanged
    if (fromUserId && (await this.isEmployeeOnOffOrLeave(fromUserId, now))) {
      await this.leadModel.updateOne(
        { _id: lead._id },
        { $set: { slaStatus: 'none' }, $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' } },
      );
      return 'holiday_skipped';
    }

    // If the assigned employee is currently on an active Lunch/Tea break, keep the lead assigned and pause SLA
    const activeBreakStart = fromUserId ? await this.getActiveBreakStart(fromUserId, now) : null;
    if (activeBreakStart) {
      const assignedTs = lead.slaAssignedAt ? new Date(lead.slaAssignedAt).getTime() : 0;
      const origDeadlineTs = lead.slaDeadlineAt ? new Date(lead.slaDeadlineAt).getTime() : now.getTime() + LEAD_SLA_MS;
      const remainingMs =
        assignedTs >= activeBreakStart.getTime()
          ? LEAD_SLA_MS
          : Math.min(LEAD_SLA_MS, Math.max(60 * 1000, origDeadlineTs - activeBreakStart.getTime()));
      await this.leadModel.updateOne(
        { _id: lead._id },
        {
          $set: {
            slaStatus: 'pending',
            slaBreakPausedAt: lead.slaBreakPausedAt || activeBreakStart,
            slaRemainingMsOnBreak: lead.slaRemainingMsOnBreak || remainingMs,
            slaDeadlineAt: new Date(now.getTime() + Math.max(remainingMs, 120 * 1000)),
          },
        },
      );
      return 'break_paused';
    }

    const fromUser = fromUserId
      ? await this.userModel.findById(fromUserId).select('name email').lean()
      : null;
    const fromUserName = fromUser?.name || 'Sales Representative';

    // Also skip candidate reps who are on approved leave or individual holiday today
    const activeSalesReps = await this.userModel
      .find({ role: UserRole.SALES, isActive: { $ne: false } })
      .select('_id')
      .lean();
    const offTodayIds: string[] = [];
    for (const rep of activeSalesReps) {
      if (await this.isEmployeeOnOffOrLeave(rep._id, now)) {
        offTodayIds.push(String(rep._id));
      }
    }

    const excludeIds = Array.from(
      new Set([
        ...(Array.isArray(lead.slaVisitedUserIds) ? lead.slaVisitedUserIds.map((id) => String(id)) : []),
        ...(fromUserId ? [String(fromUserId)] : []),
        ...offTodayIds,
      ]),
    );

    const nextAssignee = await this.roundRobinService.getNextAssigneeExcluding(excludeIds, now);

    if (nextAssignee) {
      const nextDeadline = new Date(now.getTime() + LEAD_SLA_MS);
      const nextRepOnBreak = await this.getActiveBreakStart(nextAssignee._id, now);
      const transferNote = `[10-Min SLA Auto-Reassign] ${fromUserName} did not contact or update status within ${LEAD_SLA_MINUTES} minutes. Reassigned to ${nextAssignee.name}.`;

      const assignUpdateSet: Record<string, any> = {
        assignedTo: nextAssignee._id,
        status: LeadStatus.ASSIGNED,
        statusUpdatedAt: now,
        slaAssignedAt: now,
        slaDeadlineAt: nextDeadline,
        slaStatus: 'pending',
      };
      if (nextRepOnBreak) {
        assignUpdateSet.slaBreakPausedAt = now;
        assignUpdateSet.slaRemainingMsOnBreak = LEAD_SLA_MS;
      }

      const updatedLead = await this.leadModel.findByIdAndUpdate(
        lead._id,
        {
          $set: assignUpdateSet,
          ...(nextRepOnBreak ? {} : { $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' } }),
          $addToSet: {
            slaVisitedUserIds: { $each: [...(fromUserId ? [fromUserId] : []), nextAssignee._id] },
          },
          $push: {
            slaTransferHistory: {
              _id: new Types.ObjectId(),
              fromUserId: fromUserId || nextAssignee._id,
              fromUserName,
              toUserId: nextAssignee._id,
              toUserName: nextAssignee.name,
              assignedAt: lead.slaAssignedAt || (lead as any).createdAt || now,
              missedAt: now,
              reason: `No contact or status update within ${LEAD_SLA_MINUTES} minutes`,
            },
            notes: {
              _id: new Types.ObjectId(),
              text: transferNote,
              createdAt: now,
            },
          },
        },
        { returnDocument: 'after' },
      );

      // 1. Alert Management Bot (@HIVERIFTCRMALERTBOT) + record immutable CRM activity
      const mgmtAlertText = [
        '⏱️ 10-MIN SLA BREACH — LEAD AUTO-REASSIGNED',
        '',
        `Lead Name: ${lead.name}`,
        `Lead ID: ${lead.leadId}`,
        `Phone: ${lead.phone || '-'} | Source: ${lead.source || '-'}`,
        `Missed By: ${fromUserName} (${LEAD_SLA_MINUTES} min mein contact / status update nahi kiya)`,
        `Reassigned To: ${nextAssignee.name}`,
        `Next 10-Min Deadline: ${formatIst(nextDeadline)}`,
        `Time: ${formatIst(now)}`,
      ].join('\n');

      const eventId = `sla_reassign_${lead._id}_${fromUserId || 'none'}_${now.getTime()}`;
      await this.crmActivity?.enqueueBroadcast(eventId, 'lead_sla_reassigned', mgmtAlertText);
      void this.crmActivity?.recordEvent({
        eventId,
        userId: fromUserId || undefined,
        userName: fromUserName,
        role: 'sales',
        eventType: 'lead_sla_reassigned',
        module: 'leads',
        entityType: 'lead',
        entityId: String(lead._id),
        leadId: lead.leadId,
        leadName: lead.name,
        leadSource: lead.source,
        previousValue: { assignedTo: fromUserId ? String(fromUserId) : null, assignedToName: fromUserName },
        newValue: { assignedTo: String(nextAssignee._id), assignedToName: nextAssignee.name },
        metadata: { phone: lead.phone, slaMinutes: LEAD_SLA_MINUTES },
        actionLabel: `10-min SLA missed by ${fromUserName}, reassigned to ${nextAssignee.name}`,
        skipTelegram: true,
      });

      // 2. Notify new Sales Rep via @hiveriftsalesbot DM + Admin CC + n8n WF-02 + In-App Notifications
      void this.salesTelegram?.enqueueAssignmentAlert({
        eventType: 'reassignment',
        leadObjectId: String(lead._id),
        leadName: lead.name,
        employeeId: nextAssignee._id,
        employeeName: nextAssignee.name,
        dedupeKey: eventId,
      });
      if (updatedLead) {
        void this.smartSalesAutomation?.emitAssignmentEventToN8n(updatedLead, String(nextAssignee._id), undefined, true);
        if (this.googleSyncService) {
          void this.googleSyncService
            .enqueueCrmLeadChange(updatedLead, 'update', {
              assignedTo: updatedLead.assignedTo,
              notes: transferNote,
            })
            .catch(() => {});
        }
        this.marketingSyncService?.enqueueSync(updatedLead);
      }
      try {
        await this.notificationsService.create({
          userId: String(nextAssignee._id),
          title: `⏱️ SLA Lead Reassigned: ${lead.name}`,
          message: `${fromUserName} missed 10-min SLA on ${lead.leadId} (${lead.phone}). Assigned to you — please contact within 10 mins.`,
          type: 'lead_assigned',
          module: 'leads',
          referenceId: String(lead._id),
        });
      } catch {}

      this.logger.warn(`10-Min SLA Breach: ${lead.leadId} moved from ${fromUserName} -> ${nextAssignee.name}`);
      return 'reassigned';
    }

    // No other eligible sales employee left — escalate once to Management Bot instead of looping forever
    const escalationNote = `[10-Min SLA Escalation] ${fromUserName} did not contact or update status within ${LEAD_SLA_MINUTES} minutes. All active sales reps have been tried; escalated to Admin.`;
    await this.leadModel.updateOne(
      { _id: lead._id },
      {
        $set: { slaStatus: 'escalated' },
        $push: {
          slaTransferHistory: {
            _id: new Types.ObjectId(),
            fromUserId: fromUserId || new Types.ObjectId(),
            fromUserName,
            toUserName: 'Escalated to Admin',
            assignedAt: lead.slaAssignedAt || (lead as any).createdAt || now,
            missedAt: now,
            reason: `All sales reps missed ${LEAD_SLA_MINUTES}-min SLA`,
          },
          notes: {
            _id: new Types.ObjectId(),
            text: escalationNote,
            createdAt: now,
          },
        },
      },
    );

    const priorMissed = Array.isArray(lead.slaTransferHistory)
      ? lead.slaTransferHistory.map((h: any) => h?.fromUserName).filter(Boolean)
      : [];
    const missedChain = [...priorMissed, fromUserName].join(' -> ');

    const escalationText = [
      '🚨 10-MIN SLA ESCALATION — DOOSRE EMPLOYEE NE BHI CONTACT NAHI KIYA',
      '',
      `Lead Name: ${lead.name}`,
      `Lead ID: ${lead.leadId}`,
      `Phone: ${lead.phone || '-'} | Source: ${lead.source || '-'}`,
      `Missed By (Current): ${fromUserName} (${LEAD_SLA_MINUTES} min mein contact / status update nahi kiya)`,
      `Missed Chain: ${missedChain}`,
      'Action Required: Naye assigned employee ne bhi 10 min mein contact/status update nahi kiya — Admin action zaroori hai.',
      `Time: ${formatIst(now)}`,
    ].join('\n');

    const escEventId = `sla_escalate_${lead._id}_${now.getTime()}`;
    await this.crmActivity?.enqueueBroadcast(escEventId, 'lead_sla_reassigned', escalationText);
    try {
      const admins = await this.userModel
        .find({ role: { $in: ['admin', 'management', 'super_admin', 'superadmin'] }, isActive: true })
        .select('_id')
        .lean();
      for (const adm of admins) {
        await this.notificationsService.create({
          userId: String(adm._id),
          title: `🚨 10-Min SLA Escalation: ${lead.name}`,
          message: `${fromUserName} ne bhi ${lead.leadId} (${lead.phone}) par 10 min mein contact/status update nahi kiya. Chain: ${missedChain}`,
          type: 'lead_assigned',
          module: 'leads',
          referenceId: String(lead._id),
        });
      }
    } catch {}
    void this.crmActivity?.recordEvent({
      eventId: escEventId,
      userId: fromUserId || undefined,
      userName: fromUserName,
      role: 'sales',
      eventType: 'lead_sla_reassigned',
      module: 'leads',
      entityType: 'lead',
      entityId: String(lead._id),
      leadId: lead.leadId,
      leadName: lead.name,
      leadSource: lead.source,
      previousValue: { assignedToName: fromUserName },
      newValue: { assignedToName: 'Escalated to Admin' },
      actionLabel: `10-min SLA escalated after ${fromUserName}`,
      skipTelegram: true,
    });

    this.logger.warn(`10-Min SLA Escalated: ${lead.leadId} (all active sales reps visited)`);
    return 'escalated';
  }

  /**
   * Next-Day Leave / Not-Checked-In Redistribution:
   * During active shift (Mon-Sat, >= 10:00 AM IST & < 06:30 PM IST, non-holiday):
   * If a sales employee is on Approved Leave / Individual Holiday OR has NOT checked in yet today,
   * and at least 1 other sales employee IS actively checked in (not checked out & not on leave),
   * divides that unavailable employee's recent (last 3 days) fresh uncontacted ('new'/'assigned')
   * leads evenly across the active checked-in sales team.
   */
  async redistributeUnavailableEmployeeLeads(referenceNow: Date = new Date()): Promise<{ redistributed: number; skippedReason?: string }> {
    if (this.isRedistributingLeave) return { redistributed: 0 };
    this.isRedistributingLeave = true;

    let redistributed = 0;

    try {
      const istMins = this.getIstMinutes(referenceNow);
      if (istMins < LEAVE_REDISTRIBUTE_START_MINUTES || istMins >= SHIFT_END_MINUTES) {
        return { redistributed: 0, skippedReason: 'Outside redistribution window (10:00 AM - 06:30 PM IST)' };
      }

      const companyOff = await this.isCompanyOffDay(referenceNow);
      if (companyOff.off) {
        return { redistributed: 0, skippedReason: companyOff.reason };
      }

      const salesReps = await this.userModel
        .find({ role: UserRole.SALES, isActive: { $ne: false } })
        .select('_id name email')
        .sort({ createdAt: 1, _id: 1 })
        .lean();
      if (salesReps.length < 2) {
        return { redistributed: 0, skippedReason: 'Less than 2 active sales reps' };
      }

      const { dayStart, dayEnd } = this.getIstDayWindow(referenceNow);
      const todayAtts = await this.attendanceModel
        .find({
          employee: { $in: salesReps.map((u) => u._id) },
          date: { $gte: dayStart, $lte: dayEnd },
        })
        .select('employee checkIn checkOut')
        .lean();
      const attByEmp = new Map<string, any>();
      for (const a of todayAtts) {
        attByEmp.set(String(a.employee), a);
      }

      const unavailableReps: Array<{ _id: Types.ObjectId; name: string; reason: string }> = [];
      const activeDutyReps: Array<{ _id: Types.ObjectId; name: string }> = [];

      for (const rep of salesReps) {
        const repIdStr = String(rep._id);
        const onLeave = await this.isEmployeeOnOffOrLeave(rep._id, referenceNow);
        const att = attByEmp.get(repIdStr);
        const isCheckedInActive = Boolean(att?.checkIn && !att?.checkOut);
        const isCheckedOut = Boolean(att?.checkOut);

        if (onLeave) {
          unavailableReps.push({ _id: rep._id as Types.ObjectId, name: rep.name, reason: 'Approved Leave / Holiday' });
        } else if (!att?.checkIn && !isCheckedOut) {
          unavailableReps.push({ _id: rep._id as Types.ObjectId, name: rep.name, reason: 'Not Checked In Today' });
        } else if (isCheckedInActive) {
          activeDutyReps.push({ _id: rep._id as Types.ObjectId, name: rep.name });
        }
      }

      if (!unavailableReps.length || !activeDutyReps.length) {
        return { redistributed: 0, skippedReason: 'No unavailable reps with active checked-in replacements' };
      }

      const lookbackStart = new Date(referenceNow.getTime() - 3 * 24 * 60 * 60 * 1000);
      let rrIdx = 0;

      for (const unavail of unavailableReps) {
        // Only redistribute fresh uncontacted overnight/recent leads (assigned before today's shift or while rep is unavailable)
        const pendingLeads = await this.leadModel
          .find({
            assignedTo: unavail._id,
            status: { $in: [LeadStatus.NEW, LeadStatus.ASSIGNED] },
            isArchived: { $ne: true },
            createdAt: { $gte: lookbackStart },
            'followups.0': { $exists: false },
          })
          .sort({ createdAt: 1 })
          .limit(50)
          .lean();

        const movedSummary: Array<{ leadId: string; leadName: string; toName: string }> = [];

        for (const lead of pendingLeads as any[]) {
          // Skip if an employee already added a manual note (createdBy exists)
          const hasEmployeeNote = Array.isArray(lead.notes) && lead.notes.some((n: any) => Boolean(n?.createdBy));
          if (hasEmployeeNote) continue;

          const targetRep = activeDutyReps[rrIdx % activeDutyReps.length];
          rrIdx++;

          const nextDeadline = new Date(referenceNow.getTime() + LEAD_SLA_MS);
          const noteText = `[Auto-Redistribute] ${unavail.name} (${unavail.reason}) — lead reassigned to active rep ${targetRep.name}.`;

          const updatedLead = await this.leadModel.findOneAndUpdate(
            { _id: lead._id, assignedTo: unavail._id, status: { $in: [LeadStatus.NEW, LeadStatus.ASSIGNED] } },
            {
              $set: {
                assignedTo: targetRep._id,
                status: LeadStatus.ASSIGNED,
                statusUpdatedAt: referenceNow,
                slaAssignedAt: referenceNow,
                slaDeadlineAt: nextDeadline,
                slaStatus: 'pending',
              },
              $unset: { slaBreakPausedAt: '', slaRemainingMsOnBreak: '' },
              $addToSet: { slaVisitedUserIds: { $each: [unavail._id, targetRep._id] } },
              $push: {
                slaTransferHistory: {
                  _id: new Types.ObjectId(),
                  fromUserId: unavail._id,
                  fromUserName: unavail.name,
                  toUserId: targetRep._id,
                  toUserName: targetRep.name,
                  assignedAt: lead.createdAt || referenceNow,
                  missedAt: referenceNow,
                  reason: unavail.reason,
                },
                notes: {
                  _id: new Types.ObjectId(),
                  text: noteText,
                  createdAt: referenceNow,
                },
              },
            },
            { returnDocument: 'after' },
          );

          if (!updatedLead) continue;
          redistributed++;
          movedSummary.push({ leadId: lead.leadId, leadName: lead.name, toName: targetRep.name });

          const eventId = `leave_redistrib_${lead._id}_${referenceNow.getTime()}`;
          void this.salesTelegram?.enqueueAssignmentAlert({
            eventType: 'reassignment',
            leadObjectId: String(lead._id),
            leadName: lead.name,
            employeeId: targetRep._id,
            employeeName: targetRep.name,
            dedupeKey: eventId,
          });
          if (this.googleSyncService) {
            void this.googleSyncService.enqueueCrmLeadChange(updatedLead, 'update', { assignedTo: targetRep._id, notes: noteText }).catch(() => {});
          }
          this.marketingSyncService?.enqueueSync(updatedLead);
          try {
            await this.notificationsService.create({
              userId: String(targetRep._id),
              title: `Lead Assigned (${unavail.reason}): ${lead.name}`,
              message: `${unavail.name} (${unavail.reason}) ki uncontacted lead ${lead.leadId} (${lead.phone || '-'}) aapko assign ki gayi hai.`,
              type: 'lead_assigned',
              module: 'leads',
              referenceId: String(lead._id),
            });
          } catch {}
        }

        if (movedSummary.length > 0) {
          const lines = movedSummary.map((m) => `• ${m.leadName} (${m.leadId}) → ${m.toName}`);
          const mgmtText = [
            `📋 OVERNIGHT / LEAVE LEAD REDISTRIBUTION`,
            '',
            `Unavailable Rep: ${unavail.name} (${unavail.reason})`,
            `Total Redistributed: ${movedSummary.length} lead(s)`,
            '',
            ...lines.slice(0, 15),
            movedSummary.length > 15 ? `...and ${movedSummary.length - 15} more` : '',
            '',
            `Time: ${formatIst(referenceNow)}`,
          ].filter(Boolean).join('\n');
          const sumEventId = `leave_redistrib_sum_${unavail._id}_${this.getIstDateStr(referenceNow)}_${Date.now()}`;
          await this.crmActivity?.enqueueBroadcast(sumEventId, 'lead_sla_reassigned', mgmtText);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Leave redistribution sweep error: ${err?.message}`);
    } finally {
      this.isRedistributingLeave = false;
    }

    return { redistributed };
  }

  /**
   * Fires Follow-Up DUE alerts at the exact scheduled lead.nextFollowup date & time:
   * - Personal DM to assigned sales employee on @hiveriftsalesbot (with 6 status buttons)
   * - Alert to @HIVERIFTCRMALERTBOT
   * - In-App CRM Notifications for assigned employee + admins
   */
  async processDueFollowupReminders(referenceNow: Date = new Date()): Promise<{ processed: number; alerted: number }> {
    if (this.isProcessingFollowups) return { processed: 0, alerted: 0 };
    this.isProcessingFollowups = true;

    let processed = 0;
    let alerted = 0;

    try {
      // Match ReminderAlarmModal / getUpcomingReminders exact window: [now - 30 mins, now + 3 mins]
      const lookbackStart = new Date(referenceNow.getTime() - 30 * 60 * 1000);
      const lookaheadEnd = new Date(referenceNow.getTime() + 3 * 60 * 1000);
      const candidates = await this.leadModel
        .find({
          status: { $nin: [LeadStatus.WON, LeadStatus.LOST] },
          isArchived: { $ne: true },
          nextFollowup: { $gte: lookbackStart, $lte: lookaheadEnd },
          $expr: { $ne: ['$lastFollowupDueAlertFor', '$nextFollowup'] },
        })
        .select('_id leadId name phone status assignedTo createdBy nextFollowup lastReminderHandledAt')
        .sort({ nextFollowup: 1 })
        .limit(25)
        .lean();

      for (const item of candidates as any[]) {
        const dueDate = item.nextFollowup ? new Date(item.nextFollowup) : null;
        if (!dueDate || Number.isNaN(dueDate.getTime())) continue;
        // Skip if employee already logged a reminder outcome for this scheduled follow-up
        if (item.lastReminderHandledAt && new Date(item.lastReminderHandledAt).getTime() >= dueDate.getTime()) {
          continue;
        }

        // Atomic claim so repeated ticks never fire duplicate due alerts for the same nextFollowup timestamp
        const claimed = await this.leadModel
          .findOneAndUpdate(
            {
              _id: item._id,
              nextFollowup: dueDate,
              $expr: { $ne: ['$lastFollowupDueAlertFor', '$nextFollowup'] },
            },
            { $set: { lastFollowupDueAlertFor: dueDate } },
            { returnDocument: 'after' },
          )
          .lean();
        if (!claimed) continue;

        processed++;
        const dueMs = dueDate.getTime();
        const dueIst = formatIst(dueDate);
        const eventId = `followup_due_${claimed._id}_${dueMs}`;
        const targetEmployeeId = claimed.assignedTo || (claimed as any).createdBy;

        const assignee = targetEmployeeId
          ? await this.userModel.findById(targetEmployeeId).select('name email role').lean()
          : null;
        const assigneeName = assignee?.name || 'Unassigned';

        // 1. Personal Sales Bot DM (@hiveriftsalesbot) to the exact employee receiving the follow-up popup
        if (targetEmployeeId) {
          void this.salesTelegram?.enqueueFollowupDueAlert({
            leadObjectId: String(claimed._id),
            leadId: claimed.leadId,
            leadName: claimed.name,
            phone: claimed.phone,
            currentStatus: claimed.status,
            scheduledIst: dueIst,
            employeeId: targetEmployeeId,
            dedupeKey: eventId,
          });
        }

        // 2. HiveRift Alert Bot (@HIVERIFTCRMALERTBOT) + CRM Activity Log
        const mgmtText = [
          '⏰ FOLLOW-UP DUE ALERT',
          '',
          `Lead Name: ${claimed.name}`,
          `Lead ID: ${claimed.leadId}`,
          `Phone: ${claimed.phone || '-'}`,
          `Assigned Employee: ${assigneeName}`,
          `Scheduled Date & Time: ${dueIst}`,
          `Current Status: ${claimed.status}`,
        ].join('\n');

        await this.crmActivity?.enqueueBroadcast(eventId, 'followup_due', mgmtText);
        void this.crmActivity?.recordEvent({
          eventId,
          userId: claimed.assignedTo || undefined,
          userName: assigneeName,
          role: assignee?.role || 'sales',
          eventType: 'followup_due',
          module: 'leads',
          entityType: 'lead',
          entityId: String(claimed._id),
          leadId: claimed.leadId,
          leadName: claimed.name,
          leadSource: claimed.source,
          newValue: { nextFollowup: dueIst, status: claimed.status },
          actionLabel: `Follow-up due for ${claimed.name} (${dueIst})`,
          skipTelegram: true,
        });

        // 3. In-App CRM Notifications (assigned employee + admins)
        try {
          if (claimed.assignedTo) {
            await this.notificationsService.create({
              userId: String(claimed.assignedTo),
              title: `⏰ Follow-Up Due Now: ${claimed.name}`,
              message: `Scheduled follow-up for ${claimed.leadId} (${claimed.phone || '-'}) is due at ${dueIst}.`,
              type: 'lead',
              module: 'leads',
              referenceId: String(claimed._id),
            });
          }
          const admins = await this.userModel
            .find({ role: { $in: ['admin', 'management', 'super_admin', 'superadmin'] }, isActive: true })
            .select('_id')
            .lean();
          for (const adm of admins) {
            if (claimed.assignedTo && String(adm._id) === String(claimed.assignedTo)) continue;
            await this.notificationsService.create({
              userId: String(adm._id),
              title: `⏰ Follow-Up Due: ${claimed.name}`,
              message: `${assigneeName}'s scheduled follow-up for ${claimed.leadId} (${claimed.phone || '-'}) is due at ${dueIst}.`,
              type: 'lead',
              module: 'leads',
              referenceId: String(claimed._id),
            });
          }
        } catch {}

        alerted++;
      }
    } catch (err: any) {
      this.logger.warn(`Due follow-up reminder sweep error: ${err?.message}`);
    } finally {
      this.isProcessingFollowups = false;
    }

    return { processed, alerted };
  }
}
