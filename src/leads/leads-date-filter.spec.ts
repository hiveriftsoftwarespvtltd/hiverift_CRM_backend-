import { Types } from 'mongoose';
import { LeadsService } from './leads.service';

describe('LeadsService IST (+05:30) Date Filter Alignment', () => {
  it('queries createdAt using IST 00:00:00.000+05:30 to 23:59:59.999+05:30 boundaries', async () => {
    const capturedQueries: any[] = [];
    const chain: any = {
      populate: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      sort: jest.fn().mockResolvedValue([]),
    };
    const mockLeadModel: any = {
      find: jest.fn((q: any) => {
        capturedQueries.push(q);
        return chain;
      }),
      countDocuments: jest.fn().mockResolvedValue(0),
    };
    const noop: any = { find: jest.fn(), findOne: jest.fn() };
    const service = new LeadsService(
      mockLeadModel,
      noop,
      noop,
      noop,
      noop,
      { create: jest.fn() } as any,
      { getNextAssignee: jest.fn() } as any,
    );

    await service.findAll(
      { startDate: '2026-12-18', endDate: '2026-12-18' },
      { role: 'admin', _id: new Types.ObjectId() },
    );

    expect(capturedQueries).toHaveLength(1);
    const createdAt = capturedQueries[0].createdAt;
    expect(createdAt.$gte.toISOString()).toBe('2026-12-17T18:30:00.000Z'); // 18 Dec 00:00 IST
    expect(createdAt.$lte.toISOString()).toBe('2026-12-18T18:29:59.999Z'); // 18 Dec 23:59:59.999 IST
  });
});
