import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';

describe('Attendance Admin Lunch / Break Fix', () => {
  const buildServiceWithRecord = (doc: any) => {
    const attendanceRecord = {
      ...doc,
      save: jest.fn(async () => attendanceRecord),
    };
    const mockAttendanceModel: any = {
      findById: jest.fn().mockResolvedValue(attendanceRecord),
      findOne: jest.fn().mockResolvedValue(null),
    };
    const noopModel: any = {};
    const mockNotifications: any = { create: jest.fn() };
    const service = new AttendanceService(mockAttendanceModel, noopModel, noopModel, mockNotifications);
    return { service, attendanceRecord };
  };

  it('recalculates workingHours and restores half_day -> present when admin reduces 300m lunch to 30m', async () => {
    const recId = new Types.ObjectId().toString();
    const istDate = new Date('2026-12-02T18:30:00.000Z'); // 2026-12-03 IST
    const { service, attendanceRecord } = buildServiceWithRecord({
      _id: recId,
      employee: new Types.ObjectId(),
      date: istDate,
      checkIn: new Date('2026-12-03T04:05:00.000Z'), // 09:35 AM IST
      checkOut: new Date('2026-12-03T13:30:00.000Z'), // 07:00 PM IST
      totalBreakMinutes: 300,
      breaks: [{ type: 'Lunch Break', durationMinutes: 300 }],
      activeBreak: { type: 'Lunch Break', startTime: new Date('2026-12-03T08:00:00.000Z') },
      workingHours: 4.41,
      status: 'half_day',
    });

    const updated = await service.editAttendance(recId, {
      checkInTime: '09:25 AM',
      checkOutTime: '06:30 PM',
      totalBreakMinutes: 30,
      clearActiveBreak: true,
      status: 'auto',
    });

    expect(updated.totalBreakMinutes).toBe(30);
    expect(updated.activeBreak).toBeUndefined();
    expect(updated.breaks).toHaveLength(1);
    expect(updated.breaks[0].durationMinutes).toBe(30);
    // 09:25 AM to 06:30 PM = 9h 05m (9.0833h) - 0.5h = 8.58 hrs
    expect(updated.workingHours).toBe(8.58);
    expect(updated.status).toBe('present');
    expect(attendanceRecord.save).toHaveBeenCalledTimes(1);
  });

  it('marks check-in after 09:30 AM IST (e.g. 09:35 AM) as late under the 09:30 AM - 06:30 PM shift', async () => {
    const recId = new Types.ObjectId().toString();
    const istDate = new Date('2026-12-02T18:30:00.000Z'); // 2026-12-03 IST
    const { service } = buildServiceWithRecord({
      _id: recId,
      employee: new Types.ObjectId(),
      date: istDate,
      totalBreakMinutes: 30,
      breaks: [],
    });

    const updated = await service.editAttendance(recId, {
      checkInTime: '09:35 AM',
      checkOutTime: '06:30 PM',
      totalBreakMinutes: 30,
      status: 'auto',
    });

    expect(updated.status).toBe('late');
  });

  it('rejects checkOut earlier than checkIn (AM/PM mismatch safety)', async () => {
    const recId = new Types.ObjectId().toString();
    const { service } = buildServiceWithRecord({
      _id: recId,
      date: new Date('2026-12-03T18:30:00.000Z'), // 2026-12-04 IST
      totalBreakMinutes: 149,
      breaks: [],
    });

    await expect(
      service.editAttendance(recId, {
        checkInTime: '09:31 PM',
        checkOutTime: '06:33 PM',
        totalBreakMinutes: 30,
        status: 'present',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('allows only admin/super_admin roles to edit Lunch / Break duration on controller', async () => {
    const mockService: any = { editAttendance: jest.fn().mockResolvedValue({ ok: true }) };
    const controller = new AttendanceController(mockService);

    await expect(
      controller.editAttendance('123', { totalBreakMinutes: 30 }, { role: 'hr' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      controller.editAttendance('123', { clearActiveBreak: true }, { role: 'management' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      controller.editAttendance('123', { totalBreakMinutes: 30 }, { role: 'admin' }),
    ).resolves.toEqual({ message: 'Attendance updated successfully', data: { ok: true } });
    expect(mockService.editAttendance).toHaveBeenCalledWith('123', { totalBreakMinutes: 30 });
  });
});
