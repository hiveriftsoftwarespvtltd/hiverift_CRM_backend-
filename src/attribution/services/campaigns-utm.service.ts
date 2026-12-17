import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  MarketingCampaign,
  MarketingCampaignDocument,
  RegistryCampaignStatus,
} from '../schemas/marketing-campaign.schema';
import {
  CampaignSpendLog,
  CampaignSpendLogDocument,
} from '../schemas/campaign-spend-log.schema';
import {
  BulkImportSpendDto,
  CreateMarketingCampaignDto,
  CreateSpendLogDto,
  UpdateMarketingCampaignDto,
} from '../dto/campaign-registry.dto';
import { BuildUtmUrlDto } from '../dto/utm-validate.dto';
import { ChannelClassifierService } from './channel-classifier.service';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';

@Injectable()
export class CampaignsUtmService {
  constructor(
    @InjectModel(MarketingCampaign.name)
    private readonly campaignModel: Model<MarketingCampaignDocument>,
    @InjectModel(CampaignSpendLog.name)
    private readonly spendModel: Model<CampaignSpendLogDocument>,
    private readonly classifier: ChannelClassifierService,
  ) {}

  private async generateCampaignCode(): Promise<string> {
    const count = await this.campaignModel.countDocuments();
    let num = count + 1;
    while (
      await this.campaignModel.exists({
        campaignCode: `CMP-MKT-${String(num).padStart(4, '0')}`,
      })
    ) {
      num++;
    }
    return `CMP-MKT-${String(num).padStart(4, '0')}`;
  }

