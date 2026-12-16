import { Injectable, Logger, NotFoundException, BadRequestException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import {
  WhatsappTemplate,
  WhatsappTemplateDocument,
  TemplateStatus,
  TemplateCategory,
  extractPlaceholderIndices,
} from '../schemas/whatsapp-template.schema';
import { WhatsappSetting, WhatsappSettingDocument } from '../schemas/whatsapp-setting.schema';
import { CreateTemplateDto, UpdateTemplateDto } from '../dto/template.dto';
import { OFFICIAL_HIVERIFT_TEMPLATES } from '../official-templates.data';

@Injectable()
export class WhatsappTemplatesService implements OnModuleInit {
  private readonly logger = new Logger(WhatsappTemplatesService.name);

  constructor(
    @InjectModel(WhatsappTemplate.name)
    private readonly templateModel: Model<WhatsappTemplateDocument>,
    @InjectModel(WhatsappSetting.name)
    private readonly settingModel: Model<WhatsappSettingDocument>,
    private readonly configService: ConfigService,
  ) { }

  async onModuleInit() {
    try {
      this.logger.log('Syncing official Meta Cloud API approved templates on startup...');
      await this.syncMetaTemplates();
    } catch (e: any) {
      this.logger.warn(`Initial Meta template sync warning: ${e?.message || e}`);
    }
  }

  /**
   * Installs the 20 reference HiveRift templates as DRAFT, then syncs with Meta WABA
   * so only genuinely Meta-approved templates remain APPROVED & selectable.
   */
  async resetToOfficialTemplates(cleanOld = false) {
    try {
      this.logger.log('Installing reference HiveRift templates library...');

      if (cleanOld) {
        const officialNames = OFFICIAL_HIVERIFT_TEMPLATES.map((t) => t.name);
        const delRes = await this.templateModel.deleteMany({
          name: { $nin: officialNames },
          metaTemplateId: { $exists: false },
        });
        if (delRes.deletedCount > 0) {
          this.logger.log(`Cleaned up ${delRes.deletedCount} unverified draft templates.`);
        }
      }

      let count = 0;
      for (const tpl of OFFICIAL_HIVERIFT_TEMPLATES) {
        const existing = await this.templateModel.findOne({ name: tpl.name, language: tpl.language }).lean();
        if (existing?.metaTemplateId) {
          count++;
          continue;
        }
        await this.templateModel.findOneAndUpdate(
          { name: tpl.name, language: tpl.language },
          {
            $set: {
              ...tpl,
              status: TemplateStatus.DRAFT,
              isActive: false,
            },
          },
          { upsert: true, returnDocument: 'after' },
        );
        count++;
      }

      const syncRes = await this.syncMetaTemplates();
      return {
        success: true,
        message: `Installed ${count} reference templates and synced ${syncRes.syncedCount || 0} live Meta-approved templates.`,
        count,
        syncedCount: syncRes.syncedCount || 0,
      };
    } catch (e: any) {
      this.logger.error(`Error loading official templates: ${e.message}`);
      throw new BadRequestException(`Failed to install official templates: ${e.message}`);
    }
  }

  async findAll(query?: any) {
    const filter: any = {};
    if (query?.status && query.status !== 'all') {
      filter.status = { $regex: new RegExp(`^${query.status}$`, 'i') };
    }
    if (query?.category && query.category !== 'all') {
      filter.category = query.category;
    }
    if (query?.metaVerifiedOnly === 'true' || query?.metaVerifiedOnly === true) {
      filter.metaTemplateId = { $exists: true, $nin: [null, ''] };
      filter.isActive = true;
    }
    if (query?.search) {
      filter.$or = [
        { name: { $regex: query.search, $options: 'i' } },
        { displayName: { $regex: query.search, $options: 'i' } },
        { body: { $regex: query.search, $options: 'i' } },
      ];
    }
    return await this.templateModel.find(filter).sort({ metaTemplateId: -1, createdAt: -1 }).lean();
  }

  async findOne(id: string) {
    const template = await this.templateModel.findById(id).lean();
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  private extractPlaceholderVariables(body: string, headerText?: string, prefix = 'Var'): string[] {
    const indices = extractPlaceholderIndices(`${headerText || ''}\n${body || ''}`);
    return indices.map((n) => `${prefix} ${n}`);
  }

  async create(dto: CreateTemplateDto, userId?: string) {
    const normalizedName = dto.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const lang = (dto.language || 'en').trim() || 'en';
    const existing = await this.templateModel.findOne({ name: normalizedName, language: lang });
    if (existing) {
      throw new BadRequestException(`Template '${dto.name}' (${lang}) already exists.`);
    }

    const extractedVars = this.extractPlaceholderVariables(dto.body, dto.headerText, 'Variable');

    const template = new this.templateModel({
      ...dto,
      name: normalizedName,
      language: lang,
      variables: dto.variables && dto.variables.length > 0 ? dto.variables : extractedVars,
      // Local custom templates remain DRAFT until approved in Meta Business Manager and synced
      status: TemplateStatus.DRAFT,
      isActive: false,
      createdBy: userId && Types.ObjectId.isValid(userId) ? new Types.ObjectId(userId) : undefined,
    });

    return await template.save();
  }

  async update(id: string, dto: UpdateTemplateDto) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid template ID');
    }
    const existing = await this.templateModel.findById(id);
    if (!existing) throw new NotFoundException('Template not found');

    const updatePayload: any = { ...dto };
    // Never allow bypassing Meta verification through edit endpoint
    delete updatePayload.status;
    delete updatePayload.isActive;
    delete updatePayload.metaTemplateId;

    if ((dto.body !== undefined || dto.headerText !== undefined) && dto.variables === undefined) {
      updatePayload.variables = this.extractPlaceholderVariables(
        dto.body ?? existing.body,
        dto.headerText ?? existing.headerText,
        'Variable',
      );
    }

    if (!existing.metaTemplateId) {
      updatePayload.status = TemplateStatus.DRAFT;
      updatePayload.isActive = false;
    }

    return await this.templateModel.findByIdAndUpdate(id, { $set: updatePayload }, { returnDocument: 'after' });
  }

  async delete(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('Invalid template ID');
    }
    const res = await this.templateModel.findByIdAndDelete(id);
    if (!res) throw new NotFoundException('Template not found');
    return { success: true, message: 'Template deleted' };
  }

  async syncMetaTemplates() {
    const setting = await this.settingModel.findOne().lean();
    const dbToken =
      setting?.accessToken && !String(setting.accessToken).includes('...')
        ? String(setting.accessToken).trim()
        : '';
    const pageAccessToken =
      dbToken ||
      this.configService.get<string>('META_PAGE_ACCESS_TOKEN') ||
      this.configService.get<string>('META_WHATSAPP_ACCESS_TOKEN') ||
      this.configService.get<string>('META_ACCESS_TOKEN') ||
      this.configService.get<string>('META_SYSTEM_USER_TOKEN');
    const wabaId = setting?.wabaId || this.configService.get<string>('META_WABA_ID') || '1850522739692580';
    const apiVersion =
      (setting?.apiVersion ? String(setting.apiVersion).trim() : '') ||
      this.configService.get<string>('META_GRAPH_API_VERSION') ||
      'v20.0';

    if (!pageAccessToken || !wabaId) {
      return {
        success: false,
        message: 'Meta credentials (META_PAGE_ACCESS_TOKEN or META_WABA_ID) not configured',
        syncedCount: 0,
      };
    }

    try {
      // Ensure legacy single-field unique index `name_1` does not block multi-language templates
      try {
        const indexes = await this.templateModel.collection.indexes();
        const legacyNameIdx = indexes.find(
          (idx: any) => idx.name === 'name_1' && idx.unique && Object.keys(idx.key || {}).length === 1,
        );
        if (legacyNameIdx) {
          await this.templateModel.collection.dropIndex('name_1');
        }
      } catch {
        // Ignore index inspection/drop error if collection does not exist yet
      }

      const metaTemplates: any[] = [];
      let nextUrl: string | null = `https://graph.facebook.com/${apiVersion}/${wabaId}/message_templates?limit=100&access_token=${encodeURIComponent(pageAccessToken)}`;

      while (nextUrl) {
        const res = await fetch(nextUrl);
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data?.error?.message || 'Failed to fetch templates from Meta');
        }

        if (Array.isArray(data.data)) {
          metaTemplates.push(...data.data);
        }
        nextUrl = data?.paging?.next || null;
      }

      const syncedPairs: Array<{ name: string; language: string }> = [];
      let syncedCount = 0;

      for (const mt of metaTemplates) {
        const tplLang = (mt.language || 'en').trim() || 'en';
        syncedPairs.push({ name: mt.name, language: tplLang });
        const bodyComp = mt.components?.find((c: any) => c.type === 'BODY') || {};
        const headerComp = mt.components?.find((c: any) => c.type === 'HEADER');
        const footerComp = mt.components?.find((c: any) => c.type === 'FOOTER');
        const buttonsComp = mt.components?.find((c: any) => c.type === 'BUTTONS');

        const buttons: any[] = [];
        if (buttonsComp && Array.isArray(buttonsComp.buttons)) {
          for (const b of buttonsComp.buttons) {
            buttons.push({
              type: b.type === 'URL' ? 'URL' : b.type === 'PHONE_NUMBER' ? 'PHONE_NUMBER' : 'QUICK_REPLY',
              text: b.text || 'Action',
              value: b.url || b.phone_number || undefined,
            });
          }
        }

        const rawHeaderType = String(headerComp?.format || (headerComp ? 'TEXT' : 'NONE')).toUpperCase();
        const headerType = ['NONE', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'].includes(rawHeaderType)
          ? rawHeaderType
          : 'TEXT';
        const headerText = headerComp?.text || undefined;
        const variables = this.extractPlaceholderVariables(bodyComp.text || '', headerText, 'Var');
        const rawStatus = String(mt.status || TemplateStatus.APPROVED).toUpperCase();
        const normalizedStatus = Object.values(TemplateStatus).includes(rawStatus as TemplateStatus)
          ? rawStatus
          : TemplateStatus.PENDING;

        const updateFields = {
          name: mt.name,
          displayName: mt.name.replace(/_/g, ' ').replace(/\b\w/g, (ch: string) => ch.toUpperCase()),
          category: mt.category || TemplateCategory.MARKETING,
          language: tplLang,
          headerType,
          headerText,
          body: bodyComp.text || '',
          footer: footerComp?.text || undefined,
          buttons,
          variables,
          status: normalizedStatus,
          metaTemplateId: mt.id,
          isActive: normalizedStatus === TemplateStatus.APPROVED,
        };

        // Match exact (name, language) first; otherwise upgrade local unverified draft in place
        const existingPair = await this.templateModel.findOne({ name: mt.name, language: tplLang }).select('_id').lean();
        if (existingPair) {
          await this.templateModel.updateOne({ _id: existingPair._id }, { $set: updateFields });
        } else {
          const localDraft = await this.templateModel
            .findOne({
              name: mt.name,
              $or: [
                { metaTemplateId: { $exists: false } },
                { metaTemplateId: null },
                { metaTemplateId: '' },
              ],
            })
            .select('_id')
            .lean();
          if (localDraft) {
            await this.templateModel.updateOne({ _id: localDraft._id }, { $set: updateFields });
          } else {
            await this.templateModel.findOneAndUpdate(
              { name: mt.name, language: tplLang },
              { $set: updateFields },
              { upsert: true, returnDocument: 'after' },
            );
          }
        }
        syncedCount++;
      }

      // Demote any local templates not found in Meta WABA so they cannot be falsely shown as APPROVED
      if (syncedPairs.length > 0) {
        await this.templateModel.updateMany(
          { $nor: syncedPairs },
          {
            $set: { status: TemplateStatus.DRAFT, isActive: false },
            $unset: { metaTemplateId: 1 },
          },
        );
      }

      return {
        success: true,
        message: `Successfully synchronized ${syncedCount} templates from Meta Cloud API`,
        syncedCount,
      };
    } catch (e: any) {
      this.logger.error(`Error syncing Meta templates: ${e.message}`);
      return {
        success: false,
        message: e.message,
        syncedCount: 0,
      };
    }
  }

  renderPreview(body: string, mappings: Record<string, string>, sampleValues: Record<string, string>): string {
    let rendered = body || '';
    Object.keys(mappings || {}).forEach((varIndex) => {
      const fieldKey = mappings[varIndex];
      const val = sampleValues[fieldKey] || sampleValues[varIndex] || `[${fieldKey || varIndex}]`;
      rendered = rendered.replace(new RegExp(`\\{\\{${varIndex}\\}\\}`, 'g'), val);
    });
    return rendered;
  }
}
