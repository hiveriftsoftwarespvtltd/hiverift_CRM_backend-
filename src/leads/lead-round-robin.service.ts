import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument, UserRole } from '../users/schemas/user.schema';
import { LeadRoundRobin, LeadRoundRobinDocument } from './schemas/lead-round-robin.schema';
import { Attendance, AttendanceDocument } from '../attendance/schemas/attendance.schema';
import { Setting, SettingDocument } from '../settings/schemas/setting.schema';

export interface RoundRobinAssignee {
  _id: Types.ObjectId;
  name: string;
  email?: string;
}

const SHIFT_START_MINUTES = 9 * 60 + 30; // 09:30 AM IST (570)
const SHIFT_END_MINUTES = 18 * 60 + 30;  // 06:30 PM IST (1110)

/**
 * Distributes automatically ingested leads evenly across active sales employees
 * in strict round-robin order using an atomic MongoDB counter.
 *
 * During active shift hours (Mon-Sat, 09:30 AM - 06:30 PM IST, non-company-holiday),
 * prefers sales employees who are currently checked in and have NOT checked out yet.
 * Falls back to full active sales rotation outside shift hours, on Sundays/holidays,
 * or if no sales employee is currently checked in.
 */
@Injectable()
export class LeadRoundRobinService {
  private readonly logger = new Logger(LeadRoundRobinService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(LeadRoundRobin.name)
    private readonly roundRobinModel: Model<LeadRoundRobinDocument>,
    @Optional() @InjectModel(Attendance.name)
    private readonly attendanceModel?: Model<AttendanceDocument>,
    @Optional() @InjectModel(Setting.name)
    private readonly settingModel?: Model<SettingDocument>,
  ) {}

  private getIstMinutes(date: Date = new Date()): number {
    try {
      const istStr = date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
      const d = new Date(istStr);
      return d.getHours() * 60 + d.getMinutes();
    } catch {
      return (date.getUTCHours() * 60 + date.getUTCMinutes() + 330) % 1440;
    }
  }

  private getIstDayWindow(date: Date = new Date()): { dateStr: string; dayStart: Date; dayEnd: Date } {
    const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
    return {
      dateStr,
      dayStart: new Date(`${dateStr}T00:00:00.000+05:30`),
      dayEnd: new Date(`${dateStr}T23:59:59.999+05:30`),
    };
  }

  /**
   * Filters candidate sales employees to those currently checked in (and NOT checked out)
   * ONLY during active shift hours on non-holiday working days.
   * If none match (e.g. off-shift, Sunday, Holiday, or everyone checked out), returns candidates unchanged.
   */
  private async filterToActiveShiftCheckedIn<T extends { _id: any }>(
    candidates: T[],
    now: Date = new Date(),
  ): Promise<T[]> {
    if (!candidates.length || !this.attendanceModel) return candidates;

    // 1. Skip redirect outside 09:30 AM - 06:30 PM IST
    const istMins = this.getIstMinutes(now);
    if (istMins < SHIFT_START_MINUTES || istMins >= SHIFT_END_MINUTES) {
      return candidates;
    }

    // 2. Skip redirect on Sundays
    const istWeekday = now.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' });
    if (istWeekday === 'Sun') {
      return candidates;
    }

    // 3. Skip redirect on Company Holidays (scope === 'all')
    const { dateStr, dayStart, dayEnd } = this.getIstDayWindow(now);
    if (this.settingModel) {
      try {
        const settings = await this.settingModel.findOne().select('companyHolidays').lean();
        const holidays: any[] = settings?.companyHolidays || [];
        if (holidays.some((h) => h?.dateStr === dateStr && h?.scope === 'all')) {
          return candidates;
        }
      } catch {}
    }

    // 4. Keep only employees who have checked in today and have NOT checked out yet
    try {
      const candidateIds = candidates.map((u) => new Types.ObjectId(String(u._id)));
      const atts = await this.attendanceModel
        .find({
          employee: { $in: candidateIds },
          date: { $gte: dayStart, $lte: dayEnd },
        })
        .select('employee checkIn checkOut')
        .lean();

      const checkedInActiveIds = new Set<string>();
      for (const att of atts) {
        if (att.checkIn && !att.checkOut) {
          checkedInActiveIds.add(String(att.employee));
        }
      }

      const activeDutyReps = candidates.filter((u) => checkedInActiveIds.has(String(u._id)));
      // Only restrict to active duty reps when at least 1 rep is checked in & active
      return activeDutyReps.length > 0 ? activeDutyReps : candidates;
    } catch {
      return candidates;
    }
  }

