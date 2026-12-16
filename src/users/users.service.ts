import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserDocument } from './schemas/user.schema';
import { Task, TaskDocument } from '../tasks/schemas/task.schema';
import { Leave, LeaveDocument } from '../leaves/schemas/leave.schema';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import * as bcrypt from 'bcryptjs';

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Task.name) private taskModel: Model<TaskDocument>,
    @InjectModel(Leave.name) private leaveModel: Model<LeaveDocument>,
  ) { }

  async create(createUserDto: CreateUserDto): Promise<UserDocument> {
    const existing = await this.userModel.findOne({ email: createUserDto.email.toLowerCase().trim() });
    if (existing) {
      throw new BadRequestException('User with this email already exists');
    }
    const payload: any = { ...createUserDto };
    if (payload.reportingTo && Types.ObjectId.isValid(payload.reportingTo)) {
      payload.reportingTo = new Types.ObjectId(payload.reportingTo);
    } else {
      delete payload.reportingTo;
    }
    if (typeof payload.skills === 'string') {
      payload.skills = payload.skills.split(',').map((s: string) => s.trim()).filter(Boolean);
    }
    payload.dailyWorkingHours = Number(payload.dailyWorkingHours) || 8;
    const user = new this.userModel(payload);
    return user.save();
  }

  async findAll(query: any = {}): Promise<{ users: UserDocument[]; total: number }> {
    const { role, department, isActive, search, page = 1, limit = 100 } = query;
    const filter: any = {};

    if (role) filter.role = role;
    if (department) filter.department = department;
    if (isActive !== undefined) filter.isActive = isActive === 'true' || isActive === true;
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { designation: { $regex: search, $options: 'i' } },
        { employeeId: { $regex: search, $options: 'i' } },
      ];
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [users, total] = await Promise.all([
      this.userModel
        .find(filter)
        .populate('reportingTo', 'name email role designation isDepartmentHead')
        .select('-password -refreshToken')
        .skip(skip)
        .limit(Number(limit))
        .sort({ isDepartmentHead: -1, createdAt: -1 }),
      this.userModel.countDocuments(filter),
    ]);

    return { users, total };
  }

  async findOne(id: string): Promise<UserDocument> {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
    const user = await this.userModel
      .findById(id)
      .populate('reportingTo', 'name email role designation isDepartmentHead')
      .select('-password -refreshToken');
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.userModel
      .findOne({ email: email.toLowerCase().trim() })
      .select('+password +refreshToken');
  }

  async findByRefreshToken(id: string, refreshToken: string): Promise<UserDocument | null> {
    if (!id || !Types.ObjectId.isValid(id) || !refreshToken) return null;
    const user = await this.userModel.findById(id).select('+refreshToken');
    if (!user || !user.refreshToken) return null;
    const isMatch = await bcrypt.compare(refreshToken, user.refreshToken);
    return isMatch ? user : null;
  }

  async updateRefreshToken(id: string, refreshToken: string | null): Promise<void> {
    if (!id || !Types.ObjectId.isValid(id)) return;
    if (refreshToken) {
      const hashed = await bcrypt.hash(refreshToken, 10);
      await this.userModel.findByIdAndUpdate(id, { refreshToken: hashed });
    } else {
      await this.userModel.findByIdAndUpdate(id, { $unset: { refreshToken: 1 } });
    }
  }

  async update(id: string, updateUserDto: UpdateUserDto): Promise<UserDocument> {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
    const payload: any = { ...updateUserDto };
    delete payload.refreshToken;
    if (payload.email) {
      payload.email = payload.email.toLowerCase().trim();
      const existing = await this.userModel.findOne({
        email: payload.email,
        _id: { $ne: new Types.ObjectId(id) }
      });
      if (existing) {
        throw new BadRequestException('Another user already exists with this email');
      }
    }
    if (payload.password && typeof payload.password === 'string' && payload.password.trim().length >= 6) {
      payload.password = await bcrypt.hash(payload.password.trim(), 12);
    } else {
      delete payload.password;
    }
    if (payload.reportingTo !== undefined) {
      if (payload.reportingTo === '' || payload.reportingTo === null) {
        payload.reportingTo = null;
      } else if (Types.ObjectId.isValid(payload.reportingTo)) {
        payload.reportingTo = new Types.ObjectId(payload.reportingTo);
      } else {
        throw new BadRequestException('Invalid reportingTo user ID');
      }
    }
    if (typeof payload.skills === 'string') {
      payload.skills = payload.skills.split(',').map((s: string) => s.trim()).filter(Boolean);
    }
    if (payload.dailyWorkingHours !== undefined) {
      payload.dailyWorkingHours = Number(payload.dailyWorkingHours) || 8;
    }
    if (payload.isActive === false) {
      // Auto-unassign non-completed tasks when employee is deactivated so workload auto-recalculates
      await this.taskModel.updateMany(
        { assignedTo: new Types.ObjectId(id), status: { $nin: ['DONE', 'COMPLETED', 'CANCELLED'] } },
        { $unset: { assignedTo: 1 } },
      );
    }
    const updateQuery: Record<string, any> = payload.isActive === false
      ? { $set: payload, $unset: { refreshToken: 1 } }
      : payload;
    const user = await this.userModel
      .findByIdAndUpdate(id, updateQuery, { returnDocument: 'after' })
      .populate('reportingTo', 'name email role designation isDepartmentHead')
      .select('-password -refreshToken');
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async resetPassword(id: string, newPass: string): Promise<{ success: boolean; message: string }> {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
    if (!newPass || typeof newPass !== 'string' || newPass.trim().length < 6) {
      throw new BadRequestException('Password must be at least 6 characters');
    }
    const hashed = await bcrypt.hash(newPass.trim(), 12);
    const user = await this.userModel.findByIdAndUpdate(id, { password: hashed }, { returnDocument: 'after' });
    if (!user) throw new NotFoundException('User not found');
    return { success: true, message: `Password for ${user.name} (${user.email}) updated successfully` };
  }

  async remove(id: string): Promise<void> {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid user ID');
    // 1. Unassign non-completed tasks so company-wide capacity auto-recalculates immediately
    await this.taskModel.updateMany(
      { assignedTo: new Types.ObjectId(id), status: { $nin: ['DONE', 'COMPLETED', 'CANCELLED'] } },
      { $unset: { assignedTo: 1 } },
    );
    // 2. Clean up leaves for deleted employee
    await this.leaveModel.deleteMany({ employee: new Types.ObjectId(id) });
    // 3. Remove user record
    const res = await this.userModel.findByIdAndDelete(id);
    if (!res) throw new NotFoundException('User not found');
  }
}
