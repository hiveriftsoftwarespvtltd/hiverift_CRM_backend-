import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import {
  AttributionAccessGuard,
  resolveAttributionScope,
} from '../guards/attribution-access.guard';
import { AttributionFilterDto } from '../dto/attribution-filter.dto';
import { AttributionEngineService } from '../services/attribution-engine.service';

@Controller('attribution')
@UseGuards(JwtAuthGuard, RolesGuard, AttributionAccessGuard)
export class AttributionController {
  constructor(private readonly attributionEngine: AttributionEngineService) { }

  @Get('leads')
  async listAttributedLeads(
    @Query() query: AttributionFilterDto,
    @CurrentUser() user: any,
  ) {
    const scope = resolveAttributionScope(user);
    const data = await this.attributionEngine.listAttributedLeads(query, scope);
    return { message: 'Lead attribution records fetched', data };
  }

  @Get('leads/:leadId')
  async getLeadAttributionDetail(
    @Param('leadId') leadId: string,
    @CurrentUser() user: any,
  ) {
    const scope = resolveAttributionScope(user);
    const data = await this.attributionEngine.getLeadAttributionDetail(leadId, scope);
    return { message: 'Lead attribution details fetched', data };
  }

  @Post('sync-existing')
  @Roles('admin', 'management', 'super_admin', 'superadmin')
  async syncExistingLeads() {
    const data = await this.attributionEngine.syncExistingLeadsAttribution();
    return {
      message: `Synchronized baseline attribution for ${data.synced} existing CRM leads`,
      data,
    };
  }
}