  /**
   * Returns the next active sales employee in round-robin rotation,
   * optionally excluding employees who already missed this lead's SLA.
   */
  async getNextAssigneeExcluding(
    excludeUserIds: Array<string | Types.ObjectId> = [],
    referenceNow: Date = new Date(),
  ): Promise<RoundRobinAssignee | null> {
    const excludeSet = new Set(excludeUserIds.filter(Boolean).map((id) => String(id)));
    const allSales = await this.userModel
      .find({ role: UserRole.SALES, isActive: { $ne: false } })
      .select('_id name email')
      .sort({ createdAt: 1, _id: 1 })
      .lean()
      .exec();

    const nonExcluded = allSales.filter((u) => !excludeSet.has(String(u._id)));
    if (nonExcluded.length === 0) return null;

    const eligible = await this.filterToActiveShiftCheckedIn(nonExcluded, referenceNow);

    try {
      const state = await this.roundRobinModel
        .findOneAndUpdate(
          { key: 'default' },
          { $inc: { assignmentCount: 1 } },
          { upsert: true, returnDocument: 'after' },
        )
        .lean()
        .exec();
      const count = state?.assignmentCount || 1;
      const selected = eligible[(count - 1) % eligible.length];
      await this.roundRobinModel
        .updateOne({ key: 'default' }, { $set: { lastAssignedUserId: selected._id } })
        .exec();
      return {
        _id: selected._id as Types.ObjectId,
        name: selected.name,
        email: selected.email,
      };
    } catch {
      const fallback = eligible[0];
      return {
        _id: fallback._id as Types.ObjectId,
        name: fallback.name,
        email: fallback.email,
      };
    }
  }

  /**
   * Returns the next active sales employee in round-robin rotation,
   * or null if no active sales employees exist.
   */
  async getNextAssignee(referenceNow: Date = new Date()): Promise<RoundRobinAssignee | null> {
    const salesUsers = await this.userModel
      .find({ role: UserRole.SALES, isActive: { $ne: false } })
      .select('_id name email')
      .sort({ createdAt: 1, _id: 1 })
      .lean()
      .exec();

    if (!salesUsers || salesUsers.length === 0) {
      this.logger.warn('Round Robin: No active sales employees found. Lead will remain unassigned.');
      return null;
    }

    const pool = await this.filterToActiveShiftCheckedIn(salesUsers, referenceNow);

    try {
      const state = await this.roundRobinModel
        .findOneAndUpdate(
          { key: 'default' },
          { $inc: { assignmentCount: 1 } },
          { upsert: true, returnDocument: 'after' },
        )
        .lean()
        .exec();

      const count = state?.assignmentCount || 1;
      const index = (count - 1) % pool.length;
      const selected = pool[index];

      await this.roundRobinModel
        .updateOne({ key: 'default' }, { $set: { lastAssignedUserId: selected._id } })
        .exec();

      this.logger.log(
        `Round Robin (#${count}): Assigning lead to ${selected.name} (slot ${index + 1}/${pool.length})`,
      );

      return {
        _id: selected._id as Types.ObjectId,
        name: selected.name,
        email: selected.email,
      };
    } catch (err: any) {
      this.logger.error(`Round Robin counter error, falling back to first sales employee: ${err.message}`);
      const fallback = pool[0];
      return {
        _id: fallback._id as Types.ObjectId,
        name: fallback.name,
        email: fallback.email,
      };
    }
  }
}
