import { Injectable, NotFoundException, ConflictException, BadRequestException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Attendance, AttendanceDocument } from './schemas/attendance.schema';
import { Setting, SettingDocument } from '../settings/schemas/setting.schema';
import { User, UserDocument } from '../users/schemas/user.schema';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Returns minutes from midnight in India Standard Time (Asia/Kolkata)
 */
function getISTMinutes(date: Date): number {
  try {
    const istString = date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
    const istDate = new Date(istString);
    return istDate.getHours() * 60 + istDate.getMinutes();
  } catch {
    // Fallback: UTC + 5:30 (330 minutes)
    const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
    return (utcMinutes + 330) % 1440;
  }
}

/**
 * Parses any date input into a normalized Date object
 */
function parseISTDate(dateInput?: Date | string | number): Date {
  if (!dateInput) return new Date();
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    const [y, m, d] = dateInput.trim().split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d - 1, 18, 30, 0, 0));
  }
  return new Date(dateInput);
}

/**
 * Returns Start of IST day (00:00:00.000 Asia/Kolkata)
 */
function getStartOfISTDay(dateInput?: Date | string | number): Date {
  const d = parseISTDate(dateInput);
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(d);
    const year = Number(parts.find(p => p.type === 'year')?.value);
    const month = Number(parts.find(p => p.type === 'month')?.value);
    const day = Number(parts.find(p => p.type === 'day')?.value);
    return new Date(Date.UTC(year, month - 1, day - 1, 18, 30, 0, 0));
  } catch {
    const date = new Date(d);
    date.setUTCHours(0, 0, 0, 0);
    return date;
  }
}

/**
 * Returns End of IST day (23:59:59.999 Asia/Kolkata)
 */
function getEndOfISTDay(dateInput?: Date | string | number): Date {
  const start = getStartOfISTDay(dateInput);
  return new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
}

/**
 * Calculates 06:30 PM IST (18:30 Asia/Kolkata) on the date.
 * 18.5 hours after start of IST day.
 */
function getShiftEndIST(dateInput: Date | string | number): Date {
  const start = getStartOfISTDay(dateInput);
  return new Date(start.getTime() + (18 * 60 + 30) * 60 * 1000);
}

/**
 * Creates a Date object for a specific target Date at hours:minutes IST.
 * IST is UTC+5:30 (330 minutes ahead of UTC).
 */
function createISTDate(baseDateInput: Date | string, hours: number, minutes: number): Date {
  const d = new Date(baseDateInput);
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(d);
    const year = Number(parts.find(p => p.type === 'year')?.value);
    const month = Number(parts.find(p => p.type === 'month')?.value);
    const day = Number(parts.find(p => p.type === 'day')?.value);

    const istTotalMins = hours * 60 + minutes;
    const utcTotalMins = istTotalMins - 330;

    let utcH = Math.floor(utcTotalMins / 60);
    let utcM = utcTotalMins % 60;
    let dayOffset = 0;

    if (utcM < 0) {
      utcM += 60;
      utcH -= 1;
    }
    if (utcH < 0) {
      utcH += 24;
      dayOffset = -1;
    }

    return new Date(Date.UTC(year, month - 1, day + dayOffset, utcH, utcM, 0, 0));
  } catch {
    const date = new Date(d);
    date.setUTCHours(hours - 5, minutes - 30, 0, 0);
    return date;
  }
}

@Injectable()
export class AttendanceService implements OnModuleInit {
  constructor(
    @InjectModel(Attendance.name) private attendanceModel: Model<AttendanceDocument>,
    @InjectModel(Setting.name) private settingModel: Model<SettingDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    private readonly notificationsService: NotificationsService,
  ) {}

  private async getSettingDoc(): Promise<SettingDocument> {
    let settings = await this.settingModel.findOne();
    if (!settings) {
      settings = await this.settingModel.create({
        companyName: 'HiveRift Softwares Pvt. Ltd.',
        companyHolidays: [],
      });
    }
    return settings;
  }

  onModuleInit() {
    this.autoCheckoutExpiredShifts();
    this.autoMarkAbsentExpiredShifts();
    setInterval(() => {
      this.autoCheckoutExpiredShifts();
      this.autoMarkAbsentExpiredShifts();
    }, 60000); // Auto check-out & Auto-absent scanner runs every 60 seconds
  }

