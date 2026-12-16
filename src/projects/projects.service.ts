import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Project, ProjectDocument, ProjectStatus } from './schemas/project.schema';
import { CreateProjectDto } from './dto/create-project.dto';

@Injectable()
export class ProjectsService {
  constructor(@InjectModel(Project.name) private projectModel: Model<ProjectDocument>) {}

  private async generateProjectId(): Promise<string> {
    const projects = await this.projectModel.find({}, { projectId: 1 }).lean();
    let maxNum = 0;
    for (const p of projects) {
      if (p.projectId) {
        const match = p.projectId.match(/PRJ-(\d+)/i);
        if (match) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxNum) {
            maxNum = num;
          }
        }
      }
    }
    let nextNum = maxNum + 1;
    while (await this.projectModel.findOne({ projectId: `PRJ-${String(nextNum).padStart(4, '0')}` })) {
      nextNum++;
    }
    return `PRJ-${String(nextNum).padStart(4, '0')}`;
  }

  async create(dto: CreateProjectDto, userId: string): Promise<ProjectDocument> {
    const projectId = await this.generateProjectId();
    const payload: any = {
      ...dto,
      projectId,
      assignedBy: new Types.ObjectId(userId),
    };
    if (dto.client) payload.client = new Types.ObjectId(dto.client);
    if (dto.assignedTo && Types.ObjectId.isValid(dto.assignedTo)) payload.assignedTo = new Types.ObjectId(dto.assignedTo);
    if (dto.leadRef && Types.ObjectId.isValid(dto.leadRef)) payload.leadRef = new Types.ObjectId(dto.leadRef);

    if (dto.assignedTeam && Array.isArray(dto.assignedTeam)) {
      payload.assignedTeam = dto.assignedTeam
        .filter((m: any) => m && (m.user || m._id) && Types.ObjectId.isValid(m.user || m._id))
        .map((m: any) => ({
          user: new Types.ObjectId(m.user || m._id),
          roleTask: m.roleTask ? String(m.roleTask).trim() : '',
        }));
      if (payload.assignedTeam.length > 0 && !payload.assignedTo) {
        payload.assignedTo = payload.assignedTeam[0].user;
      }
    }

    const project = new this.projectModel(payload);
    return project.save();
  }

  async findAll(query: any, user?: any): Promise<{ projects: ProjectDocument[]; total: number }> {
    const { search, status, department, assignedTo, client, page = 1, limit = 20 } = query;
    const conditions: any[] = [];

    const role = String(user?.role || '').toLowerCase().trim();
    const isDevHead = Boolean(user?.isDepartmentHead) && (user?.department === 'development' || role === 'development');
    const isAdmin = role === 'admin' || role === 'management' || role === 'super_admin' || isDevHead;

    if (!isAdmin) {
      const uId = user?._id ? user._id.toString() : user?.id ? user.id.toString() : user?.sub ? user.sub.toString() : '';
      const orClauses: any[] = [];
      if (uId && Types.ObjectId.isValid(uId)) {
        const uObjId = new Types.ObjectId(uId);
        orClauses.push(
          { assignedBy: uObjId },
          { assignedBy: uId },
          { assignedTo: uObjId },
          { assignedTo: uId },
          { 'assignedTeam.user': uObjId },
          { 'assignedTeam.user': uId },
        );
      }
      if (user?.department) {
        orClauses.push({ department: String(user.department).toLowerCase() });
      }
      if (orClauses.length > 0) {
        conditions.push({ $or: orClauses });
      } else {
        conditions.push({ _id: null });
      }
    }

    if (search) {
      conditions.push({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { projectId: { $regex: search, $options: 'i' } },
        ],
      });
    }

    if (status) conditions.push({ status });
    if (department) conditions.push({ department });
    if (assignedTo && Types.ObjectId.isValid(assignedTo)) conditions.push({ assignedTo: new Types.ObjectId(assignedTo) });
    if (client && Types.ObjectId.isValid(client)) conditions.push({ client: new Types.ObjectId(client) });

    const filter = conditions.length > 0 ? (conditions.length === 1 ? conditions[0] : { $and: conditions }) : {};

    const skip = (Number(page) - 1) * Number(limit);
    const [projects, total] = await Promise.all([
      this.projectModel
        .find(filter)
        .populate('client', 'name company phone email whatsapp address city')
        .populate('assignedTo', 'name email role department')
        .populate('assignedTeam.user', 'name email role department designation avatar')
        .populate('assignedBy', 'name email role')
        .skip(skip)
        .limit(Number(limit))
        .sort({ createdAt: -1 }),
      this.projectModel.countDocuments(filter),
    ]);
    return { projects, total };
  }

  async findOne(id: string, user?: any): Promise<ProjectDocument> {
    const project = await this.projectModel
      .findById(id)
      .populate('client', 'name company email phone whatsapp address city')
      .populate('assignedTo', 'name email role department')
      .populate('assignedTeam.user', 'name email role department designation avatar')
      .populate('assignedBy', 'name email')
      .populate('notes.createdBy', 'name');
    if (!project) throw new NotFoundException('Project not found');

    const role = String(user?.role || '').toLowerCase().trim();
    const isDevHead = Boolean(user?.isDepartmentHead) && (user?.department === 'development' || role === 'development');
    const isAdmin = role === 'admin' || role === 'management' || role === 'super_admin' || isDevHead;

    if (!isAdmin) {
      const uId = user?._id ? user._id.toString() : user?.id ? user.id.toString() : user?.sub ? user.sub.toString() : '';
      const assignedByStr = project.assignedBy?._id ? project.assignedBy._id.toString() : project.assignedBy?.toString();
      const assignedToStr = project.assignedTo?._id ? project.assignedTo._id.toString() : project.assignedTo?.toString();
      const isMember = project.assignedTeam?.some((m: any) => {
        const memberId = m.user?._id ? m.user._id.toString() : m.user?.toString();
        return memberId === uId;
      });
      const isDeptMember = user?.department && project?.department && String(user.department).toLowerCase() === String(project.department).toLowerCase();

      if (assignedByStr !== uId && assignedToStr !== uId && !isMember && !isDeptMember) {
        throw new NotFoundException('Project not found');
      }
    }

    return project;
  }

  async update(id: string, dto: any): Promise<ProjectDocument> {
    const payload: any = { ...dto };
    if (dto.assignedTo && Types.ObjectId.isValid(dto.assignedTo)) {
      payload.assignedTo = new Types.ObjectId(dto.assignedTo);
    }
    if (dto.assignedTeam && Array.isArray(dto.assignedTeam)) {
      payload.assignedTeam = dto.assignedTeam
        .filter((m: any) => m && (m.user || m._id) && Types.ObjectId.isValid(m.user || m._id))
        .map((m: any) => ({
          user: new Types.ObjectId(m.user || m._id),
          roleTask: m.roleTask ? String(m.roleTask).trim() : '',
        }));
      if (payload.assignedTeam.length > 0 && !payload.assignedTo) {
        payload.assignedTo = payload.assignedTeam[0].user;
      }
    }
    const project = await this.projectModel.findByIdAndUpdate(id, payload, { returnDocument: 'after' })
      .populate('client', 'name company phone email whatsapp address city')
      .populate('assignedTo', 'name email role department')
      .populate('assignedTeam.user', 'name email role department designation avatar')
      .populate('assignedBy', 'name email role');
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  async updateStatus(id: string, status: string): Promise<ProjectDocument> {
    const update: any = { status };
    if (status === ProjectStatus.COMPLETED) {
      update.completionDate = new Date();
      update.progress = 100;
    }
    const project = await this.projectModel.findByIdAndUpdate(id, update, { returnDocument: 'after' });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  async updateProgress(id: string, progress: number): Promise<ProjectDocument> {
    const update: any = { progress };
    if (progress === 100) {
      update.status = ProjectStatus.COMPLETED;
      update.completionDate = new Date();
    }
    const project = await this.projectModel.findByIdAndUpdate(id, update, { returnDocument: 'after' });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }

  async addNote(id: string, text: string, userId: string): Promise<ProjectDocument> {
    const project = await this.projectModel.findById(id);
    if (!project) throw new NotFoundException('Project not found');

    project.notes.push({
      _id: new Types.ObjectId(),
      text,
      createdBy: new Types.ObjectId(userId),
      createdAt: new Date(),
    } as any);

    return project.save();
  }

  async addAttachment(id: string, attachment: any, userId?: string): Promise<ProjectDocument> {
    const project = await this.projectModel.findById(id);
    if (!project) throw new NotFoundException('Project not found');

    const attachmentObj = {
      _id: new Types.ObjectId(),
      name: attachment.name || 'Document.pdf',
      url: attachment.url,
      fileType: attachment.fileType || 'application/pdf',
      size: attachment.size || 0,
      uploadedBy: userId ? new Types.ObjectId(userId) : undefined,
      uploadedAt: new Date(),
    };

    project.attachments = project.attachments || [];
    project.attachments.push(attachmentObj);
    await project.save();
    return this.findOne(id);
  }

  async removeAttachment(id: string, attachmentIndex: number): Promise<ProjectDocument> {
    const project = await this.projectModel.findById(id);
    if (!project) throw new NotFoundException('Project not found');

    if (project.attachments && project.attachments.length > attachmentIndex) {
      project.attachments.splice(attachmentIndex, 1);
      await project.save();
    }
    return this.findOne(id);
  }

  async remove(id: string): Promise<void> {
    const project = await this.projectModel.findByIdAndDelete(id);
    if (!project) throw new NotFoundException('Project not found');
  }

  async delete(id: string): Promise<void> {
    return this.remove(id);
  }

  async getStats(user?: any): Promise<any> {
    const role = String(user?.role || '').toLowerCase().trim();
    const isAdmin = role === 'admin' || role === 'management' || role === 'super_admin';
    const conditions: any[] = [];

    if (!isAdmin && user) {
      const uId = user._id ? user._id.toString() : user.id ? user.id.toString() : '';
      if (uId && Types.ObjectId.isValid(uId)) {
        const uObjId = new Types.ObjectId(uId);
        conditions.push({
          $or: [
            { assignedBy: uObjId },
            { assignedBy: uId },
            { assignedTo: uObjId },
            { assignedTo: uId },
          ],
        });
      }
    }

    const filter = conditions.length > 0 ? (conditions.length === 1 ? conditions[0] : { $and: conditions }) : {};

    const [total, byStatus, byDept] = await Promise.all([
      this.projectModel.countDocuments(filter),
      this.projectModel.aggregate([
        { $match: filter },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.projectModel.aggregate([
        { $match: filter },
        { $group: { _id: '$department', count: { $sum: 1 } } },
      ]),
    ]);
    return { total, byStatus, byDept };
  }
}
