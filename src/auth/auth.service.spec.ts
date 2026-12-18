import { BadRequestException } from '@nestjs/common';
import { AuthService } from './auth.service';

describe('AuthService updateProfile', () => {
  it('updates allowed profile fields and rejects invalid avatar data URLs', async () => {
    const updateMock = jest.fn().mockImplementation(async (_id, payload) => ({
      _id: '507f1f77bcf86cd799439011',
      role: 'admin',
      ...payload,
    }));

    const service = new AuthService(
      { update: updateMock, findOne: jest.fn() } as any,
      {} as any,
      { get: jest.fn() } as any,
    );

    const updated = await service.updateProfile('507f1f77bcf86cd799439011', {
      name: '  Samunder Yadav  ',
      email: 'ADMIN@HIVERIFT.COM ',
      designation: 'Founder & CEO',
      avatar: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    });

    expect(updateMock).toHaveBeenCalledWith('507f1f77bcf86cd799439011', {
      name: 'Samunder Yadav',
      email: 'admin@hiverift.com',
      designation: 'Founder & CEO',
      avatar: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
    });
    expect(updated.role).toBe('admin');

    await expect(
      service.updateProfile('507f1f77bcf86cd799439011', {
        avatar: 'data:text/html;base64,PHNjcmlwdD4=',
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
