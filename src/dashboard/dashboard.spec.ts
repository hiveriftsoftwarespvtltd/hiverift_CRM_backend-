import { DashboardService } from './dashboard.service';

describe('DashboardService Attendance IST Day Bounds', () => {
  const buildService = (attendanceDocs: any[] = [], statusAgg: any[] = []) => {
    const emptyFindChain: any = {
      populate: jest.fn(() => emptyFindChain),
      sort: jest.fn(() => emptyFindChain),
      limit: jest.fn(() => emptyFindChain),
      select: jest.fn(() => Promise.resolve([])),
      lean: jest.fn(() => Promise.resolve([])),
      then: (resolve: any) => Promise.resolve([]).then(resolve),
    };

    const mockModel: any = {
      countDocuments: jest.fn().mockResolvedValue(8),
      aggregate: jest.fn().mockResolvedValue([]),
      find: jest.fn(() => emptyFindChain),
    };

    const mockAttendanceModel: any = {
      aggregate: jest.fn().mockResolvedValue(statusAgg),
      find: jest.fn(() => ({
        populate: jest.fn().mockReturnThis(),
        sort: jest.fn().mockResolvedValue(attendanceDocs),
      })),
    };

    const service = new DashboardService(
      mockModel, // lead
      mockModel, // project
      mockModel, // payment
      mockModel, // renewal
      mockAttendanceModel, // attendance
      mockModel, // user
      mockModel, // leave
      mockModel, // auditLog
      mockModel, // task
      mockModel, // quotation
    );

    return { service, mockAttendanceModel };
  };

  it('matches Attendance saved at IST midnight (18:30:00Z) via range query in getAdminDashboard', async () => {
    const { service, mockAttendanceModel } = buildService([], [
      { _id: 'present', count: 3 },
      { _id: 'late', count: 2 },
      { _id: 'wfh', count: 1 },
      { _id: 'absent', count: 1 },
      { _id: 'leave', count: 1 },
    ]);

    const res = await service.getAdminDashboard('7d');

    expect(res.team.presentToday).toBe(6); // present + late + wfh (excludes absent & leave)
    expect(res.team.onTimeToday).toBe(4); // present + wfh
    expect(res.team.lateToday).toBe(2);

    const matchStage = mockAttendanceModel.aggregate.mock.calls[0][0][0].$match;
    expect(matchStage.date).toBeDefined();
    expect(matchStage.date.$gte).toBeInstanceOf(Date);
    expect(matchStage.date.$lte).toBeInstanceOf(Date);
    // Range span should be full 24h IST day ending at 18:29:59.999Z
    expect(matchStage.date.$lte.getTime() - matchStage.date.$gte.getTime()).toBe(24 * 60 * 60 * 1000 - 1);
  });

  it('uses IST range query in getHRDashboard as well', async () => {
    const { service, mockAttendanceModel } = buildService([
      { status: 'present' },
      { status: 'wfh' },
      { status: 'late' },
      { status: 'absent' },
    ]);

    const res = await service.getHRDashboard();

    expect(res.presentToday).toBe(3);
    expect(res.onTimeToday).toBe(2);
    expect(res.lateToday).toBe(1);
    const findQuery = mockAttendanceModel.find.mock.calls[0][0];
    expect(findQuery.date.$gte).toBeInstanceOf(Date);
    expect(findQuery.date.$lte).toBeInstanceOf(Date);
  });
});
