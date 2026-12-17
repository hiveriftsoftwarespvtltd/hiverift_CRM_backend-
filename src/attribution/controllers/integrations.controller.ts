import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AttributionAccessGuard } from '../guards/attribution-access.guard';
import { UpdateIntegrationConfigDto } from '../dto/integration-config.dto';
import { ExternalIntegrationsService } from '../services/external-integrations.service';

@Controller('attribution/integrations')
@UseGuards(JwtAuthGuard, RolesGuard, AttributionAccessGuard)
export class IntegrationsController {
  constructor(private readonly integrationsService: ExternalIntegrationsService) {}

  @Get()
  async listConfigs(@CurrentUser() user: any) {
    const data = await this.integrationsService.listConfigs(user);
    return { message: 'Integration configurations fetched', data };
  }

  @Get('sdk-preview')
  getSdkPreview(@Req() req: Request) {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
    const host = req.get('host') || 'localhost:5000';
    const apiBaseUrl = `${proto}://${host}/api/v1`;
    const script = this.integrationsService.generateWebsiteSdkScript(apiBaseUrl);
    return {
      message: 'First-party website SDK preview generated',
      data: {
        apiBaseUrl,
        scriptTag: `<script src="${apiBaseUrl}/attribution/public/sdk.js" defer></script>`,
        script,
      },
    };
  }

  @Put(':provider')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async updateConfig(
    @Param('provider') provider: string,
    @Body() dto: UpdateIntegrationConfigDto,
    @CurrentUser() user: any,
  ) {
    const data = await this.integrationsService.updateConfig(provider, dto, user);
    return { message: `${provider.toUpperCase()} configuration updated`, data };
  }

  @Post(':provider/sync')
  @Roles('admin', 'management', 'super_admin', 'superadmin', 'marketing', 'digital_marketing')
  async syncProvider(
    @Param('provider') provider: string,
    @CurrentUser() user: any,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const data = await this.integrationsService.syncProviderMetrics(
      provider,
      startDate,
      endDate,
      user,
    );
    return {
      message: data.synced
        ? `${provider.toUpperCase()} metrics synced (${data.rowsSynced} rows)`
        : data.message,
      data,
    };
  }
}