  buildUtmUrl(dto: BuildUtmUrlDto) {
    try {
      return this.classifier.buildAndValidateUtmUrl({
        websiteUrl: dto.websiteUrl,
        source: dto.source,
        medium: dto.medium,
        campaignName: dto.campaignName,
        campaignContent: dto.campaignContent,
        campaignTerm: dto.campaignTerm,
        campaignId: dto.campaignId,
      });
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'Invalid UTM parameters');
    }
  }

  async createCampaign(dto: CreateMarketingCampaignDto, user: any) {
    const built = this.buildUtmUrl({
      websiteUrl: dto.destinationUrl,
      source: dto.source,
      medium: dto.medium,
      campaignName: dto.campaignName,
      campaignContent: dto.content,
      campaignTerm: dto.term,
      campaignId: dto.campaignId,
    });

    const dup = await this.campaignModel
      .findOne({
        campaignName: built.normalized.campaign,
        source: built.normalized.source,
        medium: built.normalized.medium,
        content: built.normalized.content || null,
      })
      .lean();
    if (dup) {
      throw new ConflictException(
        `A campaign registry entry already exists for (${built.normalized.source} / ${built.normalized.medium} / ${built.normalized.campaign})`,
      );
    }

    const campaignCode = await this.generateCampaignCode();
    const userId = user?._id ? new Types.ObjectId(String(user._id)) : undefined;
    const ownerId =
      dto.owner && Types.ObjectId.isValid(dto.owner)
        ? new Types.ObjectId(dto.owner)
        : userId;

    const doc = await new this.campaignModel({
      campaignCode,
      campaignName: built.normalized.campaign,
      campaignId: built.normalized.utmId,
      canonicalChannel: dto.canonicalChannel || built.normalized.canonicalChannel,
      source: built.normalized.source,
      medium: built.normalized.medium,
      content: built.normalized.content,
      term: built.normalized.term,
      destinationUrl: dto.destinationUrl.trim(),
      trackingUrl: dto.trackingUrl?.trim() || built.trackingUrl,
      serviceCategory: dto.serviceCategory?.trim(),
      owner: ownerId,
      createdBy: userId,
      startDate: dto.startDate ? new Date(dto.startDate) : undefined,
      endDate: dto.endDate ? new Date(dto.endDate) : undefined,
      status: dto.status || RegistryCampaignStatus.DRAFT,
      qaStatus: dto.qaStatus || (built.warnings.length > 0 ? 'failed' : 'pending'),
      notes: dto.notes?.trim(),
    }).save();

    return {
      campaign: doc,
      warnings: built.warnings,
    };
  }

  async listCampaigns(query: AttributionFilterDto) {
    const filter: Record<string, any> = {};
    if (query.status === 'archived') {
      filter.isArchived = true;
    } else {
      filter.isArchived = { $ne: true };
      if (query.status) filter.status = query.status;
    }
    if (query.source) filter.source = query.source.toLowerCase();
    if (query.medium) filter.medium = query.medium.toLowerCase();
    if (query.channel) filter.canonicalChannel = query.channel;
    if (query.serviceCategory) filter.serviceCategory = query.serviceCategory;
    if (query.search?.trim()) {
      const rx = new RegExp(query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { campaignCode: rx },
        { campaignName: rx },
        { campaignId: rx },
        { source: rx },
        { trackingUrl: rx },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.campaignModel
        .find(filter)
        .populate('owner', 'name email role')
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.campaignModel.countDocuments(filter),
    ]);

    return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }

  async getCampaign(id: string) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid campaign ID');
    const doc = await this.campaignModel
      .findById(id)
      .populate('owner', 'name email role')
      .populate('createdBy', 'name email')
      .lean();
    if (!doc) throw new NotFoundException('Campaign registry entry not found');
    return doc;
  }

  async updateCampaign(id: string, dto: UpdateMarketingCampaignDto) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid campaign ID');
    const existing = await this.campaignModel.findById(id);
    if (!existing) throw new NotFoundException('Campaign registry entry not found');

    const nextDest = dto.destinationUrl ?? existing.destinationUrl;
    const nextSource = dto.source ?? existing.source;
    const nextMedium = dto.medium ?? existing.medium;
    const nextName = dto.campaignName ?? existing.campaignName;
    const nextContent = dto.content !== undefined ? dto.content : existing.content;
    const nextTerm = dto.term !== undefined ? dto.term : existing.term;
    const nextCampaignId = dto.campaignId !== undefined ? dto.campaignId : existing.campaignId;

    const built = this.buildUtmUrl({
      websiteUrl: nextDest,
      source: nextSource,
      medium: nextMedium,
      campaignName: nextName,
      campaignContent: nextContent,
      campaignTerm: nextTerm,
      campaignId: nextCampaignId,
    });

    existing.campaignName = built.normalized.campaign;
    existing.campaignId = built.normalized.utmId;
    existing.source = built.normalized.source;
    existing.medium = built.normalized.medium;
    existing.content = built.normalized.content;
    existing.term = built.normalized.term;
    existing.canonicalChannel = dto.canonicalChannel || built.normalized.canonicalChannel;
    existing.destinationUrl = nextDest.trim();
    existing.trackingUrl = dto.trackingUrl?.trim() || built.trackingUrl;

    if (dto.serviceCategory !== undefined) existing.serviceCategory = dto.serviceCategory;
    if (dto.owner && Types.ObjectId.isValid(dto.owner)) {
      existing.owner = new Types.ObjectId(dto.owner);
    }
    if (dto.startDate !== undefined) {
      existing.startDate = dto.startDate ? new Date(dto.startDate) : undefined;
    }
    if (dto.endDate !== undefined) {
      existing.endDate = dto.endDate ? new Date(dto.endDate) : undefined;
    }
    if (dto.status !== undefined) existing.status = dto.status;
    if (dto.qaStatus !== undefined) existing.qaStatus = dto.qaStatus;
    if (dto.notes !== undefined) existing.notes = dto.notes;

    return existing.save();
  }

  async archiveCampaign(id: string, isArchived = true) {
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('Invalid campaign ID');
    const updated = await this.campaignModel
      .findByIdAndUpdate(
        id,
        {
          $set: {
            isArchived,
            ...(isArchived ? { status: RegistryCampaignStatus.RETIRED } : {}),
          },
        },
        { returnDocument: 'after' },
      )
      .lean();
    if (!updated) throw new NotFoundException('Campaign registry entry not found');
    return updated;
  }

  async createSpendLog(dto: CreateSpendLogDto, user: any) {
    const userId = user?._id ? new Types.ObjectId(String(user._id)) : undefined;
    return new this.spendModel({
      date: dto.date.slice(0, 10),
      canonicalChannel: dto.canonicalChannel,
      source: dto.source?.toLowerCase().trim(),
      medium: dto.medium?.toLowerCase().trim(),
      campaignId: dto.campaignId?.trim(),
      campaignName: dto.campaignName?.trim(),
      adsetId: dto.adsetId?.trim(),
      adId: dto.adId?.trim(),
      spendAmount: Number(dto.spendAmount) || 0,
      deliveryCost: Number(dto.deliveryCost) || 0,
      impressions: Number(dto.impressions) || 0,
      clicks: Number(dto.clicks) || 0,
      currency: dto.currency || 'INR',
      entryOrigin: 'manual',
      notes: dto.notes?.trim(),
      createdBy: userId,
    }).save();
  }

  async bulkImportSpend(dto: BulkImportSpendDto, user: any) {
    const userId = user?._id ? new Types.ObjectId(String(user._id)) : undefined;
    const docs = (dto.rows || []).map((r) => ({
      date: String(r.date).slice(0, 10),
      canonicalChannel: r.canonicalChannel,
      source: r.source?.toLowerCase().trim(),
      medium: r.medium?.toLowerCase().trim(),
      campaignId: r.campaignId?.trim(),
      campaignName: r.campaignName?.trim(),
      adsetId: r.adsetId?.trim(),
      adId: r.adId?.trim(),
      spendAmount: Number(r.spendAmount) || 0,
      deliveryCost: Number(r.deliveryCost) || 0,
      impressions: Number(r.impressions) || 0,
      clicks: Number(r.clicks) || 0,
      currency: r.currency || 'INR',
      entryOrigin: 'csv_import',
      notes: r.notes?.trim(),
      createdBy: userId,
    }));
    const inserted = await this.spendModel.insertMany(docs);
    return { importedCount: inserted.length };
  }

  async listSpendLogs(query: AttributionFilterDto) {
    const filter: Record<string, any> = {};
    if (query.startDate || query.endDate) {
      filter.date = {};
      if (query.startDate) filter.date.$gte = String(query.startDate).slice(0, 10);
      if (query.endDate) filter.date.$lte = String(query.endDate).slice(0, 10);
    }
    if (query.channel) filter.canonicalChannel = query.channel;
    if (query.source) filter.source = query.source.toLowerCase();
    if (query.campaign) {
      filter.$or = [
        { campaignName: new RegExp(query.campaign, 'i') },
        { campaignId: query.campaign },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.spendModel.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.spendModel.countDocuments(filter),
    ]);
    return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }
}
