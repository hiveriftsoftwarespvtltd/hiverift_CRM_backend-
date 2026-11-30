import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpCode,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { GoogleOAuthService } from './services/google-oauth.service';
import { GoogleSpreadsheetsService } from './services/google-spreadsheets.service';
import { GoogleSyncService } from './services/google-sync.service';
import { GoogleSyncWorkerService } from './services/google-sync-worker.service';
import {
  ConnectSpreadsheetDto,
  UpdateWorksheetDto,
  SaveMappingDto,
  UpdateSyncSettingsDto,
  ResolveConflictDto,
  RetryEventsDto,
} from './dto/google-sheets.dto';

@Controller('google-sheets')
@UseGuards(JwtAuthGuard, RolesGuard)
export class GoogleSheetsController {
  constructor(
    private readonly oauthService: GoogleOAuthService,
    private readonly spreadsheetsService: GoogleSpreadsheetsService,
    private readonly syncService: GoogleSyncService,
    private readonly syncWorkerService: GoogleSyncWorkerService,
  ) {}

  // ==========================================================
  // 1. GOOGLE OAUTH 2.0 (SEPARATE FROM CRM LOGIN / 2FA)
  // ==========================================================

  @Get('oauth/config')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getOAuthConfigStatus() {
    const data = this.oauthService.getOAuthConfigStatus();
    return { success: true, data };
  }

  @Get('oauth/url')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async initiateOAuth(
    @CurrentUser() user: any,
    @Query('reconnectId') reconnectId?: string,
  ) {
    const data = this.oauthService.initiateOAuth(user, reconnectId);
    return { success: true, data };
  }

  @Public()
  @Get('oauth/callback')
  async handleOAuthCallback(
    @Res() res: Response,
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') error?: string,
  ) {
    const { frontendRedirectUrl } = await this.oauthService.handleOAuthCallback(
      code,
      state,
      error,
    );
    return res.redirect(frontendRedirectUrl);
  }

  @Get('connections')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listConnections() {
    const data = await this.oauthService.listConnections();
    return { success: true, data };
  }

  @Post('connections/:id/verify')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async verifyConnection(@Param('id') id: string, @CurrentUser() user: any) {
    const data = await this.oauthService.verifyConnection(id, user);
    return { success: true, message: 'Google account verified successfully', data };
  }

  @Post('connections/:id/disconnect')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async disconnectConnection(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.oauthService.disconnectConnection(id, user);
  }

  // ==========================================================
  // 2. REMOTE GOOGLE DRIVE / SHEETS INSPECTION
  // ==========================================================

  @Get('remote/spreadsheets')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listRemoteSpreadsheets(
    @Query('connectionId') connectionId: string,
    @Query('search') search?: string,
  ) {
    const data = await this.spreadsheetsService.listRemoteSpreadsheets(connectionId, search);
    return { success: true, data };
  }

  @Get('remote/spreadsheets/:spreadsheetId/worksheets')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listRemoteWorksheets(
    @Param('spreadsheetId') spreadsheetId: string,
    @Query('connectionId') connectionId: string,
  ) {
    const data = await this.spreadsheetsService.listRemoteWorksheets(connectionId, spreadsheetId);
    return { success: true, data };
  }

  @Get('remote/spreadsheets/:spreadsheetId/headers')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getWorksheetHeaders(
    @Param('spreadsheetId') spreadsheetId: string,
    @Query('connectionId') connectionId: string,
    @Query('worksheetName') worksheetName: string,
  ) {
    const data = await this.spreadsheetsService.getWorksheetHeaders(
      connectionId,
      spreadsheetId,
      worksheetName,
    );
    return { success: true, data };
  }

  // ==========================================================
  // 3. LINKED SPREADSHEETS, WORKSHEETS & COLUMN MAPPING
  // ==========================================================

  @Get('crm-fields')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getAvailableCrmFields() {
    const data = this.spreadsheetsService.getAvailableCrmFields();
    return { success: true, data };
  }

  @Get('spreadsheets')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listLinkedSpreadsheets() {
    const data = await this.spreadsheetsService.listLinkedSpreadsheets();
    return { success: true, data };
  }

  @Get('spreadsheets/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getLinkedSpreadsheet(@Param('id') id: string) {
    const data = await this.spreadsheetsService.getLinkedSpreadsheet(id);
    return { success: true, data };
  }

  @Post('spreadsheets')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async connectSpreadsheet(
    @Body() dto: ConnectSpreadsheetDto,
    @CurrentUser() user: any,
  ) {
    const data = await this.spreadsheetsService.connectSpreadsheet(dto, user);
    return { success: true, message: 'Spreadsheet linked successfully', data };
  }

