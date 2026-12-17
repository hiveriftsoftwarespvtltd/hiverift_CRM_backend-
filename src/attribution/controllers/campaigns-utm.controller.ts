import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AttributionAccessGuard } from '../guards/attribution-access.guard';
import {
  BulkImportSpendDto,
  CreateMarketingCampaignDto,
  CreateSpendLogDto,
  UpdateMarketingCampaignDto,
} from '../dto/campaign-registry.dto';
import { BuildUtmUrlDto } from '../dto/utm-validate.dto';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { CampaignsUtmService } from '../services/campaigns-utm.service';

@Controller('attribution/campaigns')
@UseGuards(JwtAuthGuard, RolesGuard, AttributionAccessGuard)
export class CampaignsUtmController {
  constructor(private readonly campaignsUtmService: CampaignsUtmService) {}

  @Post('utm/build')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing', 'sales')
  async buildUtmUrl(@Body() dto: BuildUtmUrlDto, @CurrentUser() user: any) {
    const built = this.campaignsUtmService.buildUtmUrl(dto);
    let savedCampaign: any = null;
    if (dto.saveToRegistry) {
      savedCampaign = await this.campaignsUtmService.createCampaign(
        {
          campaignName: dto.campaignName,
          campaignId: dto.campaignId,
          source: dto.source,
          medium: dto.medium,
          content: dto.campaignContent,
          term: dto.campaignTerm,
          destinationUrl: dto.websiteUrl,
          trackingUrl: built.trackingUrl,
          serviceCategory: dto.serviceCategory,
          notes: dto.notes,
        },
        user,
      );
    }
    return {
      message: savedCampaign
        ? 'Tracking URL generated and saved to UTM Registry'
        : 'Tracking URL generated',
      data: { ...built, savedCampaign },
    };
  }

  @Post('utm/validate')
  validateUtmUrl(@Body() dto: BuildUtmUrlDto) {
    const data = this.campaignsUtmService.buildUtmUrl(dto);
    return { message: 'UTM URL validated', data };
  }

  @Get('spend')
  async listSpendLogs(@Query() query: AttributionFilterDto) {
    const data = await this.campaignsUtmService.listSpendLogs(query);
    return { message: 'Ad spend logs fetched', data };
  }

  @Post('spend')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async createSpendLog(@Body() dto: CreateSpendLogDto, @CurrentUser() user: any) {
    const data = await this.campaignsUtmService.createSpendLog(dto, user);
    return { message: 'Ad spend log recorded', data };
  }

  @Post('spend/bulk')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async bulkImportSpend(@Body() dto: BulkImportSpendDto, @CurrentUser() user: any) {
    const data = await this.campaignsUtmService.bulkImportSpend(dto, user);
    return { message: `${data.importedCount} spend records imported`, data };
  }

  @Get()
  async listCampaigns(@Query() query: AttributionFilterDto) {
    const data = await this.campaignsUtmService.listCampaigns(query);
    return { message: 'Campaign registry fetched', data };
  }

  @Post()
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async createCampaign(@Body() dto: CreateMarketingCampaignDto, @CurrentUser() user: any) {
    const data = await this.campaignsUtmService.createCampaign(dto, user);
    return { message: 'Campaign created', data };
  }

  @Get(':id')
  async getCampaign(@Param('id') id: string) {
    const data = await this.campaignsUtmService.getCampaign(id);
    return { message: 'Campaign fetched', data };
  }

  @Put(':id')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async updateCampaign(
    @Param('id') id: string,
    @Body() dto: UpdateMarketingCampaignDto,
  ) {
    const data = await this.campaignsUtmService.updateCampaign(id, dto);
    return { message: 'Campaign updated', data };
  }

  @Post(':id/archive')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async archiveCampaign(
    @Param('id') id: string,
    @Body() body: { isArchived?: boolean },
  ) {
    const flag = body?.isArchived !== undefined ? Boolean(body.isArchived) : true;
    const data = await this.campaignsUtmService.archiveCampaign(id, flag);
    return {
      message: flag ? 'Campaign archived' : 'Campaign restored',
      data,
    };
  }
}
