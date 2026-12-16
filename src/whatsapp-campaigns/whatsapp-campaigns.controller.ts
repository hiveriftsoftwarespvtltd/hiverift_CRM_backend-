import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  UploadedFile,
  UseInterceptors,
  Res,
  Headers,
  Optional,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';

import { WhatsappLeadsService } from './services/whatsapp-leads.service';
import { WhatsappTemplatesService } from './services/whatsapp-templates.service';
import { WhatsappCampaignsService } from './services/whatsapp-campaigns.service';
import { WhatsappSettingsService } from './services/whatsapp-settings.service';
import { WhatsappOptoutService } from './services/whatsapp-optout.service';
import { WhatsappInboxService } from './services/whatsapp-inbox.service';
import { CreateImportedLeadDto, UpdateImportedLeadDto } from './dto/imported-lead.dto';
import { CreateTemplateDto, UpdateTemplateDto } from './dto/template.dto';
import { CreateCampaignDto } from './dto/campaign.dto';

@Controller('whatsapp-campaigns')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WhatsappCampaignsController {
  private readonly logger = new Logger(WhatsappCampaignsController.name);

  constructor(
    private readonly leadsService: WhatsappLeadsService,
    private readonly templatesService: WhatsappTemplatesService,
    private readonly campaignsService: WhatsappCampaignsService,
    private readonly settingsService: WhatsappSettingsService,
    private readonly optoutService: WhatsappOptoutService,
    @Optional() private readonly whatsappInboxService?: WhatsappInboxService,
  ) {}

  // ==========================================
  // DASHBOARD
  // ==========================================
  @Get('dashboard-stats')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getDashboardStats(@CurrentUser() user: any) {
    const data = await this.campaignsService.getDashboardStats(user);
    return { success: true, data };
  }

  // ==========================================
  // CRM LEADS (READ-ONLY REFERENCE)
  // ==========================================
  @Get('crm-leads')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getCrmLeads(@Query() query: any, @CurrentUser() user: any) {
    const data = await this.leadsService.getCrmLeads(query, user);
    return { success: true, data };
  }

  // ==========================================
  // IMPORTED LEADS (SEPARATE DATABASE)
  // ==========================================
  @Get('imported-leads')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getImportedLeads(@Query() query: any, @CurrentUser() user: any) {
    const data = await this.leadsService.getImportedLeads(query, user);
    return { success: true, data };
  }

  @Post('imported-leads')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async createImportedLead(@Body() dto: CreateImportedLeadDto, @CurrentUser() user: any) {
    const data = await this.leadsService.createImportedLead(dto, user);
    return { success: true, message: 'Lead added to WhatsApp imported leads', data };
  }

  @Put('imported-leads/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async updateImportedLead(@Param('id') id: string, @Body() dto: UpdateImportedLeadDto, @CurrentUser() user: any) {
    const data = await this.leadsService.updateImportedLead(id, dto, user);
    return { success: true, message: 'Lead updated', data };
  }

  @Delete('imported-leads/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async deleteImportedLead(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.leadsService.deleteImportedLead(id, user);
  }

  @Post('imported-leads/bulk-delete')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async bulkDeleteImportedLeads(@Body() body: { ids: string[] }, @CurrentUser() user: any) {
    return await this.leadsService.bulkDeleteImportedLeads(body.ids || [], user);
  }

  @Get('imported-leads/export')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async exportImportedLeads(@Res() res: Response, @Query('ids') idsStr?: string, @CurrentUser() user?: any) {
    const ids = idsStr ? idsStr.split(',').filter(Boolean) : undefined;
    const csvData = await this.leadsService.exportImportedLeadsCsv(ids, user);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=whatsapp_imported_leads_${Date.now()}.csv`);
    return res.send(csvData);
  }

  // ==========================================
  // FILE IMPORT & PARSING (CSV, XLSX, PDF, TXT, DOCX)
  // ==========================================
  @Post('parse-file')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  @UseInterceptors(FileInterceptor('file'))
  async parseFile(@UploadedFile() file: Express.Multer.File) {
    const data = await this.leadsService.parseFileForPreview(file);
    return { success: true, data };
  }

  @Post('import')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async executeImport(@Body() body: any, @CurrentUser() user: any) {
    const data = await this.leadsService.executeImport(body, user);
    return { success: true, data };
  }

  @Get('import-batches')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getImportBatches(@Query() query: any, @CurrentUser() user: any) {
    const data = await this.leadsService.getImportBatches(query, user);
    return { success: true, data };
  }

  @Delete('import-batches/:batchId')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async deleteImportBatch(
    @Param('batchId') batchId: string,
    @Query('deleteLeads') deleteLeads: string,
    @CurrentUser() user: any,
  ) {
    const shouldDeleteLeads = deleteLeads === 'true' || deleteLeads === '1';
    return await this.leadsService.deleteImportBatch(batchId, shouldDeleteLeads, user);
  }

  @Get('sales-employees')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getSalesEmployees(@CurrentUser() user: any) {
    const data = await this.leadsService.getSalesEmployeesList(user);
    return { success: true, data };
  }

  // ==========================================
  // TEMPLATES MANAGEMENT
  // ==========================================
  @Get('templates')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getTemplates(@Query() query: any) {
    const data = await this.templatesService.findAll(query);
    return { success: true, data };
  }

  @Get('templates/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getTemplate(@Param('id') id: string) {
    const data = await this.templatesService.findOne(id);
    return { success: true, data };
  }

  @Post('templates')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async createTemplate(@Body() dto: CreateTemplateDto, @CurrentUser() user: any) {
    const data = await this.templatesService.create(dto, user?._id?.toString());
    return { success: true, message: 'Template created successfully', data };
  }

  @Put('templates/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async updateTemplate(@Param('id') id: string, @Body() dto: UpdateTemplateDto) {
    const data = await this.templatesService.update(id, dto);
    return { success: true, message: 'Template updated', data };
  }

  @Delete('templates/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async deleteTemplate(@Param('id') id: string) {
    return await this.templatesService.delete(id);
  }

  @Post('templates/sync')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async syncMetaTemplates() {
    const data = await this.templatesService.syncMetaTemplates();
    return { success: true, data };
  }

  @Post('templates/reset-official')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async resetOfficialTemplates() {
    return await this.templatesService.resetToOfficialTemplates(true);
  }

  // ==========================================
  // CAMPAIGNS
  // ==========================================
  @Get('campaigns')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getCampaigns(@Query() query: any, @CurrentUser() user: any) {
    const data = await this.campaignsService.findAllCampaigns(query, user);
    return { success: true, data };
  }

  @Post('campaigns/test-send')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async sendTestCampaign(@Body() body: any, @CurrentUser() user: any) {
    return await this.campaignsService.sendTestCampaign(body, user);
  }

  @Post('campaigns')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async createCampaign(@Body() dto: CreateCampaignDto, @CurrentUser() user: any) {
    const data = await this.campaignsService.createCampaign(dto, user);
    return { success: true, message: 'Campaign created successfully', data };
  }

  @Get('campaigns/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getCampaign(@Param('id') id: string, @CurrentUser() user: any) {
    const data = await this.campaignsService.findOneCampaign(id, user);
    return { success: true, data };
  }

  @Post('campaigns/:id/pause')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async pauseCampaign(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.campaignsService.pauseCampaign(id, user);
  }

  @Post('campaigns/:id/resume')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async resumeCampaign(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.campaignsService.resumeCampaign(id, user);
  }

  @Post('campaigns/:id/stop')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async stopCampaign(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.campaignsService.stopCampaign(id, user);
  }

  @Post('campaigns/:id/reschedule')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async rescheduleCampaign(@Param('id') id: string, @Body() body: any, @CurrentUser() user: any) {
    return await this.campaignsService.rescheduleCampaign(id, body, user);
  }

  @Post('campaigns/:id/retry-failed')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async retryFailedRecipients(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.campaignsService.retryFailedRecipients(id, user);
  }

  @Delete('campaigns/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async deleteCampaign(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.campaignsService.deleteCampaign(id, user);
  }

  @Get('campaigns/:id/live')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getCampaignLiveProgress(@Param('id') id: string, @CurrentUser() user: any) {
    const data = await this.campaignsService.getLiveProgress(id, user);
    return { success: true, data };
  }

  @Get('campaigns/:id/reports')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async getCampaignReport(
    @Param('id') id: string,
    @Query('status') status?: string,
    @Query() query?: any,
    @CurrentUser() user?: any,
  ) {
    const data = await this.campaignsService.getReportRecipients(id, status, query, user);
    return { success: true, data };
  }

  @Get('campaigns/:id/reports/export')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async exportCampaignReport(
    @Param('id') id: string,
    @Res() res: Response,
    @Query('status') status?: string,
    @CurrentUser() user?: any,
  ) {
    const csvData = await this.campaignsService.exportReportCsv(id, status, user);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=campaign_report_${id}_${Date.now()}.csv`);
    return res.send(csvData);
  }

  @Get('campaigns/:id/reports/export-excel')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async exportCampaignReportExcel(
    @Param('id') id: string,
    @Res() res: Response,
    @Query('status') status?: string,
    @CurrentUser() user?: any,
  ) {
    const buffer = await this.campaignsService.exportReportExcel(id, status, user);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=campaign_report_${id}_${Date.now()}.xlsx`);
    return res.send(buffer);
  }

  // ==========================================
  // OPT-OUT / SUPPRESSION MANAGEMENT
  // ==========================================
  @Get('opt-outs')
  @Roles('super_admin', 'superadmin', 'admin', 'management', 'sales')
  async listOptOuts(@Query() query: any) {
    const data = await this.optoutService.listOptOuts(query);
    return { success: true, data };
  }

  @Post('opt-outs')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async addOptOut(@Body() body: { phoneNumber: string; contactName?: string; reason?: string }, @CurrentUser() user: any) {
    const data = await this.optoutService.recordOptOut({
      phoneNumber: body.phoneNumber,
      contactName: body.contactName,
      source: 'manual_admin',
      reason: body.reason || 'manual',
      userId: user?._id?.toString(),
    });
    return { success: true, message: 'Contact added to opt-out suppression list', data };
  }

  @Post('opt-outs/:id/resubscribe')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async resubscribeOptOut(@Param('id') id: string, @Body('reason') reason: string, @CurrentUser() user: any) {
    const data = await this.optoutService.resubscribe(id, reason, user);
    return { success: true, message: 'Contact re-subscribed with verified consent', data };
  }

  // ==========================================
  // SETTINGS
  // ==========================================
  @Get('settings')
  @Roles('super_admin', 'superadmin', 'admin')
  async getSettings() {
    const data = await this.settingsService.getSettings();
    return { success: true, data };
  }

  @Put('settings')
  @Roles('super_admin', 'superadmin', 'admin')
  async updateSettings(@Body() body: any, @CurrentUser() user: any) {
    const data = await this.settingsService.updateSettings(body, user?._id?.toString());
    return { success: true, message: 'WhatsApp settings updated', data };
  }

  @Post('settings/test')
  @Roles('super_admin', 'superadmin', 'admin')
  async testConnection() {
    const data = await this.settingsService.testConnection();
    return data;
  }

  // ==========================================
  // WEBHOOK (PUBLIC - META CLOUD API CALLBACKS)
  // ==========================================
  @Get('webhook')
  @Public()
  async verifyWebhook(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    const settings = await this.settingsService.getSettings();
    const configuredToken =
      settings?.webhookVerifyToken ||
      process.env.META_VERIFY_TOKEN ||
      process.env.META_WEBHOOK_VERIFY_TOKEN ||
      'hivecrm_webhook_2026_secure';
    if (mode === 'subscribe' && token === configuredToken) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Verification token mismatch');
  }

  @Post('webhook')
  @Public()
  async handleWebhook(@Body() payload: any, @Res() res: Response) {
    res.status(200).send('EVENT_RECEIVED'); // Immediate 200 ack to Meta

    try {
      for (const entry of payload?.entry || []) {
        for (const change of entry?.changes || []) {
          if (change.field === 'messages' && change.value) {
            const val = change.value;
            const contacts = Array.isArray(val.contacts) ? val.contacts : [];
            const messages = Array.isArray(val.messages) ? val.messages : [];
            const statuses = Array.isArray(val.statuses) ? val.statuses : [];

            for (const st of statuses) {
              const wamid = st.id;
              const status = st.status; // sent, delivered, read, failed
              if (wamid && status) {
                await this.campaignsService
                  .handleWebhookStatus(wamid, status, st.timestamp, st.errors)
                  .catch((err) => this.logger.warn(`Campaign webhook status warning: ${err?.message}`));
                if (this.whatsappInboxService) {
                  await this.whatsappInboxService
                    .handleStatusUpdate(st)
                    .catch((err) => this.logger.warn(`Inbox webhook status warning: ${err?.message}`));
                }
              }
            }

            if (this.whatsappInboxService) {
              for (let i = 0; i < messages.length; i++) {
                const msg = messages[i];
                const contact = contacts.find((ct: any) => ct.wa_id === msg.from) || contacts[i] || contacts[0] || {};
                await this.whatsappInboxService
                  .handleIncomingMessage(contact, msg, val)
                  .catch((err) => this.logger.warn(`Inbox incoming webhook warning: ${err?.message}`));
              }
            }
          }
        }
      }
    } catch (e: any) {
      this.logger.warn(`WhatsApp webhook background error: ${e?.message}`);
    }
  }
}