  @Put('spreadsheets/:id/worksheet')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async updateWorksheet(
    @Param('id') id: string,
    @Body() dto: UpdateWorksheetDto,
    @CurrentUser() user: any,
  ) {
    const data = await this.spreadsheetsService.updateWorksheet(id, dto, user);
    return { success: true, message: 'Worksheet updated successfully', data };
  }

  @Delete('spreadsheets/:id')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async disconnectSpreadsheet(@Param('id') id: string, @CurrentUser() user: any) {
    return await this.spreadsheetsService.disconnectSpreadsheet(id, user);
  }

  @Post('spreadsheets/:id/ensure-id-column')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async ensureCrmLeadIdColumn(@Param('id') id: string, @CurrentUser() user: any) {
    const data = await this.spreadsheetsService.ensureCrmLeadIdColumn(id, user);
    return { success: true, data };
  }

  @Post('spreadsheets/:id/mapping/validate')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async validateMapping(@Body() dto: SaveMappingDto) {
    const data = this.spreadsheetsService.validateMappingConfig(
      dto.mappingConfiguration,
      dto.headersSnapshot || [],
    );
    return { success: true, data };
  }

  @Put('spreadsheets/:id/mapping')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async saveMapping(
    @Param('id') id: string,
    @Body() dto: SaveMappingDto,
    @CurrentUser() user: any,
  ) {
    const data = await this.spreadsheetsService.saveMapping(id, dto, user);
    return { success: true, message: 'Column mapping saved and validated', data };
  }

  @Get('spreadsheets/:id/mapping/preview')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async previewMapping(@Param('id') id: string) {
    const data = await this.spreadsheetsService.previewMapping(id);
    return { success: true, data };
  }

  // ==========================================================
  // 4. TWO-WAY SYNC CONTROLS, DASHBOARD, APPS SCRIPT & LOGS
  // ==========================================================

  @Get('dashboard')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getDashboardMetrics() {
    const data = await this.syncService.getDashboardMetrics();
    return { success: true, data };
  }

  @Put('spreadsheets/:id/sync-settings')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async updateSyncSettings(
    @Param('id') id: string,
    @Body() dto: UpdateSyncSettingsDto,
    @CurrentUser() user: any,
  ) {
    const data = await this.syncService.toggleSyncSettings(id, dto, user);
    return { success: true, message: 'Synchronization settings updated', data };
  }

  @Post('spreadsheets/:id/sync')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async manualSyncNow(@Param('id') id: string, @CurrentUser() user: any) {
    const data = await this.syncService.syncNow(id, user);
    this.syncWorkerService.triggerImmediate();
    return data;
  }

  @Get('apps-script')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async getAppsScript(@Query('linkedId') linkedId: string, @Req() req: Request) {
    const origin = `${req.protocol}://${req.get('host')}`;
    const data = this.syncService.getAppsScriptTemplate(linkedId, origin);
    return { success: true, data };
  }

  // Google Apps Script Webhook (Authenticated via HMAC signature + GOOGLE_WEBHOOK_SECRET)
  @Public()
  @Post('webhook/events')
  @HttpCode(200)
  async handleAppsScriptWebhook(@Req() req: any, @Body() body: any) {
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(body || {});
    const data = await this.syncService.processWebhookBatch(req.headers || {}, rawBody, body);
    this.syncWorkerService.triggerImmediate();
    return { success: true, data };
  }

  @Get('events')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listEvents(@Query() query: any) {
    const data = await this.syncService.listEvents(query);
    return { success: true, data };
  }

  @Get('failed-events')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listFailedEvents(@Query() query: any) {
    const data = await this.syncService.listFailedEvents(query);
    return { success: true, data };
  }

  @Get('logs')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listLogs(@Query() query: any) {
    const data = await this.syncService.listLogs(query);
    return { success: true, data };
  }

  @Post('events/retry')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async retryEvents(@Body() dto: RetryEventsDto) {
    const data = await this.syncService.retryEvents(dto.eventIds || []);
    this.syncWorkerService.triggerImmediate();
    return { success: true, data };
  }

  @Get('conflicts')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async listConflicts(@Query() query: any) {
    const data = await this.syncService.listConflicts(query);
    return { success: true, data };
  }

  @Post('conflicts/:conflictId/resolve')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async resolveConflict(
    @Param('conflictId') conflictId: string,
    @Body() dto: ResolveConflictDto,
    @CurrentUser() user: any,
  ) {
    const result = await this.syncService.resolveConflict(
      conflictId,
      dto.action,
      dto.manualValue,
      user,
    );
    this.syncWorkerService.triggerImmediate();
    return result;
  }

  @Post('leads/:crmLeadId/archive')
  @Roles('super_admin', 'superadmin', 'admin', 'management')
  async archiveLeadSafely(@Param('crmLeadId') crmLeadId: string, @CurrentUser() user: any) {
    const result = await this.syncService.archiveLeadSafely(crmLeadId, user);
    this.syncWorkerService.triggerImmediate();
    return result;
  }
}