  /**
   * Auto Check-Out at 06:30 PM (18:30 IST):
   * Automatically completes shift at 06:30 PM for any employee who checked in but hasn't checked out by 06:30 PM.
   */
  async autoCheckoutExpiredShifts(): Promise<void> {
    try {
      const now = new Date();
      // Only process records from the last 2 days (today + yesterday) to avoid touching old records
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
      const activeAttendances = await this.attendanceModel.find({
        checkOut: { $exists: false },
        checkIn: { $exists: true, $gte: twoDaysAgo },
      });

      for (const attendance of activeAttendances) {
        if (!attendance.checkIn) continue;

        const checkInDate = new Date(attendance.checkIn);
        const cutoffShiftEnd = getShiftEndIST(checkInDate);

        if (now.getTime() >= cutoffShiftEnd.getTime()) {
          const autoCheckOutTime = cutoffShiftEnd.getTime() > checkInDate.getTime() ? cutoffShiftEnd : checkInDate;

          // Auto-end active break if employee was on break
          if (attendance.activeBreak && attendance.activeBreak.startTime) {
            const breakStart = new Date(attendance.activeBreak.startTime);
            const breakEnd = breakStart < autoCheckOutTime ? autoCheckOutTime : breakStart;
            const durationMinutes = Math.max(1, Math.round((breakEnd.getTime() - breakStart.getTime()) / (1000 * 60)));
            if (!attendance.breaks) attendance.breaks = [];
            attendance.breaks.push({
              type: attendance.activeBreak.type,
              startTime: attendance.activeBreak.startTime,
              endTime: breakEnd,
              durationMinutes,
            });
            attendance.totalBreakMinutes = attendance.breaks.reduce((sum, b) => sum + (b.durationMinutes || 0), 0);
            attendance.activeBreak = undefined;
          }

          // Calculate working hours up to 06:30 PM
          const grossHours = (autoCheckOutTime.getTime() - checkInDate.getTime()) / (1000 * 60 * 60);
          const totalBreakHours = (attendance.totalBreakMinutes || 0) / 60;
          const netHours = Math.max(0, grossHours - totalBreakHours);

          attendance.checkOut = autoCheckOutTime;
          attendance.workingHours = Math.round(netHours * 100) / 100;

          if (attendance.workingHours < 4.5 && attendance.status === 'present') {
            attendance.status = 'half_day';
          }

          if (!attendance.notes?.includes('Auto checked out')) {
            attendance.notes = `${attendance.notes || 'Shift: 09:30 AM - 06:30 PM'} (Auto checked out at 06:30 PM)`;
          }

          await attendance.save();
        }
      }
    } catch (err) {
      console.error('Error in autoCheckoutExpiredShifts:', err);
    }
  }

  /**
   * Auto Mark Absent at 06:30 PM (18:30 IST):
   * Automatically marks 'absent' for any active employee who has not checked in by 06:30 PM IST.
   * Skips Sundays.
   */
  async autoMarkAbsentExpiredShifts(): Promise<void> {
    try {
      const now = new Date();
      const startOfToday = getStartOfISTDay(now);
      const endOfToday = getEndOfISTDay(now);
      const cutoffShiftEnd = getShiftEndIST(now);

      // Skips Sundays (in IST)
      const istDayString = now.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' });
      if (istDayString === 'Sun') {
        return; // Skip Sunday
      }

      // Skips Company-wide Holidays (in IST)
      const todayISTStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
      const settings = await this.getSettingDoc();
      const allHolidays: any[] = settings?.companyHolidays || [];

      const isCompanyHoliday = allHolidays.some(h => h.dateStr === todayISTStr && h.scope === 'all');
      if (isCompanyHoliday) {
        return; // Skip Company Holiday
      }

      // Only run auto-absent scanner if current time has reached or passed 06:30 PM IST
      if (now.getTime() < cutoffShiftEnd.getTime()) {
        await this.attendanceModel.deleteMany({
          date: { $gte: startOfToday, $lte: endOfToday },
          status: 'absent',
          checkIn: { $exists: false },
        });
        return;
      }

      // Find all active employees (excluding Super Admin/head)
      const activeEmployees = await this.userModel.find({
        isActive: { $ne: false },
        role: { $nin: ['admin', 'super_admin', 'superadmin'] },
        email: { $ne: 'hiverift@gmail.com' },
      }).select('_id name email role');

      for (const employee of activeEmployees) {
        // Skip if today is an individual holiday for this employee
        const empIdStr = employee._id.toString();
        const isIndivHoliday = allHolidays.some(
          h =>
            h.dateStr === todayISTStr &&
            h.scope === 'individual' &&
            (h.employee?._id?.toString() === empIdStr || h.employeeId?.toString() === empIdStr),
        );
        if (isIndivHoliday) continue;

        // Check if attendance record exists for today (in IST range, by date field)
        const existingByDate = await this.attendanceModel.findOne({
          employee: employee._id,
          date: { $gte: startOfToday, $lte: endOfToday },
        });

        // Also check if any checkIn exists today (fallback: in case date field has minor offset)
        const existingByCheckIn = await this.attendanceModel.findOne({
          employee: employee._id,
          checkIn: { $gte: startOfToday, $lte: endOfToday },
        });

        const existing = existingByDate || existingByCheckIn;

        if (!existing) {
          // Only create absent if no prior absent record exists for today
          const alreadyAbsent = await this.attendanceModel.findOne({
            employee: employee._id,
            date: { $gte: startOfToday, $lte: endOfToday },
            status: 'absent',
          });
          if (!alreadyAbsent) {
            // Create explicit Absent record for today
            await new this.attendanceModel({
              employee: employee._id,
              date: startOfToday,
              status: 'absent',
              workingHours: 0,
              notes: 'Auto-marked Absent (No check-in by 06:30 PM IST)',
            }).save();
          }
        }
      }
    } catch (err) {
      console.error('Error in autoMarkAbsentExpiredShifts:', err);
    }
  }

  /**
   * Check In:
   * - Office Timing: 09:30 AM to 06:30 PM (IST)
   * - On-Time cutoff: 09:30 AM IST (570 mins)
   * - Half-Day cutoff: 01:00 PM IST (780 mins)
   * - Rule: 1 Check-In per day. Once checked out, next check-in is only allowed next day.
   */
  async checkIn(userId: string, notes?: string): Promise<AttendanceDocument> {
    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);

    const existing = await this.attendanceModel.findOne({
      employee: new Types.ObjectId(userId),
      date: { $gte: startOfToday, $lte: endOfToday },
    });
    if (existing) {
      if (existing.checkOut) {
        throw new ConflictException('Shift already completed for today. Next check-in is available tomorrow.');
      }
      throw new ConflictException('Already checked in for today.');
    }

