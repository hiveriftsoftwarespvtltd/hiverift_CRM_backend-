import { Controller, Get, Post, Body, Put, Param, Delete, Query, UseGuards } from '@nestjs/common';
import { LeadsService } from './leads.service';
import { CreateLeadDto } from './dto/create-lead.dto';
import { UpdateLeadDto } from './dto/update-lead.dto';
import { CreateFollowupDto } from './dto/create-followup.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { LeadStatus } from './schemas/lead.schema';

import { Public } from '../common/decorators/public.decorator';
import { QualifyLeadDto, BookAppointmentDto } from '../attribution/dto/qualify-lead.dto';

@Controller('leads')
@UseGuards(JwtAuthGuard, RolesGuard)
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) { }

  @Post('public-webhook')
  @Public()
  async createPublicLead(@Body() body: any) {
    const lead = await this.leadsService.createPublicLead(body);
    return {
      success: true,
      message: 'Lead received and added to CRM successfully',
      data: {
        leadId: lead.leadId,
        id: lead._id,
        name: lead.name,
      },
    };
  }

  @Post('google-ads/webhook')
  @Public()
  async ingestGoogleAdsLead(@Body() body: any) {
    const result = await this.leadsService.ingestGoogleAdsWebhook(body);
    return {
      success: true,
      message: result.duplicate ? 'Duplicate Google Ads lead ignored' : 'Google Ads lead ingested successfully',
      data: {
        leadId: result.lead.leadId,
        id: result.lead._id,
        duplicate: result.duplicate,
      },
    };
  }

  @Post()
  @Roles('admin', 'management', 'sales')
  async create(@Body() createLeadDto: CreateLeadDto, @CurrentUser() user: any) {
    const lead = await this.leadsService.create(createLeadDto, user._id.toString(), user);
    return { message: 'Lead created successfully', data: lead };
  }

  @Post('import')
  @Roles('admin', 'management', 'sales')
  async importLeads(@Body() body: { leads: any[] }, @CurrentUser() user: any) {
    const result = await this.leadsService.importLeads(body.leads || [], user._id.toString(), user);
    return { message: `${result.importedCount} Leads imported successfully`, data: result };
  }

  @Get()
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async findAll(@Query() query: any, @CurrentUser() user: any) {
    const result = await this.leadsService.findAll(query, user);
    return { message: 'Leads fetched successfully', data: result };
  }

  @Get('stats')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async getStats(@CurrentUser() user: any) {
    const stats = await this.leadsService.getStats(user);
    return { message: 'Lead stats', data: stats };
  }

  @Get('today-followups')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async getTodayFollowups(@CurrentUser() user: any) {
    const followups = await this.leadsService.getTodayFollowups(user);
    return { message: 'Today follow-ups', data: followups };
  }

  @Get('upcoming-reminders')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async getUpcomingReminders(@CurrentUser() user: any) {
    const reminders = await this.leadsService.getUpcomingReminders(user);
    return { message: 'Upcoming due reminders', data: reminders };
  }

  @Post(':id/reminder-outcome')
  @Roles('admin', 'management', 'sales')
  async logReminderOutcome(
    @Param('id') id: string,
    @Body() body: { note: string; nextFollowup?: string; status?: string },
    @CurrentUser() user: any,
  ) {
    const lead = await this.leadsService.logReminderOutcome(id, body, user);
    return { message: 'Reminder outcome logged successfully and notification sent to admin', data: lead };
  }

  @Get(':id')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async findOne(@Param('id') id: string) {
    const lead = await this.leadsService.findOne(id);
    return { message: 'Lead fetched', data: lead };
  }

  @Put(':id')
  @Roles('admin', 'management', 'sales')
  async update(@Param('id') id: string, @Body() updateLeadDto: UpdateLeadDto, @CurrentUser() user: any) {
    const lead = await this.leadsService.update(id, updateLeadDto, user?._id?.toString(), user);
    return { message: 'Lead updated', data: lead };
  }

  @Put(':id/status')
  @Roles('admin', 'management', 'sales')
  async updateStatus(
    @Param('id') id: string,
    @Body() body: { status: LeadStatus; lostReason?: string },
    @CurrentUser() user: any,
  ) {
    const lead = await this.leadsService.updateStatus(id, body.status, body.lostReason, user?._id?.toString());
    return { message: 'Lead status updated', data: lead };
  }

  @Put(':id/assign')
  @Roles('admin', 'management')
  async assign(@Param('id') id: string, @Body() body: { assignedTo: string }, @CurrentUser() user: any) {
    const lead = await this.leadsService.assign(id, body.assignedTo, user?._id?.toString());
    return { message: 'Lead assigned successfully', data: lead };
  }

  @Post(':id/followups')
  @Roles('admin', 'management', 'sales')
  async addFollowup(@Param('id') id: string, @Body() followupDto: CreateFollowupDto, @CurrentUser() user: any) {
    const lead = await this.leadsService.addFollowup(id, followupDto, user._id.toString());
    return { message: 'Follow-up added', data: lead };
  }

  @Post(':id/notes')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async addNote(@Param('id') id: string, @Body() body: { text: string }, @CurrentUser() user: any) {
    const lead = await this.leadsService.addNote(id, body.text, user._id.toString());
    return { message: 'Note added', data: lead };
  }

  @Post(':id/qualify')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async qualifyLead(
    @Param('id') id: string,
    @Body() dto: QualifyLeadDto,
    @CurrentUser() user: any,
  ) {
    const lead = await this.leadsService.qualifyLead(id, dto, user);
    return { message: dto.isQualified ? 'Lead qualified' : 'Qualification rubric updated', data: lead };
  }

  @Post(':id/appointment')
  @Roles('admin', 'management', 'sales', 'sub_admin')
  async bookAppointment(
    @Param('id') id: string,
    @Body() dto: BookAppointmentDto,
    @CurrentUser() user: any,
  ) {
    const lead = await this.leadsService.bookAppointment(id, dto, user);
    return { message: 'Appointment booked for lead', data: lead };
  }

  @Post('bulk-delete')
  @Roles('admin', 'management', 'sales')
  async bulkDelete(@Body() body: { ids: string[] }) {
    const result = await this.leadsService.bulkDelete(body.ids || []);
    return { message: `${result.count} Leads deleted successfully`, data: result };
  }

  @Delete(':id')
  @Roles('admin', 'management', 'sales')
  async remove(@Param('id') id: string) {
    await this.leadsService.remove(id);
    return { message: 'Lead deleted', data: null };
  }
}