    const checkInTime = new Date();
    const istMinutes = getISTMinutes(checkInTime);
    const shiftStartMinutes = 9 * 60 + 30; // 09:30 AM (570 mins)
    const onePMMinutes = 13 * 60; // 01:00 PM (780 mins)

    let status = 'present';
    if (istMinutes > onePMMinutes) {
      status = 'half_day';
    } else if (istMinutes > shiftStartMinutes) {
      status = 'late';
    }

    return new this.attendanceModel({
      employee: new Types.ObjectId(userId),
      date: startOfToday,
      checkIn: checkInTime,
      status,
      notes: notes || `Shift: 09:30 AM - 06:30 PM`,
    }).save();
  }

  /**
   * Check Out:
   * - Office Timing: 09:30 AM to 06:30 PM
   * - Calculates total working hours
   * - If working hours < 4.5 hrs, mark as half_day
   * - Once checked out, shift is marked complete for today.
   */
  async checkOut(userId: string): Promise<AttendanceDocument> {
    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);

    const attendance = await this.attendanceModel.findOne({
      employee: new Types.ObjectId(userId),
      date: { $gte: startOfToday, $lte: endOfToday },
    });
    if (!attendance) throw new BadRequestException('Please check-in first before checking out');
    if (attendance.checkOut) {
      return attendance;
    }

    const checkOut = new Date();
    const checkInDate = new Date(attendance.checkIn);
    const cutoffShiftEnd = getShiftEndIST(checkInDate);

    // Auto-end active break if on break during checkout
    if (attendance.activeBreak && attendance.activeBreak.startTime) {
      const durationMinutes = Math.max(1, Math.round((checkOut.getTime() - new Date(attendance.activeBreak.startTime).getTime()) / (1000 * 60)));
      if (!attendance.breaks) attendance.breaks = [];
      attendance.breaks.push({
        type: attendance.activeBreak.type,
        startTime: attendance.activeBreak.startTime,
        endTime: checkOut,
        durationMinutes,
      });
      attendance.totalBreakMinutes = attendance.breaks.reduce((sum, b) => sum + (b.durationMinutes || 0), 0);
      attendance.activeBreak = undefined;
    }

    if (checkOut.getTime() > cutoffShiftEnd.getTime()) {
      // Worked past 06:30 PM - calculate overtime
      const extraMins = Math.round((checkOut.getTime() - cutoffShiftEnd.getTime()) / (1000 * 60));
      const extraH = Math.floor(extraMins / 60);
      const extraM = extraMins % 60;
      let extraStr = '';
      if (extraH > 0 && extraM > 0) extraStr = `${extraH}h ${extraM}m`;
      else if (extraH > 0) extraStr = `${extraH} hrs`;
      else extraStr = `${extraM} mins`;

      const formattedCheckOutTime = checkOut.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      attendance.overtime = `${extraStr} (${formattedCheckOutTime})`;
      attendance.overtimeMinutes = extraMins;

      // Cap regular checkOut at 06:30 PM
      attendance.checkOut = cutoffShiftEnd;
      const grossHours = (cutoffShiftEnd.getTime() - checkInDate.getTime()) / (1000 * 60 * 60);
      const totalBreakHours = (attendance.totalBreakMinutes || 0) / 60;
      attendance.workingHours = Math.round(Math.max(0, grossHours - totalBreakHours) * 100) / 100;
    } else {
      attendance.checkOut = checkOut;
      const grossHours = (checkOut.getTime() - checkInDate.getTime()) / (1000 * 60 * 60);
      const totalBreakHours = (attendance.totalBreakMinutes || 0) / 60;
      attendance.workingHours = Math.round(Math.max(0, grossHours - totalBreakHours) * 100) / 100;
    }

    // If worked less than 4.5 hours, mark as half-day
    if (attendance.workingHours < 4.5 && attendance.status === 'present') {
      attendance.status = 'half_day';
    }

    return attendance.save();
  }

  /**
   * Update Extra Time / Overtime manually for an attendance record
   */
  async updateOvertime(id: string, overtime: string, overtimeMinutes?: number): Promise<AttendanceDocument> {
    const attendance = await this.attendanceModel.findById(id);
    if (!attendance) throw new NotFoundException('Attendance record not found');

    attendance.overtime = overtime?.trim() || undefined;
    if (overtimeMinutes !== undefined) {
      attendance.overtimeMinutes = overtimeMinutes;
    }
    return attendance.save();
  }

  /**
   * Start Break:
   * Types: 'Tea Break' | 'Lunch Break' | 'Bio Break' | 'Training' | 'Huddle'
   */
  async startBreak(userId: string, breakType: string): Promise<AttendanceDocument> {
    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);

    const attendance = await this.attendanceModel.findOne({
      employee: new Types.ObjectId(userId),
      date: { $gte: startOfToday, $lte: endOfToday },
    });
    if (!attendance) throw new BadRequestException('Please check-in first before taking a break');
    if (attendance.checkOut) throw new ConflictException('Shift is already completed for today');
    if (attendance.activeBreak && attendance.activeBreak.startTime) {
      throw new ConflictException(`Already on ${attendance.activeBreak.type}. Please resume work first.`);
    }

    attendance.activeBreak = {
      type: breakType || 'Tea Break',
      startTime: new Date(),
    };

    const saved = await attendance.save();

    // 🔔 Notify Super Admin, Management, and HR
    try {
      const employee = await this.userModel.findById(userId).select('name role department');
      if (employee) {
        const recipients = await this.userModel.find({
          role: { $in: ['admin', 'management', 'hr'] },
          _id: { $ne: new Types.ObjectId(userId) },
        }).select('_id');

        const deptOrRole = employee.department || (employee.role ? employee.role.toUpperCase() : 'Staff');
        const timeStr = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

        for (const recipient of recipients) {
          await this.notificationsService.create({
            userId: recipient._id.toString(),
            title: `${employee.name} is on ${breakType}`,
            message: `${employee.name} (${deptOrRole}) has taken a ${breakType} at ${timeStr}.`,
            type: 'break',
            module: 'attendance',
            referenceId: saved._id.toString(),
          });
        }
      }
    } catch (notifErr) {
      console.error('Error sending break start notification:', notifErr);
    }

    return saved;
  }

  /**
   * End Break / Resume Work:
   * Calculates duration in minutes and adds to breaks history & totalBreakMinutes
   */
  async endBreak(userId: string): Promise<AttendanceDocument> {
    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);

    const attendance = await this.attendanceModel.findOne({
      employee: new Types.ObjectId(userId),
      date: { $gte: startOfToday, $lte: endOfToday },
    });
    if (!attendance) throw new BadRequestException('Please check-in first before ending a break');
    if (!attendance.activeBreak || !attendance.activeBreak.startTime) {
      throw new ConflictException('No active break found to end');
    }

    const durationMinutes = Math.max(1, Math.round((now.getTime() - new Date(attendance.activeBreak.startTime).getTime()) / (1000 * 60)));
    const endedBreakType = attendance.activeBreak.type || 'Break';

    if (!attendance.breaks) {
      attendance.breaks = [];
    }

    attendance.breaks.push({
      type: endedBreakType,
      startTime: attendance.activeBreak.startTime,
      endTime: now,
      durationMinutes,
    });

    attendance.totalBreakMinutes = attendance.breaks.reduce((sum, b) => sum + (b.durationMinutes || 0), 0);
    attendance.activeBreak = undefined;

    const saved = await attendance.save();

    // 🔔 Notify Super Admin, Management, and HR
    try {
      const employee = await this.userModel.findById(userId).select('name role department');
      if (employee) {
        const recipients = await this.userModel.find({
          role: { $in: ['admin', 'management', 'hr'] },
          _id: { $ne: new Types.ObjectId(userId) },
        }).select('_id');

        const deptOrRole = employee.department || (employee.role ? employee.role.toUpperCase() : 'Staff');

        for (const recipient of recipients) {
          await this.notificationsService.create({
            userId: recipient._id.toString(),
            title: `${employee.name} Resumed Work (${endedBreakType})`,
            message: `${employee.name} (${deptOrRole}) ended ${endedBreakType} after ${durationMinutes} mins. Total break today: ${saved.totalBreakMinutes}m.`,
            type: 'break',
            module: 'attendance',
            referenceId: saved._id.toString(),
          });
        }
      }
    } catch (notifErr) {
      console.error('Error sending break end notification:', notifErr);
    }

    return saved;
  }

  async resetToday(userId: string): Promise<void> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    await this.attendanceModel.deleteMany({ employee: new Types.ObjectId(userId), date: today });
  }

  async remove(id: string): Promise<void> {
    if (Types.ObjectId.isValid(id)) {
      await this.attendanceModel.findByIdAndDelete(id);
    }
  }

  async resetRecord(id: string, employeeId?: string, dateStr?: string): Promise<void> {
    if (Types.ObjectId.isValid(id)) {
      await this.attendanceModel.findByIdAndDelete(id);
    }

    if (id.startsWith('virtual_')) {
      const parts = id.split('_');
      const userId = parts[2];
      const dateMs = parts[3] ? Number(parts[3]) : Date.now();
      const recDate = new Date(dateMs);
      recDate.setHours(0, 0, 0, 0);
      if (userId && Types.ObjectId.isValid(userId)) {
        await this.attendanceModel.deleteMany({
          employee: new Types.ObjectId(userId),
          date: recDate,
        });
      }
    } else if (employeeId && dateStr && Types.ObjectId.isValid(employeeId)) {
      const recDate = new Date(dateStr);
      recDate.setHours(0, 0, 0, 0);
      await this.attendanceModel.deleteMany({
        employee: new Types.ObjectId(employeeId),
        date: recDate,
      });
    }
  }

  /**
   * Edit Check-In / Check-Out time & status (HR / Super Admin override)
   */
  async editAttendance(
    id: string,
    updateDto: {
      checkInTime?: string;
      checkOutTime?: string;
      status?: string;
      notes?: string;
      employeeId?: string;
      userId?: string;
      date?: string;
      totalBreakMinutes?: number;
      clearActiveBreak?: boolean;
    },
  ): Promise<AttendanceDocument> {
    let attendance: AttendanceDocument | null = null;
    if (Types.ObjectId.isValid(id)) {
      attendance = await this.attendanceModel.findById(id);
    }

    const empId = updateDto.employeeId || updateDto.userId;

    // Use IST-aware date range for finding records (matches how records are stored)
    const targetDateStart = updateDto.date ? getStartOfISTDay(updateDto.date) : null;
    const targetDateEnd = updateDto.date ? getEndOfISTDay(updateDto.date) : null;

    if (!attendance && empId && targetDateStart && Types.ObjectId.isValid(empId)) {
      attendance = await this.attendanceModel.findOne({
        employee: new Types.ObjectId(empId),
        date: { $gte: targetDateStart, $lte: targetDateEnd },
      });
    }

    if (!attendance && id.startsWith('virtual_')) {
      const parts = id.split('_');
      const userId = parts[2];
      const dateMs = parts[3] ? Number(parts[3]) : Date.now();
      // Use IST-aware start-of-day for the date from virtual ID
      const recDateStart = getStartOfISTDay(new Date(dateMs));
      const recDateEnd = getEndOfISTDay(new Date(dateMs));

      if (userId && Types.ObjectId.isValid(userId)) {
        attendance = await this.attendanceModel.findOne({
          employee: new Types.ObjectId(userId),
          date: { $gte: recDateStart, $lte: recDateEnd },
        });

        if (!attendance) {
          attendance = new this.attendanceModel({
            employee: new Types.ObjectId(userId),
            date: recDateStart,
            status: 'present',
            workingHours: 0,
            notes: 'Manually created by HR/Admin override',
          });
        }
      }
    }

    if (!attendance && empId && Types.ObjectId.isValid(empId)) {
      const recDateStart = targetDateStart || getStartOfISTDay(new Date());
      attendance = new this.attendanceModel({
        employee: new Types.ObjectId(empId),
        date: recDateStart,
        status: 'present',
        workingHours: 0,
        notes: 'Manually created by HR/Admin override',
      });
    }

    if (!attendance) throw new NotFoundException('Attendance record not found');

    const parseTime = (str?: string) => {
      if (!str || !str.trim()) return null;
      const s = str.trim();
      const isPM = /pm/i.test(s);
      const isAM = /am/i.test(s);
      const match = s.match(/(\d{1,2}):(\d{2})/);
      if (!match) return null;
      let h = parseInt(match[1], 10);
      const m = parseInt(match[2], 10);
      if (isPM && h < 12) h += 12;
      if (isAM && h === 12) h = 0;
      if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
      return { hours: h, minutes: m };
    };

    if (updateDto.checkInTime) {
      const parsed = parseTime(updateDto.checkInTime);
      if (parsed) {
        const baseDate = attendance.date || attendance.checkIn || new Date();
        const newCheckIn = createISTDate(baseDate, parsed.hours, parsed.minutes);
        attendance.checkIn = newCheckIn;

        if (!updateDto.status || updateDto.status === 'auto') {
          const istMinutes = getISTMinutes(newCheckIn);
          if (istMinutes <= 570) {
            attendance.status = 'present';
          } else if (istMinutes >= 780) {
            attendance.status = 'half_day';
          } else {
            attendance.status = 'late';
          }
        }
      }
    }

    if (updateDto.checkOutTime) {
      const parsed = parseTime(updateDto.checkOutTime);
      if (parsed) {
        const baseDate = attendance.date || attendance.checkOut || attendance.checkIn || new Date();
        const newCheckOut = createISTDate(baseDate, parsed.hours, parsed.minutes);
        attendance.checkOut = newCheckOut;
      }
    }

    if (attendance.checkIn && attendance.checkOut) {
      if (new Date(attendance.checkOut).getTime() < new Date(attendance.checkIn).getTime()) {
        throw new BadRequestException(
          'Check-Out time cannot be earlier than Check-In time. Please verify AM/PM.',
        );
      }
    }

    // Admin Break / Lunch duration fix & active stuck break cleanup
    if (updateDto.clearActiveBreak && attendance.activeBreak?.startTime) {
      if (updateDto.totalBreakMinutes === undefined) {
        const endRef = attendance.checkOut ? new Date(attendance.checkOut) : new Date();
        const startRef = new Date(attendance.activeBreak.startTime);
        const addedMins = Math.max(0, Math.round((endRef.getTime() - startRef.getTime()) / (1000 * 60)));
        if (!attendance.breaks) attendance.breaks = [];
        attendance.breaks.push({
          type: attendance.activeBreak.type || 'Lunch Break',
          startTime: attendance.activeBreak.startTime,
          endTime: endRef,
          durationMinutes: addedMins,
        });
        attendance.totalBreakMinutes = attendance.breaks.reduce(
          (sum, b) => sum + (b.durationMinutes || 0),
          0,
        );
      }
      attendance.activeBreak = undefined;
    }

    if (updateDto.totalBreakMinutes !== undefined && updateDto.totalBreakMinutes !== null && String(updateDto.totalBreakMinutes) !== '') {
      const parsedBreak = Number(updateDto.totalBreakMinutes);
      if (Number.isNaN(parsedBreak) || parsedBreak < 0) {
        throw new BadRequestException('Break / Lunch duration must be a non-negative number of minutes');
      }
      const cleanMins = Math.round(parsedBreak);
      attendance.totalBreakMinutes = cleanMins;
      // Clear active break if admin manually set fixed break total
      if (attendance.activeBreak) {
        attendance.activeBreak = undefined;
      }
      // Keep breaks array reconciled so later breaks in the same day sum from the adjusted baseline
      if (cleanMins === 0) {
        attendance.breaks = [];
      } else {
        const existingSum = (attendance.breaks || []).reduce(
          (sum, b) => sum + (b.durationMinutes || 0),
          0,
        );
        if (existingSum !== cleanMins) {
          const refStart = attendance.checkIn ? new Date(attendance.checkIn) : new Date();
          attendance.breaks = [
            {
              type: 'Lunch / Break (Fixed by Admin)',
              startTime: refStart,
              endTime: new Date(refStart.getTime() + cleanMins * 60 * 1000),
              durationMinutes: cleanMins,
            },
          ];
        }
      }
    }

    if (attendance.checkIn && attendance.checkOut) {
      const grossHours = (new Date(attendance.checkOut).getTime() - new Date(attendance.checkIn).getTime()) / (1000 * 60 * 60);
      const totalBreakHours = (attendance.totalBreakMinutes || 0) / 60;
      attendance.workingHours = Math.round(Math.max(0, grossHours - totalBreakHours) * 100) / 100;

      if (!updateDto.status || updateDto.status === 'auto') {
        const istMinutes = getISTMinutes(new Date(attendance.checkIn));
        if (attendance.workingHours < 4.5 || istMinutes >= 780) {
          attendance.status = 'half_day';
        } else if (istMinutes <= 570) {
          attendance.status = 'present';
        } else {
          attendance.status = 'late';
        }
      }
    }

    if (updateDto.status && updateDto.status !== 'auto') {
      attendance.status = updateDto.status;
    }

    if (!attendance.notes?.includes('(Adjusted by HR/Admin)')) {
      attendance.notes = `${attendance.notes || ''} (Adjusted by HR/Admin)`.trim();
    }

    return attendance.save();
  }

  async findAll(query: any, user: any): Promise<{ attendances: any[]; total: number }> {
    await this.autoCheckoutExpiredShifts();
    await this.autoMarkAbsentExpiredShifts();
    const { employee, status, startDate, endDate, date, page = 1, limit = 100 } = query;
    const filter: any = {};

    // Regular Employees see ONLY their own attendance
    const userRole = (user?.role || '').toLowerCase().trim();
    const isManagementOrHR = ['admin', 'management', 'hr', 'super_admin', 'superadmin', 'sub_admin'].includes(userRole);
    if (!isManagementOrHR) {
      const uId = user?._id ? user._id.toString() : user?.id;
      if (uId) {
        filter.employee = new Types.ObjectId(uId);
      }
    } else if (employee) {
      filter.employee = new Types.ObjectId(employee);
    }

    if (status && status !== 'all') filter.status = status;

    if (date) {
      const startD = getStartOfISTDay(date);
      const endD = getEndOfISTDay(date);
      filter.date = { $gte: startD, $lte: endD };
    } else if (startDate || endDate) {
      filter.date = {};
      if (startDate) {
        filter.date.$gte = getStartOfISTDay(startDate);
      }
      if (endDate) {
        filter.date.$lte = getEndOfISTDay(endDate);
      }
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [rawAttendances, total] = await Promise.all([
      this.attendanceModel
        .find(filter)
        .populate('employee', 'name email role department designation')
        .skip(skip)
        .limit(Number(limit))
        .sort({ date: -1, checkIn: -1 }),
      this.attendanceModel.countDocuments(filter),
    ]);

    // Enhance with Late calculation (09:30 AM IST cutoff) and live hours
    const attendances = rawAttendances.map(a => {
      const obj: any = a.toObject();
      if (obj.checkIn) {
        const checkInDate = new Date(obj.checkIn);
        const istMinutes = getISTMinutes(checkInDate);
        const shiftStartMinutes = 9 * 60 + 30; // 09:30 AM IST (570 mins)

        // If HR/Admin manually adjusted this record, NEVER auto-override their status
        const isManuallyAdjusted = !!(
          obj.notes?.includes('Adjusted by HR/Admin') ||
          obj.notes?.includes('Manually created by HR/Admin')
        );

        if (istMinutes > shiftStartMinutes) {
          const diffMinutes = istMinutes - shiftStartMinutes;
          const hours = Math.floor(diffMinutes / 60);
          const mins = diffMinutes % 60;
          obj.lateDuration = hours > 0 ? `${hours}h ${mins}m late` : `${mins}m late`;

          if (isManuallyAdjusted) {
            // Respect admin's manual override — do not change status
            obj.isLate = (obj.status === 'late');
          } else {
            // Auto-fix: only override if status was erroneously set to 'present'
            obj.isLate = true;
            if (obj.status === 'present') {
              obj.status = istMinutes >= (13 * 60) ? 'half_day' : 'late';
            }
          }
        } else {
          obj.lateDuration = 'On Time';
          obj.isLate = false;
          // Don't override if admin manually set half_day even with on-time checkIn
        }

        // half_day is never "late" — it's its own status
        if (obj.status === 'half_day') {
          obj.isLate = false;
        }

        // Live calculation if still checked in
        if (!obj.checkOut) {
          const now = new Date();
          const currentHours = (now.getTime() - checkInDate.getTime()) / (1000 * 60 * 60);
          obj.workingHours = Math.round(currentHours * 100) / 100;
        }
      }
      return obj;
    });

    // When filtering by a specific date, include unrecorded active staff as Absent / Pending
    if (date && !employee) {
      const targetStart = getStartOfISTDay(date);
      const targetEnd = getEndOfISTDay(date);
      const targetShiftEnd = getShiftEndIST(date);
      const now = new Date();

      const isPastDay = targetEnd.getTime() < now.getTime();
      const isTodayAndPastShiftEnd = (now.getTime() >= targetStart.getTime() && now.getTime() <= targetEnd.getTime() && now.getTime() >= targetShiftEnd.getTime());
      const isPastOrCutoff = isPastDay || isTodayAndPastShiftEnd;

      const userFilter: any = {
        isActive: { $ne: false },
        role: { $nin: ['admin', 'super_admin', 'superadmin'] },
        email: { $ne: 'hiverift@gmail.com' },
      };
      if (!isManagementOrHR) {
        const uId = user?._id ? user._id.toString() : user?.id;
        if (uId) userFilter._id = new Types.ObjectId(uId);
      }

      const activeUsers = await this.userModel.find(userFilter).select('name email role department designation');
      const existingUserIds = new Set(attendances.map(a => a.employee?._id?.toString() || a.employee?.id?.toString() || a.employee?.toString()));

      const targetDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(targetStart);
      const settings = await this.getSettingDoc();
      const dayHolidays = (settings?.companyHolidays || []).filter((h: any) => h.dateStr === targetDateStr);
      const allStaffHoliday = dayHolidays.find((h: any) => h.scope === 'all');

      for (const u of activeUsers) {
        if (!existingUserIds.has(u._id.toString())) {
          const uIdStr = u._id.toString();
          const indivHoliday = dayHolidays.find(
            (h: any) =>
              h.scope === 'individual' &&
              (h.employee?._id?.toString() === uIdStr || h.employeeId?.toString() === uIdStr),
          );
          const isDayHoliday = !!(allStaffHoliday || indivHoliday);
          const holidayTitle = allStaffHoliday?.title || indivHoliday?.title || 'Company Holiday';

          const virtualStatus = isDayHoliday ? 'holiday' : (isPastOrCutoff ? 'absent' : 'pending');
          if (!status || status === 'all' || status === virtualStatus) {
            attendances.push({
              _id: `virtual_${virtualStatus}_${u._id}_${targetStart.getTime()}`,
              employee: u.toObject(),
              date: targetStart,
              checkIn: null,
              checkOut: null,
              workingHours: 0,
              status: virtualStatus,
              notes: isDayHoliday ? `Holiday: ${holidayTitle}` : (isPastOrCutoff ? 'No Check-In Recorded (Absent)' : 'Not Checked In Yet'),
              totalBreakMinutes: 0,
              breaks: [],
            });
          }
        }
      }
    }

    return { attendances, total: attendances.length };
  }

  async getMyAttendance(userId: string): Promise<AttendanceDocument | null> {
    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);
    return this.attendanceModel.findOne({
      employee: new Types.ObjectId(userId),
      date: { $gte: startOfToday, $lte: endOfToday },
    });
  }

  async getTodaySummary(): Promise<any> {
    await this.autoMarkAbsentExpiredShifts();

    const now = new Date();
    const startOfToday = getStartOfISTDay(now);
    const endOfToday = getEndOfISTDay(now);
    const cutoffShiftEnd = getShiftEndIST(now);

    const attendances = await this.attendanceModel.find({
      date: { $gte: startOfToday, $lte: endOfToday },
    });
    const activeUserCount = await this.userModel.countDocuments({
      isActive: { $ne: false },
      role: { $nin: ['admin', 'super_admin', 'superadmin'] },
      email: { $ne: 'hiverift@gmail.com' },
    });

    const present = attendances.filter((a) => a.status === 'present').length;
    const late = attendances.filter((a) => a.status === 'late').length;
    const halfDay = attendances.filter((a) => a.status === 'half_day').length;
    const leave = attendances.filter((a) => a.status === 'leave').length;
    const wfh = attendances.filter((a) => a.status === 'wfh').length;
    const recordedAbsent = attendances.filter((a) => a.status === 'absent').length;

    const checkedInTotal = present + late + halfDay + wfh;
    const unrecorded = Math.max(0, activeUserCount - (checkedInTotal + leave + recordedAbsent));

    const isPastShiftEnd = now.getTime() >= cutoffShiftEnd.getTime();

    const pending = isPastShiftEnd ? 0 : unrecorded;
    const totalAbsent = isPastShiftEnd ? (recordedAbsent + unrecorded) : recordedAbsent;

    return {
      total: activeUserCount || attendances.length,
      present,
      late,
      halfDay,
      pending,
      absent: totalAbsent,
      leave,
      wfh,
    };
  }

  async getMonthlyReport(year: number, month: number, employeeId?: string): Promise<any[]> {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);

    const match: any = {
      date: { $gte: startDate, $lte: endDate },
    };

    if (employeeId) {
      match.employee = new Types.ObjectId(employeeId);
    }

    const report = await this.attendanceModel.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$employee',
          totalDays: { $sum: 1 },
          presentDays: { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
          lateDays: { $sum: { $cond: [{ $eq: ['$status', 'late'] }, 1, 0] } },
          halfDays: { $sum: { $cond: [{ $eq: ['$status', 'half_day'] }, 1, 0] } },
          absentDays: { $sum: { $cond: [{ $eq: ['$status', 'absent'] }, 1, 0] } },
          leaveDays: { $sum: { $cond: [{ $eq: ['$status', 'leave'] }, 1, 0] } },
          totalWorkingHours: { $sum: '$workingHours' },
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'employeeDetails',
        },
      },
      { $unwind: '$employeeDetails' },
      {
        $project: {
          employeeId: '$_id',
          name: '$employeeDetails.name',
          email: '$employeeDetails.email',
          role: '$employeeDetails.role',
          department: '$employeeDetails.department',
          totalDays: 1,
          presentDays: 1,
          lateDays: 1,
          halfDays: 1,
          absentDays: 1,
          leaveDays: 1,
          totalWorkingHours: { $round: ['$totalWorkingHours', 2] },
          avgWorkingHours: {
            $cond: [
              { $gt: ['$totalDays', 0] },
              { $round: [{ $divide: ['$totalWorkingHours', '$totalDays'] }, 2] },
              0,
            ],
          },
        },
      },
      { $sort: { name: 1 } },
    ]);

    return report;
  }

  async createHoliday(
    dto: { title: string; startDate: string; endDate?: string; scope?: string; employeeId?: string; notes?: string },
    user: any,
  ): Promise<any> {
    if (!dto.title || !dto.title.trim()) {
      throw new BadRequestException('Holiday title is required');
    }
    if (!dto.startDate || !/^\d{4}-\d{2}-\d{2}$/.test(dto.startDate.trim())) {
      throw new BadRequestException('Valid start date (YYYY-MM-DD) is required');
    }

    const start = new Date(dto.startDate.trim());
    const end = dto.endDate && /^\d{4}-\d{2}-\d{2}$/.test(dto.endDate.trim()) ? new Date(dto.endDate.trim()) : start;

    if (end < start) {
      throw new BadRequestException('End date cannot be earlier than start date');
    }

    let targetEmployee: any = null;
    if (dto.scope === 'individual' && dto.employeeId && Types.ObjectId.isValid(dto.employeeId)) {
      const emp = await this.userModel.findById(dto.employeeId).select('name email role department designation');
      if (emp) {
        targetEmployee = {
          _id: emp._id.toString(),
          name: emp.name,
          email: emp.email,
          role: emp.role,
          department: (emp as any).department,
        };
      }
    }

    const settings = await this.getSettingDoc();
    const existingHolidays: any[] = settings.companyHolidays || [];
    const newItems: any[] = [];
    const cur = new Date(start);

    while (cur <= end) {
      const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(cur);
      const istStart = getStartOfISTDay(cur);
      const istEnd = getEndOfISTDay(cur);

      const alreadyExists = existingHolidays.some((h) => {
        if (h.dateStr !== dateStr) return false;
        if (dto.scope === 'all' && h.scope === 'all') return true;
        if (
          dto.scope === 'individual' &&
          h.scope === 'individual' &&
          (h.employee?._id?.toString() === dto.employeeId || h.employeeId?.toString() === dto.employeeId)
        ) {
          return true;
        }
        return false;
      });

      if (!alreadyExists) {
        const item = {
          _id: new Types.ObjectId().toString(),
          title: dto.title.trim(),
          date: istStart,
          dateStr,
          scope: dto.scope || 'all',
          employee: targetEmployee,
          employeeId: dto.scope === 'individual' && dto.employeeId ? dto.employeeId : undefined,
          createdBy: {
            _id: user?._id ? user._id.toString() : user?.id,
            name: user?.name || 'Admin',
            email: user?.email,
          },
          notes: dto.notes || '',
          createdAt: new Date(),
        };
        newItems.push(item);
        existingHolidays.push(item);
      }

      // Clean up any pure absent records (no check-in) for this date in attendances
      if (dto.scope === 'all') {
        await this.attendanceModel.deleteMany({
          date: { $gte: istStart, $lte: istEnd },
          status: 'absent',
          checkIn: { $exists: false },
        });
      } else if (dto.employeeId && Types.ObjectId.isValid(dto.employeeId)) {
        await this.attendanceModel.deleteMany({
          employee: new Types.ObjectId(dto.employeeId),
          date: { $gte: istStart, $lte: istEnd },
          status: 'absent',
          checkIn: { $exists: false },
        });
      }

      cur.setDate(cur.getDate() + 1);
    }

    if (newItems.length > 0) {
      await this.settingModel.updateOne(
        { _id: settings._id },
        { $push: { companyHolidays: { $each: newItems } } },
      );
    }

    return { count: newItems.length, holidays: newItems };
  }

  async getHolidays(year?: number, month?: number, employeeId?: string): Promise<any[]> {
    const settings = await this.getSettingDoc();
    let holidays: any[] = settings.companyHolidays || [];

    if (year && month) {
      const pad = (n: number) => String(n).padStart(2, '0');
      const prefix = `${year}-${pad(month)}`;
      holidays = holidays.filter((h) => h.dateStr && h.dateStr.startsWith(prefix));
    } else if (year) {
      holidays = holidays.filter((h) => h.dateStr && h.dateStr.startsWith(String(year)));
    }

    if (employeeId && Types.ObjectId.isValid(employeeId)) {
      holidays = holidays.filter(
        (h) =>
          h.scope === 'all' ||
          (h.scope === 'individual' &&
            (h.employee?._id?.toString() === employeeId || h.employeeId?.toString() === employeeId)),
      );
    }

    // Return sorted by dateStr ascending
    return holidays.sort((a, b) => (a.dateStr || '').localeCompare(b.dateStr || ''));
  }

  async deleteHoliday(id: string): Promise<void> {
    if (!id) {
      throw new BadRequestException('Holiday ID is required');
    }
    const settings = await this.getSettingDoc();
    const existing = (settings.companyHolidays || []).find((h: any) => h._id?.toString() === id.toString());
    if (!existing) {
      throw new NotFoundException('Holiday not found');
    }

    await this.settingModel.updateOne(
      { _id: settings._id },
      { $pull: { companyHolidays: { _id: id } } },
    );
  }
}
