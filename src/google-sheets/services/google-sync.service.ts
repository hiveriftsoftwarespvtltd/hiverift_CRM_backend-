import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  Optional,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import * as crypto from 'crypto';
import { Lead, LeadDocument, LeadSource, LeadStatus } from '../../leads/schemas/lead.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import {
  GoogleConnection,
  GoogleConnectionDocument,
  GoogleConnectionStatus,
} from '../schemas/google-connection.schema';
import {
  GoogleLinkedSpreadsheet,
  GoogleLinkedSpreadsheetDocument,
} from '../schemas/google-linked-spreadsheet.schema';
import {
  GoogleSyncEvent,
  GoogleSyncEventDocument,
  SyncEventStatus,
} from '../schemas/google-sync-event.schema';
import {
  GoogleSyncConflict,
  GoogleSyncConflictDocument,
  ConflictResolutionStatus,
} from '../schemas/google-sync-conflict.schema';
import {
  GoogleSyncLog,
  GoogleSyncLogDocument,
} from '../schemas/google-sync-log.schema';
import {
  GoogleSheetLeadMapping,
  GoogleSheetLeadMappingDocument,
} from '../schemas/google-sheet-lead-mapping.schema';
import { GoogleOAuthService } from './google-oauth.service';
import { GoogleSpreadsheetsService } from './google-spreadsheets.service';
import { AuditService } from '../../audit/audit.service';
import { MarketingSyncService } from '../../marketing/services/marketing-sync.service';
import { AttributionEngineService } from '../../attribution/services/attribution-engine.service';
import { TouchpointCollectorService } from '../../attribution/services/touchpoint-collector.service';
import { WhatsappInboxService } from '../../whatsapp-campaigns/services/whatsapp-inbox.service';
import {
  normalizePhoneNumber,
  normalizeEmail,
  normalizeWebsite,
  parseSheetDate,
  coerceLeadStatus,
  coerceLeadSource,
  stripMetaTrackingPrefix,
  serializeLeadFieldForSheet,
} from '../utils/lead-field-normalizer.util';
import { generateGoogleAppsScriptCode } from '../utils/google-apps-script.generator';

const SYSTEM_MANAGED_FIELDS = new Set(['crm_lead_id', 'createdAt', 'updatedAt']);

@Injectable()
export class GoogleSyncService {
  private readonly logger = new Logger(GoogleSyncService.name);

  constructor(
    @InjectModel(Lead.name) private readonly leadModel: Model<LeadDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @InjectModel(GoogleConnection.name)
    private readonly connectionModel: Model<GoogleConnectionDocument>,
    @InjectModel(GoogleLinkedSpreadsheet.name)
    private readonly linkedModel: Model<GoogleLinkedSpreadsheetDocument>,
    @InjectModel(GoogleSyncEvent.name)
    private readonly eventModel: Model<GoogleSyncEventDocument>,
    @InjectModel(GoogleSyncConflict.name)
    private readonly conflictModel: Model<GoogleSyncConflictDocument>,
    @InjectModel(GoogleSyncLog.name)
    private readonly logModel: Model<GoogleSyncLogDocument>,
    @InjectModel(GoogleSheetLeadMapping.name)
    private readonly mappingModel: Model<GoogleSheetLeadMappingDocument>,
    private readonly oauthService: GoogleOAuthService,
    private readonly spreadsheetsService: GoogleSpreadsheetsService,
    private readonly configService: ConfigService,
    @Optional() private readonly auditService?: AuditService,
    @Optional() private readonly marketingSyncService?: MarketingSyncService,
    @Optional() private readonly attributionEngine?: AttributionEngineService,
    @Optional() private readonly touchpointCollector?: TouchpointCollectorService,
    @Optional() @Inject(forwardRef(() => WhatsappInboxService)) private readonly whatsappInboxService?: WhatsappInboxService,
  ) {}

  private columnIndexToLetter(index: number): string {
    let temp = index + 1;
    let letter = '';
    while (temp > 0) {
      const rem = (temp - 1) % 26;
      letter = String.fromCharCode(65 + rem) + letter;
      temp = Math.floor((temp - 1) / 26);
    }
    return letter || 'A';
  }

  private async appendLog(entry: {
    eventId: string;
    crmLeadId?: string;
    leadName?: string;
    sourceSystem: 'crm' | 'google_sheets';
    destinationSystem: 'google_sheets' | 'crm';
    linkedSpreadsheetId?: Types.ObjectId | string;
    spreadsheetId?: string;
    spreadsheetName?: string;
    worksheetName?: string;
    operation: string;
    changedFields?: Record<string, any>;
    status: string;
    responseDetails?: Record<string, any>;
    errorDetails?: string;
    durationMs?: number;
    actorUserId?: Types.ObjectId | string;
  }) {
    try {
      await new this.logModel({
        ...entry,
        changedFields: entry.changedFields || {},
      }).save();
    } catch (e: any) {
      this.logger.warn(`Could not persist sync log: ${e.message}`);
    }
  }

  private async doesLeadMatchScope(
    lead: any,
    sheet: GoogleLinkedSpreadsheetDocument,
  ): Promise<boolean> {
    const scope = sheet.leadScope || { mode: 'all' };
    const mode = scope.mode || 'all';
    if (mode === 'all') return true;
    if (mode === 'by_source') {
      const allowed = (scope.sources || []).map((s) => s.toLowerCase());
      return allowed.length === 0 || allowed.includes(String(lead.source || '').toLowerCase());
    }
    if (mode === 'by_status') {
      const allowed = (scope.statuses || []).map((s) => s.toLowerCase());
      return allowed.length === 0 || allowed.includes(String(lead.status || '').toLowerCase());
    }
    if (mode === 'by_assigned') {
      const assignedId = lead.assignedTo?._id
        ? String(lead.assignedTo._id)
        : lead.assignedTo
        ? String(lead.assignedTo)
        : '';
      return (scope.assignedEmployeeIds || []).includes(assignedId);
    }
    if (mode === 'manual') {
      const mapped = await this.mappingModel.exists({
        crmLeadId: lead.leadId,
        linkedSpreadsheetId: sheet._id,
      });
      return Boolean(mapped);
    }
    return true;
  }

  // =========================================================================
  // PHASE 2: CRM -> GOOGLE SHEETS OUTBOX ENQUEUE & PROCESSING
  // =========================================================================

  async enqueueCrmLeadChange(
    leadOrId: LeadDocument | string,
    operation: 'create' | 'update' | 'archive',
    changedFields: Record<string, any> = {},
    options?: {
      excludeSpreadsheetId?: string;
      userId?: string;
      userName?: string;
      correlationId?: string;
    },
  ) {
    if (this.configService.get<string>('GOOGLE_SYNC_ENABLED') === 'false') return [];

    const lead =
      typeof leadOrId === 'string'
        ? await this.leadModel.findById(leadOrId).populate('assignedTo', 'name email').lean()
        : await this.leadModel
            .findById((leadOrId as any)._id)
            .populate('assignedTo', 'name email')
            .lean();

    if (!lead || !lead.leadId) return [];

    const activeSheets = await this.linkedModel.find({
      syncEnabled: true,
      crmToSheetsEnabled: true,
      mappingValidated: true,
    });

    const maxRetries = Number(this.configService.get<string>('GOOGLE_SYNC_RETRY_LIMIT') || 5);
    const createdEvents: GoogleSyncEventDocument[] = [];
    const correlationId = options?.correlationId || `corr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    for (const sheet of activeSheets) {
      if (options?.excludeSpreadsheetId && sheet.spreadsheetId === options.excludeSpreadsheetId) {
        continue;
      }
      const inScope = await this.doesLeadMatchScope(lead, sheet);
      if (!inScope) continue;

      // Skip echo if all mapped field values already match lastSyncedValues from a recent Google Sheets write
      const mapping = await this.mappingModel
        .findOne({
          crmLeadId: lead.leadId,
          spreadsheetId: sheet.spreadsheetId,
          worksheetId: sheet.worksheetId,
        })
        .lean();

      const mappedSnapshot: Record<string, string> = {};
      for (const m of sheet.mappingConfiguration || []) {
        mappedSnapshot[m.crmField] = serializeLeadFieldForSheet(lead, m.crmField);
      }

      if (operation === 'update' && mapping?.lastSyncedValues) {
        const hasActualDiff = Object.keys(mappedSnapshot).some((k) => {
          if (k === 'updatedAt' || k === 'createdAt') return false;
          return String(mappedSnapshot[k] ?? '') !== String(mapping.lastSyncedValues[k] ?? '');
        });
        if (!hasActualDiff) continue;
      }

      const eventId = `evt_crm_${sheet.spreadsheetId.slice(0, 8)}_${lead.leadId}_${Date.now()}_${crypto
        .randomBytes(4)
        .toString('hex')}`;

      const evt = await new this.eventModel({
        eventId,
        correlationId,
        crmLeadId: lead.leadId,
        leadObjectId: lead._id,
        leadName: lead.name,
        sourceSystem: 'crm',
        destinationSystem: 'google_sheets',
        linkedSpreadsheetId: sheet._id,
        spreadsheetId: sheet.spreadsheetId,
        spreadsheetName: sheet.spreadsheetName,
        worksheetId: sheet.worksheetId,
        worksheetName: sheet.worksheetName,
        operation,
        changedFields: Object.keys(changedFields || {}).length ? changedFields : mappedSnapshot,
        rowValuesSnapshot: mappedSnapshot,
        eventTimestamp: new Date(),
        version: (lead as any).syncVersion || 1,
        status: SyncEventStatus.PENDING,
        maxRetries,
        triggeredBy:
          options?.userId && Types.ObjectId.isValid(options.userId)
            ? new Types.ObjectId(options.userId)
            : undefined,
        triggeredByName: options?.userName,
      }).save();

      await this.linkedModel.findByIdAndUpdate(sheet._id, {
        $inc: { pendingEventsCount: 1 },
      });
      createdEvents.push(evt);
    }

    return createdEvents;
  }

  async processCrmToSheetsEvent(event: GoogleSyncEventDocument): Promise<void> {
    const start = Date.now();
    const sheet = await this.linkedModel.findById(event.linkedSpreadsheetId);
    if (!sheet) {
      event.status = SyncEventStatus.SKIPPED;
      event.errorMessage = 'Linked spreadsheet configuration no longer exists';
      event.processedAt = new Date();
      await event.save();
      return;
    }

    const lead = await this.leadModel
      .findOne({ leadId: event.crmLeadId })
      .populate('assignedTo', 'name email')
      .lean();
    if (!lead) {
      event.status = SyncEventStatus.SKIPPED;
      event.errorMessage = `CRM Lead ${event.crmLeadId} not found`;
      event.processedAt = new Date();
      await event.save();
      await this.decrementPending(sheet._id);
      return;
    }

    try {
      const { accessToken } = await this.oauthService.getValidAccessToken(
        sheet.connectionId.toString(),
      );

      // 1. Read live headers from Row 1
      const { headers } = await this.spreadsheetsService.getWorksheetHeaders(
        sheet.connectionId.toString(),
        sheet.spreadsheetId,
        sheet.worksheetName,
      );

      const idMapping = (sheet.mappingConfiguration || []).find(
        (m) => m.crmField === 'crm_lead_id',
      );
      const idHeaderName = idMapping?.sheetColumn || 'crm_lead_id';
      const idColIdx = headers.findIndex(
        (h) => h.trim().toLowerCase() === idHeaderName.trim().toLowerCase(),
      );
      if (idColIdx === -1) {
        throw new Error(`Mandatory column "${idHeaderName}" not found in worksheet Row 1`);
      }

      // 2. Locate row purely by permanent crm_lead_id (immune to sorting/moving)
      const escapedSheet = sheet.worksheetName.replace(/'/g, "''");
      const idColLetter = this.columnIndexToLetter(idColIdx);
      const idColRange = encodeURIComponent(`'${escapedSheet}'!${idColLetter}:${idColLetter}`);
      const scanUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.spreadsheetId)}/values/${idColRange}`;
      const scanRes = await fetch(scanUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const scanJson: any = await scanRes.json().catch(() => ({}));
      if (!scanRes.ok) {
        throw new Error(scanJson?.error?.message || `Sheets API scan HTTP ${scanRes.status}`);
      }

      const idColValues: any[][] = scanJson.values || [];
      let targetRowNumber = -1;
      for (let i = 1; i < idColValues.length; i++) {
        if (String(idColValues[i]?.[0] || '').trim() === String(lead.leadId).trim()) {
          targetRowNumber = i + 1;
          break;
        }
      }

      // 3. Prepare serialized field values by column header index
      const syncedValuesSnapshot: Record<string, string> = {};
      const fieldTs: Record<string, string> = {};
      const nowIso = new Date().toISOString();

      const headerIndexMap = new Map<string, number>();
      headers.forEach((h, idx) => {
        if (h.trim()) headerIndexMap.set(h.trim().toLowerCase(), idx);
      });

      if (targetRowNumber > 1) {
        // Update only mapped columns in the exact existing row
        const batchData: Array<{ range: string; values: string[][] }> = [];
        for (const mapItem of sheet.mappingConfiguration || []) {
          const val = serializeLeadFieldForSheet(lead, mapItem.crmField);
          syncedValuesSnapshot[mapItem.crmField] = val;
          fieldTs[mapItem.crmField] = nowIso;

          const colIdx = headerIndexMap.get(mapItem.sheetColumn.trim().toLowerCase());
          if (colIdx !== undefined && colIdx >= 0) {
            const colLetter = this.columnIndexToLetter(colIdx);
            batchData.push({
              range: `'${escapedSheet}'!${colLetter}${targetRowNumber}`,
              values: [[val]],
            });
          }
        }

        if (batchData.length > 0) {
          const updateUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.spreadsheetId)}/values:batchUpdate`;
          const updRes = await fetch(updateUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              valueInputOption: 'USER_ENTERED',
              data: batchData,
            }),
          });
          const updJson: any = await updRes.json().catch(() => ({}));
          if (!updRes.ok) {
            throw new Error(updJson?.error?.message || `Sheets batchUpdate HTTP ${updRes.status}`);
          }
        }
      } else {
        // Append new row aligned with sheet headers
        const rowArr = new Array(Math.max(headers.length, 1)).fill('');
        for (const mapItem of sheet.mappingConfiguration || []) {
          const val = serializeLeadFieldForSheet(lead, mapItem.crmField);
          syncedValuesSnapshot[mapItem.crmField] = val;
          fieldTs[mapItem.crmField] = nowIso;

          const colIdx = headerIndexMap.get(mapItem.sheetColumn.trim().toLowerCase());
          if (colIdx !== undefined && colIdx >= 0) {
            rowArr[colIdx] = val;
          }
        }

        const appendRange = encodeURIComponent(`'${escapedSheet}'!A1`);
        const appendUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.spreadsheetId)}/values/${appendRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
        const appRes = await fetch(appendUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [rowArr] }),
        });
        const appJson: any = await appRes.json().catch(() => ({}));
        if (!appRes.ok) {
          throw new Error(appJson?.error?.message || `Sheets append HTTP ${appRes.status}`);
        }

        const updatedRange: string = appJson?.updates?.updatedRange || '';
        const rowMatch = updatedRange.match(/![A-Z]+(\d+)/i);
        targetRowNumber = rowMatch ? parseInt(rowMatch[1], 10) : idColValues.length + 1;
      }

      // 4. Update permanent mapping locator cache & synced snapshot
      await this.mappingModel.findOneAndUpdate(
        {
          crmLeadId: lead.leadId,
          spreadsheetId: sheet.spreadsheetId,
          worksheetId: sheet.worksheetId,
        },
        {
          $set: {
            leadObjectId: lead._id,
            linkedSpreadsheetId: sheet._id,
            worksheetName: sheet.worksheetName,
            lastKnownRowNumber: targetRowNumber > 0 ? targetRowNumber : undefined,
            lastSyncedVersion: (lead as any).syncVersion || 1,
            lastSyncedValues: syncedValuesSnapshot,
            fieldTimestamps: fieldTs,
            lastSyncedAt: new Date(),
            lastSyncOrigin: 'crm',
            archivedStatus: (lead as any).isArchived ? 'archived' : 'active',
          },
        },
        { upsert: true, returnDocument: 'after' },
      );

      event.status = SyncEventStatus.SUCCESS;
      event.processedAt = new Date();
      event.errorMessage = undefined;
      event.errorCode = undefined;
      event.workerLockedUntil = undefined;
      await event.save();

      await this.linkedModel.findByIdAndUpdate(sheet._id, {
        $set: { lastSuccessfulSyncAt: new Date(), syncStatus: 'active', lastError: undefined },
        $inc: { pendingEventsCount: -1 },
      });

      await this.appendLog({
        eventId: event.eventId,
        crmLeadId: lead.leadId,
        leadName: lead.name,
        sourceSystem: 'crm',
        destinationSystem: 'google_sheets',
        linkedSpreadsheetId: sheet._id,
        spreadsheetId: sheet.spreadsheetId,
        spreadsheetName: sheet.spreadsheetName,
        worksheetName: sheet.worksheetName,
        operation: event.operation,
        changedFields: event.changedFields,
        status: SyncEventStatus.SUCCESS,
        responseDetails: { rowNumber: targetRowNumber },
        durationMs: Date.now() - start,
      });
    } catch (err: any) {
      await this.handleOutboundFailure(event, sheet, err, Date.now() - start);
    }
  }

  private async decrementPending(sheetId: Types.ObjectId) {
    await this.linkedModel.updateOne(
      { _id: sheetId, pendingEventsCount: { $gt: 0 } },
      { $inc: { pendingEventsCount: -1 } },
    );
  }

  private async handleOutboundFailure(
    event: GoogleSyncEventDocument,
    sheet: GoogleLinkedSpreadsheetDocument,
    err: any,
    durationMs: number,
  ) {
    const msg = String(err?.message || 'Google Sheets sync error');
    const isDisconnected =
      msg.toLowerCase().includes('disconnected') ||
      msg.toLowerCase().includes('authorization error') ||
      msg.toLowerCase().includes('revoked');

    event.errorMessage = msg;
    event.errorCode = isDisconnected
      ? 'OAUTH_DISCONNECTED'
      : msg.includes('429') || msg.toLowerCase().includes('quota')
      ? 'QUOTA_EXCEEDED'
      : 'SHEETS_API_ERROR';
    event.workerLockedUntil = undefined;

    if (isDisconnected) {
      // Keep event pending until Admin reconnects Google account
      event.status = SyncEventStatus.PENDING;
      event.nextRetryAt = new Date(Date.now() + 5 * 60 * 1000);
      await event.save();
      await this.linkedModel.findByIdAndUpdate(sheet._id, {
        $set: { syncStatus: 'paused', lastError: msg },
      });
    } else if ((event.retryCount || 0) < (event.maxRetries || 5)) {
      event.retryCount = (event.retryCount || 0) + 1;
      const backoffMs = Math.pow(2, event.retryCount - 1) * 30 * 1000;
      event.status = SyncEventStatus.PENDING;
      event.nextRetryAt = new Date(Date.now() + backoffMs);
      await event.save();
    } else {
      event.status = SyncEventStatus.FAILED;
      event.processedAt = new Date();
      await event.save();
      await this.linkedModel.findByIdAndUpdate(sheet._id, {
        $inc: { failedEventsCount: 1, pendingEventsCount: -1 },
        $set: { lastError: msg },
      });
    }

    await this.appendLog({
      eventId: event.eventId,
      crmLeadId: event.crmLeadId,
      leadName: event.leadName,
      sourceSystem: 'crm',
      destinationSystem: 'google_sheets',
      linkedSpreadsheetId: sheet._id,
      spreadsheetId: sheet.spreadsheetId,
      spreadsheetName: sheet.spreadsheetName,
      worksheetName: sheet.worksheetName,
      operation: event.operation,
      changedFields: event.changedFields,
      status: event.status,
      errorDetails: msg,
      durationMs,
    });
  }

  // =========================================================================
  // PHASE 3 & 4: GOOGLE SHEETS -> CRM WEBHOOK (SINGLE + BULK + CONFLICTS)
  // =========================================================================

  verifyWebhookAuth(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ) {
    const configuredSecret = (
      this.configService.get<string>('GOOGLE_WEBHOOK_SECRET') || ''
    ).trim();
    if (!configuredSecret) {
      throw new UnauthorizedException('GOOGLE_WEBHOOK_SECRET is not configured on server');
    }

    const sigHeader = String(
      headers['x-hiverift-signature'] || headers['X-HiveRift-Signature'] || '',
    ).trim();
    const tsHeader = String(
      headers['x-hiverift-timestamp'] || headers['X-HiveRift-Timestamp'] || '',
    ).trim();
    const secretHeader = String(
      headers['x-hiverift-secret'] || headers['X-HiveRift-Secret'] || '',
    ).trim();

    if (sigHeader && tsHeader) {
      const tsNum = Number(tsHeader);
      const nowSec = Math.floor(Date.now() / 1000);
      if (isNaN(tsNum) || Math.abs(nowSec - tsNum) > 600) {
        throw new UnauthorizedException('Webhook timestamp expired or invalid (replay guard)');
      }
      const expected = crypto
        .createHmac('sha256', configuredSecret)
        .update(`${tsHeader}.${rawBody}`)
        .digest('hex');

      const a = Buffer.from(sigHeader);
      const b = Buffer.from(expected);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
      throw new UnauthorizedException('Invalid Google Sheets webhook HMAC signature');
    }

    if (secretHeader && secretHeader === configuredSecret) {
      return true;
    }

    throw new UnauthorizedException('Missing or invalid webhook authentication credentials');
  }

  async processWebhookBatch(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    payload: any,
  ) {
    this.verifyWebhookAuth(headers, rawBody);

    const spreadsheetId = String(payload?.spreadsheet_id || '').trim();
    const worksheetName = String(payload?.worksheet_name || '').trim();
    const worksheetId = String(payload?.worksheet_id || '').trim();
    const rows: any[] = Array.isArray(payload?.rows) ? payload.rows : [];

    if (!spreadsheetId || rows.length === 0) {
      throw new BadRequestException('Invalid webhook payload: spreadsheet_id and rows required');
    }

    const sheet = await this.linkedModel.findOne({
      spreadsheetId,
      ...(worksheetName ? { worksheetName } : worksheetId ? { worksheetId } : {}),
    });

    if (!sheet) {
      throw new NotFoundException(`Spreadsheet ${spreadsheetId} (${worksheetName}) is not linked`);
    }
    if (!sheet.syncEnabled || !sheet.sheetsToCrmEnabled) {
      return {
        processed: 0,
        skipped: rows.length,
        results: rows.map((r) => ({
          eventId: r.eventId,
          rowNumber: r.rowNumber,
          crm_lead_id: r.crm_lead_id || null,
          status: 'skipped',
          message: 'Sheets -> CRM sync is currently paused/disabled',
        })),
      };
    }

    const headerToCrmMap = new Map<string, string>();
    for (const m of sheet.mappingConfiguration || []) {
      if (m.sheetColumn && m.crmField) {
        headerToCrmMap.set(m.sheetColumn.trim().toLowerCase(), m.crmField);
      }
    }

    const results: any[] = [];
    for (const rowEvt of rows) {
      const resItem = await this.processSingleInboundRow(sheet, rowEvt, headerToCrmMap);
      results.push(resItem);
    }

    await this.linkedModel.findByIdAndUpdate(sheet._id, {
      $set: { lastSuccessfulSyncAt: new Date(), syncStatus: 'active' },
    });

    return {
      processed: results.filter((r) => r.status === 'success').length,
      conflicts: results.filter((r) => r.status === 'conflict').length,
      failed: results.filter((r) => r.status === 'failed' || r.status === 'quarantined').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      results,
    };
  }

  private extractCrmFieldsFromRow(
    rowValues: Record<string, any>,
    headerToCrmMap: Map<string, string>,
  ): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [colName, val] of Object.entries(rowValues || {})) {
      const crmField = headerToCrmMap.get(colName.trim().toLowerCase());
      if (crmField) {
        out[crmField] = val;
      }
    }
    return out;
  }

  private async processSingleInboundRow(
    sheet: GoogleLinkedSpreadsheetDocument,
    rowEvt: any,
    headerToCrmMap: Map<string, string>,
  ) {
    const start = Date.now();
    const eventId = String(
      rowEvt?.eventId ||
        `evt_gs_${sheet.spreadsheetId.slice(0, 6)}_${rowEvt?.rowNumber || 0}_${Date.now()}`,
    );

    // 1. Idempotency check — ignore repeated event delivery
    const existingEvent = await this.eventModel.findOne({ eventId }).lean();
    if (existingEvent && existingEvent.status !== SyncEventStatus.FAILED) {
      return {
        eventId,
        rowNumber: rowEvt?.rowNumber,
        crm_lead_id: existingEvent.crmLeadId || rowEvt?.crm_lead_id || null,
        status: 'skipped',
        message: 'Duplicate webhook event ignored cleanly',
      };
    }

    const mappedRaw = this.extractCrmFieldsFromRow(rowEvt?.values || {}, headerToCrmMap);
    const changedRaw = this.extractCrmFieldsFromRow(
      rowEvt?.changedFields || rowEvt?.values || {},
      headerToCrmMap,
    );
    const incomingLeadId = String(rowEvt?.crm_lead_id || mappedRaw.crm_lead_id || '').trim();
    const sheetsTimestamp = rowEvt?.eventTimestamp ? new Date(rowEvt.eventTimestamp) : new Date();

    try {
      // 2. Validate & normalize fields (never corrupt CRM with invalid phone/email/date)
      const cleaned: Record<string, any> = {};
      if (mappedRaw.name !== undefined) cleaned.name = String(mappedRaw.name || '').trim();

      if (mappedRaw.phone !== undefined) {
        const ph = normalizePhoneNumber(mappedRaw.phone);
        if (!ph.valid) {
          throw new Error(ph.reason || 'Invalid mobile number');
        }
        cleaned.phone = ph.normalized;
      }

      if (mappedRaw.email !== undefined) {
        const em = normalizeEmail(mappedRaw.email);
        if (!em.valid) throw new Error(em.reason || 'Invalid email');
        if (em.normalized) cleaned.email = em.normalized;
      }

      if (mappedRaw.website !== undefined) {
        const ws = normalizeWebsite(mappedRaw.website);
        if (!ws.valid) throw new Error(ws.reason || 'Invalid website URL');
        if (ws.normalized) cleaned.website = ws.normalized;
      }

      if (mappedRaw.nextFollowup !== undefined && String(mappedRaw.nextFollowup).trim() !== '') {
        const dt = parseSheetDate(mappedRaw.nextFollowup);
        if (!dt.valid) throw new Error(dt.reason || 'Invalid follow-up date');
        cleaned.nextFollowup = dt.date;
      }

      if (mappedRaw.company !== undefined) cleaned.company = String(mappedRaw.company || '').trim();
      if (mappedRaw.city !== undefined) cleaned.city = String(mappedRaw.city || '').trim();
      if (mappedRaw.requirement !== undefined)
        cleaned.requirement = String(mappedRaw.requirement || '').trim();
      if (mappedRaw.priority !== undefined && String(mappedRaw.priority).trim()) {
        cleaned.priority = String(mappedRaw.priority).trim().toLowerCase();
      }
      if (mappedRaw.source !== undefined && String(mappedRaw.source).trim()) {
        cleaned.source = coerceLeadSource(mappedRaw.source);
      }
      if (mappedRaw.status !== undefined && String(mappedRaw.status).trim()) {
        const st = coerceLeadStatus(mappedRaw.status);
        if (st) cleaned.status = st;
      }

      // Meta / Google Ad attribution & external Lead ID normalization
      const metaLeadIdClean = stripMetaTrackingPrefix(mappedRaw.metaLeadId);
      if (metaLeadIdClean) cleaned.metaLeadId = metaLeadIdClean;
      if (mappedRaw.platform !== undefined && String(mappedRaw.platform).trim()) {
        cleaned.platform = String(mappedRaw.platform).trim();
      }
      const campaignIdClean = stripMetaTrackingPrefix(mappedRaw.campaignId);
      if (campaignIdClean) cleaned.campaignId = campaignIdClean;
      if (mappedRaw.campaignName !== undefined && String(mappedRaw.campaignName).trim()) {
        cleaned.campaignName = String(mappedRaw.campaignName).trim();
      }
      const adSetIdClean = stripMetaTrackingPrefix(mappedRaw.adSetId);
      if (adSetIdClean) cleaned.adSetId = adSetIdClean;
      if (mappedRaw.adSetName !== undefined && String(mappedRaw.adSetName).trim()) {
        cleaned.adSetName = String(mappedRaw.adSetName).trim();
      }
      const adIdClean = stripMetaTrackingPrefix(mappedRaw.adId);
      if (adIdClean) cleaned.adId = adIdClean;
      if (mappedRaw.adName !== undefined && String(mappedRaw.adName).trim()) {
        cleaned.adName = String(mappedRaw.adName).trim();
      }
      const formIdClean = stripMetaTrackingPrefix(mappedRaw.formId);
      if (formIdClean) cleaned.formId = formIdClean;
      if (mappedRaw.formName !== undefined && String(mappedRaw.formName).trim()) {
        cleaned.formName = String(mappedRaw.formName).trim();
      }

      // Resolve assignedTo (by email or exact user name)
      if (mappedRaw.assignedTo !== undefined && String(mappedRaw.assignedTo).trim()) {
        const rawAssignee = String(mappedRaw.assignedTo).trim();
        if (Types.ObjectId.isValid(rawAssignee)) {
          cleaned.assignedTo = new Types.ObjectId(rawAssignee);
        } else {
          const userDoc = await this.userModel
            .findOne({
              $or: [
                { email: rawAssignee.toLowerCase() },
                { name: new RegExp(`^${rawAssignee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
              ],
            })
            .select('_id')
            .lean();
          if (userDoc) cleaned.assignedTo = userDoc._id;
        }
      }

      // 3A. EXISTING LEAD BY PERMANENT crm_lead_id
      if (incomingLeadId) {
        const existingLead = await this.leadModel
          .findOne({ leadId: incomingLeadId })
          .populate('assignedTo', 'name email');
        if (!existingLead) {
          throw new Error(`CRM Lead ID "${incomingLeadId}" does not exist in HiveRift CRM`);
        }

        const mapping = await this.mappingModel.findOne({
          crmLeadId: existingLead.leadId,
          spreadsheetId: sheet.spreadsheetId,
          worksheetId: sheet.worksheetId,
        });

        const lastSynced = mapping?.lastSyncedValues || {};
        const fieldsToCheck = Object.keys(changedRaw).filter((f) => !SYSTEM_MANAGED_FIELDS.has(f));
        const conflictsDetected: string[] = [];
        const updatesToApply: Record<string, any> = {};

        for (const field of fieldsToCheck) {
          if (field === 'notes') {
            const incomingNote = String(mappedRaw.notes || '').trim();
            const prevNote = String(lastSynced.notes || '').trim();
            if (incomingNote && incomingNote !== prevNote) {
              const latestExistingNote =
                existingLead.notes?.[existingLead.notes.length - 1]?.text || '';
              if (
                latestExistingNote &&
                prevNote &&
                latestExistingNote !== prevNote &&
                incomingNote !== latestExistingNote
              ) {
                conflictsDetected.push('notes');
                await this.createConflictRecord({
                  eventId,
                  lead: existingLead,
                  sheet,
                  fieldName: 'notes',
                  crmValue: latestExistingNote,
                  googleSheetsValue: incomingNote,
                  previousSyncedValue: prevNote,
                  sheetsTimestamp,
                });
              } else {
                existingLead.notes.push({
                  _id: new Types.ObjectId(),
                  text: incomingNote,
                  createdAt: new Date(),
                } as any);
              }
            }
            continue;
          }

          if (!(field in cleaned) && cleaned[field] === undefined) continue;

          const currentCrmSerialized = serializeLeadFieldForSheet(existingLead, field);
          const incomingSerialized = String(mappedRaw[field] ?? '').trim();
          const prevSyncedSerialized = String(lastSynced[field] ?? '');

          if (incomingSerialized === currentCrmSerialized) continue; // No actual difference

          // Field-level conflict check: both CRM & Sheets changed same field since last sync
          const crmChangedSinceSync =
            mapping &&
            prevSyncedSerialized !== '' &&
            currentCrmSerialized !== prevSyncedSerialized;

          if (crmChangedSinceSync) {
            conflictsDetected.push(field);
            await this.createConflictRecord({
              eventId,
              lead: existingLead,
              sheet,
              fieldName: field,
              crmValue: currentCrmSerialized,
              googleSheetsValue: incomingSerialized,
              previousSyncedValue: prevSyncedSerialized,
              sheetsTimestamp,
            });
            continue;
          }

          updatesToApply[field] = cleaned[field];
        }

        // Duplicate check if phone/email changed
        if (updatesToApply.phone) {
          const dupPhone = await this.leadModel.findOne({
            _id: { $ne: existingLead._id },
            phone: new RegExp(String(updatesToApply.phone).replace(/\D/g, '').slice(-10)),
          });
          if (dupPhone) {
            throw new Error(
              `Duplicate mobile number ${updatesToApply.phone} already belongs to ${dupPhone.leadId}`,
            );
          }
        }
        if (updatesToApply.email) {
          const dupEmail = await this.leadModel.findOne({
            _id: { $ne: existingLead._id },
            email: updatesToApply.email,
          });
          if (dupEmail) {
            throw new Error(
              `Duplicate email ${updatesToApply.email} already belongs to ${dupEmail.leadId}`,
            );
          }
        }
        if (updatesToApply.metaLeadId) {
          const dupMeta = await this.leadModel.findOne({
            _id: { $ne: existingLead._id },
            metaLeadId: updatesToApply.metaLeadId,
          });
          if (dupMeta) {
            throw new Error(
              `Duplicate External/Meta Lead ID ${updatesToApply.metaLeadId} already belongs to ${dupMeta.leadId}`,
            );
          }
        }

        Object.assign(existingLead, updatesToApply);
        existingLead.syncVersion = ((existingLead as any).syncVersion || 1) + 1;
        await existingLead.save();
        if (Object.keys(updatesToApply).length > 0) {
          this.marketingSyncService?.enqueueSync(existingLead);
        }

        // Update locator + synced baseline (loop prevention: echo back to originating sheet skipped)
        const newSnapshot: Record<string, string> = {};
        for (const m of sheet.mappingConfiguration || []) {
          newSnapshot[m.crmField] = serializeLeadFieldForSheet(existingLead, m.crmField);
        }
        await this.mappingModel.findOneAndUpdate(
          {
            crmLeadId: existingLead.leadId,
            spreadsheetId: sheet.spreadsheetId,
            worksheetId: sheet.worksheetId,
          },
          {
            $set: {
              leadObjectId: existingLead._id,
              linkedSpreadsheetId: sheet._id,
              worksheetName: sheet.worksheetName,
              lastKnownRowNumber: rowEvt?.rowNumber,
              lastSyncedVersion: existingLead.syncVersion,
              lastSyncedValues: newSnapshot,
              lastSyncedAt: new Date(),
              lastSyncOrigin: 'google_sheets',
              archivedStatus: existingLead.isArchived ? 'archived' : 'active',
            },
          },
          { upsert: true },
        );

        // Propagate update to OTHER linked spreadsheets if multiple exist
        if (Object.keys(updatesToApply).length > 0) {
          await this.enqueueCrmLeadChange(existingLead, 'update', updatesToApply, {
            excludeSpreadsheetId: sheet.spreadsheetId,
          });
        }

        const finalStatus =
          conflictsDetected.length > 0 && Object.keys(updatesToApply).length === 0
            ? SyncEventStatus.CONFLICT
            : SyncEventStatus.SUCCESS;

        await this.recordInboundEventAndLog({
          eventId,
          crmLeadId: existingLead.leadId,
          leadObjectId: existingLead._id,
          leadName: existingLead.name,
          sheet,
          operation: 'update',
          changedFields: updatesToApply,
          status: finalStatus,
          errorMessage:
            conflictsDetected.length > 0
              ? `Conflicts flagged on field(s): ${conflictsDetected.join(', ')}`
              : undefined,
          durationMs: Date.now() - start,
        });

        return {
          eventId,
          rowNumber: rowEvt?.rowNumber,
          crm_lead_id: existingLead.leadId,
          status: finalStatus,
          conflicts: conflictsDetected,
          message:
            conflictsDetected.length > 0
              ? `Merged safe fields; conflict flagged for: ${conflictsDetected.join(', ')}`
              : 'CRM lead updated',
        };
      }

      // 3B. NEW LEAD FROM GOOGLE SHEETS (NO crm_lead_id YET)
      if (!cleaned.name) throw new Error('Full Name is required to create a CRM lead');
      if (!cleaned.phone) throw new Error('Valid Mobile Number is required to create a CRM lead');

      const phoneDigits = String(cleaned.phone).replace(/\D/g, '').slice(-10);
      const dupConditions: any[] = [
        { phone: { $regex: new RegExp(phoneDigits) } },
        { whatsapp: { $regex: new RegExp(phoneDigits) } },
      ];
      if (cleaned.email) {
        dupConditions.push({ email: cleaned.email });
      }
      if (cleaned.metaLeadId) {
        dupConditions.push({ metaLeadId: cleaned.metaLeadId });
      }
      const existingDup = await this.leadModel.findOne({ $or: dupConditions }).lean();
      if (existingDup) {
        throw new Error(
          `Duplicate lead detected: phone/email/Meta Lead ID already exists in ${existingDup.leadId} (${existingDup.name})`,
        );
      }

      const fallbackCreator = await this.userModel
        .findOne({ role: { $in: ['super_admin', 'superadmin', 'admin'] }, isActive: true })
        .select('_id')
        .lean();

      const platformLower = String(cleaned.platform || '').toLowerCase();
      const inferredSource =
        cleaned.source ||
        (cleaned.metaLeadId || ['fb', 'ig', 'facebook', 'instagram', 'meta'].includes(platformLower)
          ? LeadSource.META
          : ['google', 'google_ads'].includes(platformLower)
            ? LeadSource.GOOGLE
            : LeadSource.OTHER);

      const newLeadPayload: any = {
        name: cleaned.name,
        phone: cleaned.phone,
        whatsapp: cleaned.phone,
        email: cleaned.email,
        company: cleaned.company,
        website: cleaned.website,
        city: cleaned.city,
        requirement: cleaned.requirement,
        source: inferredSource,
        platform: cleaned.platform,
        metaLeadId: cleaned.metaLeadId,
        campaignId: cleaned.campaignId,
        campaignName: cleaned.campaignName,
        adSetId: cleaned.adSetId,
        adSetName: cleaned.adSetName,
        adId: cleaned.adId,
        adName: cleaned.adName,
        formId: cleaned.formId,
        formName: cleaned.formName,
        status: cleaned.status || (cleaned.assignedTo ? LeadStatus.ASSIGNED : LeadStatus.NEW),
        priority: cleaned.priority || 'medium',
        nextFollowup: cleaned.nextFollowup,
        assignedTo: cleaned.assignedTo,
        createdBy: sheet.createdBy || fallbackCreator?._id,
        syncVersion: 1,
        notes: mappedRaw.notes
          ? [
              {
                _id: new Types.ObjectId(),
                text: String(mappedRaw.notes).trim(),
                createdAt: new Date(),
              },
            ]
          : [],
      };

      const savedLead = await new this.leadModel(newLeadPayload).save();
      if (this.whatsappInboxService) {
        setImmediate(() => {
          void this.whatsappInboxService!
            .sendAutoWelcomeFollowupTemplate(savedLead)
            .catch(() => {});
        });
      }
      this.marketingSyncService?.enqueueSync(savedLead);
      if (this.attributionEngine) {
        void this.attributionEngine
          .attachAttributionToLead({
            lead: savedLead,
            originType: 'google_sheets_import',
          })
          .catch(() => {});
      }
      if (this.touchpointCollector) {
        void this.touchpointCollector
          .recordConversionEvent({
            eventId: `generate_lead_${savedLead.leadId}_sheet`,
            eventName: 'generate_lead',
            eventOrigin: 'crm_server',
            leadObjectId: savedLead._id,
            crmLeadId: savedLead.leadId,
            source: savedLead.utmSource || savedLead.source,
            medium: savedLead.utmMedium,
            campaign: savedLead.utmCampaign || savedLead.campaignName,
          })
          .catch(() => {});
      }

      const snapshot: Record<string, string> = {};
      for (const m of sheet.mappingConfiguration || []) {
        snapshot[m.crmField] = serializeLeadFieldForSheet(savedLead, m.crmField);
      }

      await this.mappingModel.findOneAndUpdate(
        {
          crmLeadId: savedLead.leadId,
          spreadsheetId: sheet.spreadsheetId,
          worksheetId: sheet.worksheetId,
        },
        {
          $set: {
            leadObjectId: savedLead._id,
            linkedSpreadsheetId: sheet._id,
            worksheetName: sheet.worksheetName,
            lastKnownRowNumber: rowEvt?.rowNumber,
            lastSyncedVersion: 1,
            lastSyncedValues: snapshot,
            lastSyncedAt: new Date(),
            lastSyncOrigin: 'google_sheets',
            archivedStatus: 'active',
          },
        },
        { upsert: true },
      );

      // Sync to other spreadsheets (not back to the originating sheet!)
      await this.enqueueCrmLeadChange(savedLead, 'create', snapshot, {
        excludeSpreadsheetId: sheet.spreadsheetId,
      });

      await this.recordInboundEventAndLog({
        eventId,
        crmLeadId: savedLead.leadId,
        leadObjectId: savedLead._id,
        leadName: savedLead.name,
        sheet,
        operation: 'create',
        changedFields: snapshot,
        status: SyncEventStatus.SUCCESS,
        durationMs: Date.now() - start,
      });

      return {
        eventId,
        rowNumber: rowEvt?.rowNumber,
        crm_lead_id: savedLead.leadId,
        status: 'success',
        message: `Created CRM Lead ${savedLead.leadId}`,
      };
    } catch (err: any) {
      const msg = String(err?.message || 'Inbound Google Sheets sync failed');
      const isValidation =
        msg.includes('Invalid') ||
        msg.includes('required') ||
        msg.includes('Duplicate') ||
        msg.includes('does not exist');

      await this.recordInboundEventAndLog({
        eventId,
        crmLeadId: incomingLeadId || undefined,
        leadName: mappedRaw.name,
        sheet,
        operation: incomingLeadId ? 'update' : 'create',
        changedFields: changedRaw,
        status: isValidation ? SyncEventStatus.QUARANTINED : SyncEventStatus.FAILED,
        errorMessage: msg,
        durationMs: Date.now() - start,
      });

      return {
        eventId,
        rowNumber: rowEvt?.rowNumber,
        crm_lead_id: incomingLeadId || null,
        status: isValidation ? 'quarantined' : 'failed',
        message: msg,
      };
    }
  }

  private async createConflictRecord(params: {
    eventId: string;
    lead: LeadDocument;
    sheet: GoogleLinkedSpreadsheetDocument;
    fieldName: string;
    crmValue: string;
    googleSheetsValue: string;
    previousSyncedValue: string;
    sheetsTimestamp: Date;
  }) {
    const conflictId = `CONF-${new Date().toISOString().slice(0, 7).replace('-', '')}-${crypto
      .randomBytes(3)
      .toString('hex')
      .toUpperCase()}`;

    await new this.conflictModel({
      conflictId,
      eventId: params.eventId,
      crmLeadId: params.lead.leadId,
      leadObjectId: params.lead._id,
      leadName: params.lead.name,
      linkedSpreadsheetId: params.sheet._id,
      spreadsheetId: params.sheet.spreadsheetId,
      spreadsheetName: params.sheet.spreadsheetName,
      worksheetId: params.sheet.worksheetId,
      worksheetName: params.sheet.worksheetName,
      fieldName: params.fieldName,
      crmValue: params.crmValue,
      googleSheetsValue: params.googleSheetsValue,
      previousSyncedValue: params.previousSyncedValue,
      crmVersion: (params.lead as any).syncVersion || 1,
      crmTimestamp: (params.lead as any).updatedAt || new Date(),
      sheetsTimestamp: params.sheetsTimestamp,
      resolutionStatus: ConflictResolutionStatus.PENDING,
    }).save();
  }

  private async recordInboundEventAndLog(params: {
    eventId: string;
    crmLeadId?: string;
    leadObjectId?: Types.ObjectId;
    leadName?: string;
    sheet: GoogleLinkedSpreadsheetDocument;
    operation: string;
    changedFields: Record<string, any>;
    status: string;
    errorMessage?: string;
    durationMs: number;
  }) {
    await this.eventModel.findOneAndUpdate(
      { eventId: params.eventId },
      {
        $set: {
          eventId: params.eventId,
          crmLeadId: params.crmLeadId,
          leadObjectId: params.leadObjectId,
          leadName: params.leadName,
          sourceSystem: 'google_sheets',
          destinationSystem: 'crm',
          linkedSpreadsheetId: params.sheet._id,
          spreadsheetId: params.sheet.spreadsheetId,
          spreadsheetName: params.sheet.spreadsheetName,
          worksheetId: params.sheet.worksheetId,
          worksheetName: params.sheet.worksheetName,
          operation: params.operation,
          changedFields: params.changedFields,
          status: params.status,
          errorMessage: params.errorMessage,
          processedAt: new Date(),
        },
      },
      { upsert: true },
    );

    if (params.status === SyncEventStatus.FAILED || params.status === SyncEventStatus.QUARANTINED) {
      await this.linkedModel.findByIdAndUpdate(params.sheet._id, {
        $inc: { failedEventsCount: 1 },
      });
    }

    await this.appendLog({
      eventId: params.eventId,
      crmLeadId: params.crmLeadId,
      leadName: params.leadName,
      sourceSystem: 'google_sheets',
      destinationSystem: 'crm',
      linkedSpreadsheetId: params.sheet._id,
      spreadsheetId: params.sheet.spreadsheetId,
      spreadsheetName: params.sheet.spreadsheetName,
      worksheetName: params.sheet.worksheetName,
      operation: params.operation,
      changedFields: params.changedFields,
      status: params.status,
      errorDetails: params.errorMessage,
      durationMs: params.durationMs,
    });
  }

  // =========================================================================
  // PHASE 4 & 5: RECONCILIATION, MANUAL SYNC NOW, CONFLICTS, RETRIES & ADMIN API
  // =========================================================================

  async syncNow(linkedId: string, user?: any) {
    const sheet = await this.linkedModel.findById(linkedId);
    if (!sheet) throw new NotFoundException('Linked spreadsheet not found');
    if (!sheet.mappingValidated) {
      throw new BadRequestException('Please configure and validate column mapping before syncing.');
    }

    const { accessToken } = await this.oauthService.getValidAccessToken(
      sheet.connectionId.toString(),
    );

    // 1. Read live rows from sheet
    const escapedSheet = sheet.worksheetName.replace(/'/g, "''");
    const range = encodeURIComponent(`'${escapedSheet}'!A1:ZZ`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheet.spreadsheetId)}/values/${range}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new BadRequestException(data?.error?.message || 'Failed to read Google Sheet rows');
    }

    const values: any[][] = data.values || [];
    const headers: string[] = (values[0] || []).map((h) => String(h || '').trim());
    const idColIdx = headers.findIndex((h) => h.toLowerCase() === 'crm_lead_id');
    if (idColIdx === -1) {
      throw new BadRequestException('Mandatory crm_lead_id column missing in Row 1.');
    }

    // Detect sheet row IDs present
    const presentSheetIds = new Set<string>();
    for (let r = 1; r < values.length; r++) {
      const idVal = String(values[r]?.[idColIdx] || '').trim();
      if (idVal) presentSheetIds.add(idVal);
    }

    // 2. Detect deleted/missing rows in Google Sheet WITHOUT hard-deleting CRM Leads
    const existingMappings = await this.mappingModel.find({
      linkedSpreadsheetId: sheet._id,
      archivedStatus: 'active',
    });

    let missingFlagged = 0;
    for (const map of existingMappings) {
      if (!presentSheetIds.has(map.crmLeadId)) {
        map.archivedStatus = 'sheet_row_missing';
        await map.save();
        missingFlagged++;

        const evtId = `evt_missing_${sheet.spreadsheetId.slice(0, 6)}_${map.crmLeadId}_${Date.now()}`;
        await new this.eventModel({
          eventId: evtId,
          crmLeadId: map.crmLeadId,
          leadObjectId: map.leadObjectId,
          sourceSystem: 'google_sheets',
          destinationSystem: 'crm',
          linkedSpreadsheetId: sheet._id,
          spreadsheetId: sheet.spreadsheetId,
          spreadsheetName: sheet.spreadsheetName,
          worksheetName: sheet.worksheetName,
          operation: 'row_missing',
          status: SyncEventStatus.QUARANTINED,
          errorMessage: `Row for ${map.crmLeadId} disappeared from Google Sheet. CRM lead preserved (no auto-delete).`,
          processedAt: new Date(),
        }).save();
      }
    }

    // 3. Queue any in-scope CRM leads that are missing or drifted from the sheet
    let queuedCount = 0;
    if (sheet.crmToSheetsEnabled) {
      const crmLeads = await this.leadModel
        .find({ isArchived: { $ne: true } })
        .populate('assignedTo', 'name email')
        .sort({ createdAt: -1 })
        .limit(500)
        .lean();

      for (const lead of crmLeads) {
        if (!lead.leadId) continue;
        const inScope = await this.doesLeadMatchScope(lead, sheet);
        if (!inScope) continue;

        if (!presentSheetIds.has(lead.leadId)) {
          const evts = await this.enqueueCrmLeadChange(lead as any, 'create', {}, {
            userId: user?._id ? String(user._id) : undefined,
            userName: user?.name || 'Manual Sync',
          });
          queuedCount += evts.length;
        }
      }
    }

    await this.linkedModel.findByIdAndUpdate(sheet._id, {
      $set: { lastSuccessfulSyncAt: new Date(), syncStatus: 'active' },
    });

    return {
      success: true,
      presentRows: presentSheetIds.size,
      missingRowsFlagged: missingFlagged,
      queuedForSheets: queuedCount,
      message: `Reconciliation complete: ${queuedCount} CRM lead(s) queued to push, ${missingFlagged} missing sheet row(s) flagged safely for review.`,
    };
  }

  async toggleSyncSettings(linkedId: string, dto: any, user: any) {
    const sheet = await this.linkedModel.findById(linkedId);
    if (!sheet) throw new NotFoundException('Linked spreadsheet not found');

    if (dto.syncEnabled && !sheet.mappingValidated) {
      throw new BadRequestException(
        'Cannot enable sync before validating Column Mapping (with mandatory crm_lead_id).',
      );
    }

    if (dto.syncEnabled !== undefined) {
      sheet.syncEnabled = dto.syncEnabled;
      sheet.syncStatus = dto.syncEnabled ? 'active' : 'paused';
    }
    if (dto.crmToSheetsEnabled !== undefined) sheet.crmToSheetsEnabled = dto.crmToSheetsEnabled;
    if (dto.sheetsToCrmEnabled !== undefined) sheet.sheetsToCrmEnabled = dto.sheetsToCrmEnabled;
    if (dto.leadScope) sheet.leadScope = dto.leadScope;
    await sheet.save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_sync_settings_updated',
        module: 'google_sheets',
        recordId: linkedId,
        description: `Updated sync settings for ${sheet.spreadsheetName} (enabled=${sheet.syncEnabled})`,
      });
    }

    return sheet;
  }

  async retryEvents(eventIds: string[]) {
    if (!eventIds?.length) return { retriedCount: 0 };
    let retriedCount = 0;

    for (const eid of eventIds) {
      const evt = await this.eventModel.findOne({
        $or: [
          { eventId: eid },
          ...(Types.ObjectId.isValid(eid) ? [{ _id: new Types.ObjectId(eid) }] : []),
        ],
      });
      if (!evt) continue;
      if (evt.status === SyncEventStatus.SUCCESS) continue;
      // Do not blindly retry permanent validation quarantine events without fix
      if (evt.status === SyncEventStatus.QUARANTINED) continue;

      if (evt.sourceSystem === 'crm' && evt.destinationSystem === 'google_sheets') {
        evt.status = SyncEventStatus.PENDING;
        evt.nextRetryAt = new Date();
        evt.errorMessage = undefined;
        await evt.save();
        retriedCount++;
      }
    }

    return { retriedCount, message: `Re-queued ${retriedCount} eligible failed event(s).` };
  }

  async resolveConflict(
    conflictId: string,
    action: 'accept_crm' | 'accept_sheets' | 'manual' | 'dismiss',
    manualValue?: string,
    user?: any,
  ) {
    const conflict = await this.conflictModel.findOne({
      $or: [
        { conflictId },
        ...(Types.ObjectId.isValid(conflictId) ? [{ _id: new Types.ObjectId(conflictId) }] : []),
      ],
    });
    if (!conflict) throw new NotFoundException('Sync conflict not found');
    if (conflict.resolutionStatus !== ConflictResolutionStatus.PENDING) {
      return { success: true, message: 'Conflict already resolved', data: conflict };
    }

    const lead = await this.leadModel.findOne({ leadId: conflict.crmLeadId });
    if (!lead) throw new NotFoundException(`CRM Lead ${conflict.crmLeadId} not found`);

    let finalValue = conflict.crmValue;
    if (action === 'accept_sheets') {
      finalValue = conflict.googleSheetsValue;
      conflict.resolutionStatus = ConflictResolutionStatus.RESOLVED_SHEETS;
    } else if (action === 'manual') {
      if (manualValue === undefined) {
        throw new BadRequestException('manualValue is required for manual conflict resolution');
      }
      finalValue = manualValue;
      conflict.resolutionStatus = ConflictResolutionStatus.RESOLVED_MANUAL;
    } else if (action === 'dismiss') {
      conflict.resolutionStatus = ConflictResolutionStatus.DISMISSED;
    } else {
      conflict.resolutionStatus = ConflictResolutionStatus.RESOLVED_CRM;
    }

    // Apply winning value to CRM Lead when choosing Sheets or Manual
    if (action === 'accept_sheets' || action === 'manual') {
      if (conflict.fieldName === 'notes') {
        lead.notes.push({
          _id: new Types.ObjectId(),
          text: finalValue,
          createdBy: user?._id ? new Types.ObjectId(String(user._id)) : undefined,
          createdAt: new Date(),
        } as any);
      } else if (conflict.fieldName === 'phone') {
        const ph = normalizePhoneNumber(finalValue);
        if (!ph.valid) throw new BadRequestException(ph.reason);
        lead.phone = ph.normalized;
      } else if (conflict.fieldName === 'email') {
        const em = normalizeEmail(finalValue);
        if (!em.valid) throw new BadRequestException(em.reason);
        lead.email = em.normalized as any;
      } else if (conflict.fieldName === 'nextFollowup') {
        const dt = parseSheetDate(finalValue);
        if (!dt.valid) throw new BadRequestException(dt.reason);
        lead.nextFollowup = dt.date as any;
      } else {
        (lead as any)[conflict.fieldName] = finalValue;
      }
      lead.syncVersion = ((lead as any).syncVersion || 1) + 1;
      await lead.save();
    }

    conflict.resolutionValue = finalValue;
    conflict.resolvedBy = user?._id ? new Types.ObjectId(String(user._id)) : undefined;
    conflict.resolvedByName = user?.name || user?.email || 'Admin';
    conflict.resolvedAt = new Date();
    await conflict.save();

    // Push resolved CRM state to Google Sheets so both stay identical
    if (action !== 'dismiss') {
      await this.enqueueCrmLeadChange(lead, 'update', { [conflict.fieldName]: finalValue }, {
        userId: user?._id ? String(user._id) : undefined,
        userName: user?.name || 'Conflict Resolution',
      });
    }

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_sync_conflict_resolved',
        module: 'google_sheets',
        recordId: conflict.conflictId,
        description: `Resolved conflict ${conflict.conflictId} (${conflict.crmLeadId}.${conflict.fieldName}) -> ${action}`,
      });
    }

    return { success: true, message: 'Conflict resolved and queued for synchronization', data: conflict };
  }

  async archiveLeadSafely(crmLeadId: string, user?: any) {
    const lead = await this.leadModel.findOne({ leadId: crmLeadId });
    if (!lead) throw new NotFoundException(`Lead ${crmLeadId} not found`);

    lead.isArchived = true;
    lead.archivedAt = new Date();
    lead.archivedReason = `Archived by ${user?.name || 'Admin'} via Google Sheets Sync policy`;
    lead.syncVersion = ((lead as any).syncVersion || 1) + 1;
    await lead.save();

    await this.enqueueCrmLeadChange(lead, 'archive', { status: 'archived' }, {
      userId: user?._id ? String(user._id) : undefined,
      userName: user?.name,
    });

    return { success: true, message: `Lead ${crmLeadId} archived cleanly.` };
  }

  async getDashboardMetrics() {
    const [
      connections,
      linkedSheets,
      totalEvents,
      successEvents,
      pendingEvents,
      failedEvents,
      conflictCount,
    ] = await Promise.all([
      this.connectionModel.find({}).select('-encryptedAccessToken -encryptedRefreshToken').lean(),
      this.linkedModel.find({}).populate('connectionId', 'googleAccountEmail connectionStatus').lean(),
      this.eventModel.countDocuments({}),
      this.eventModel.countDocuments({ status: SyncEventStatus.SUCCESS }),
      this.eventModel.countDocuments({ status: { $in: [SyncEventStatus.PENDING, SyncEventStatus.PROCESSING] } }),
      this.eventModel.countDocuments({ status: { $in: [SyncEventStatus.FAILED, SyncEventStatus.QUARANTINED] } }),
      this.conflictModel.countDocuments({ resolutionStatus: ConflictResolutionStatus.PENDING }),
    ]);

    const activeConnections = connections.filter((c) => c.connectionStatus === GoogleConnectionStatus.CONNECTED);
    const activeSyncSheets = linkedSheets.filter((s) => s.syncEnabled);
    const latestSuccess = linkedSheets
      .map((s) => s.lastSuccessfulSyncAt)
      .filter(Boolean)
      .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0];

    return {
      connectionStatus: activeConnections.length > 0 ? 'connected' : 'disconnected',
      connectedAccountEmail: activeConnections[0]?.googleAccountEmail || null,
      connectedAccountsCount: activeConnections.length,
      totalLinkedSpreadsheets: linkedSheets.length,
      totalLinkedWorksheets: linkedSheets.length,
      activeTwoWaySyncSheets: activeSyncSheets.length,
      twoWaySyncStatus: activeSyncSheets.length > 0 ? 'active' : 'paused',
      lastSuccessfulSyncAt: latestSuccess || null,
      totalProcessedEvents: totalEvents,
      successfulSyncCount: successEvents,
      pendingSyncCount: pendingEvents,
      failedSyncCount: failedEvents,
      conflictCount,
      linkedSpreadsheets: linkedSheets,
    };
  }

  async listEvents(query: any) {
    const { status, sourceSystem, destinationSystem, spreadsheetId, crmLeadId, search, startDate, endDate, page = 1, limit = 30 } = query;
    const filter: any = {};
    if (status && status !== 'all') filter.status = status;
    if (sourceSystem && sourceSystem !== 'all') filter.sourceSystem = sourceSystem;
    if (destinationSystem && destinationSystem !== 'all') filter.destinationSystem = destinationSystem;
    if (spreadsheetId && spreadsheetId !== 'all') filter.spreadsheetId = spreadsheetId;
    if (crmLeadId) filter.crmLeadId = { $regex: crmLeadId, $options: 'i' };
    if (search) {
      filter.$or = [
        { eventId: { $regex: search, $options: 'i' } },
        { crmLeadId: { $regex: search, $options: 'i' } },
        { leadName: { $regex: search, $options: 'i' } },
        { spreadsheetName: { $regex: search, $options: 'i' } },
      ];
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [events, total] = await Promise.all([
      this.eventModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      this.eventModel.countDocuments(filter),
    ]);
    return { events, total, page: Number(page), limit: Number(limit) };
  }

  async listFailedEvents(query: any) {
    return this.listEvents({
      ...query,
      status: query.status && query.status !== 'all' ? query.status : { $in: [SyncEventStatus.FAILED, SyncEventStatus.QUARANTINED] },
    });
  }

  async listLogs(query: any) {
    const { status, sourceSystem, search, page = 1, limit = 50 } = query;
    const filter: any = {};
    if (status && status !== 'all') filter.status = status;
    if (sourceSystem && sourceSystem !== 'all') filter.sourceSystem = sourceSystem;
    if (search) {
      filter.$or = [
        { eventId: { $regex: search, $options: 'i' } },
        { crmLeadId: { $regex: search, $options: 'i' } },
        { leadName: { $regex: search, $options: 'i' } },
      ];
    }
    const skip = (Number(page) - 1) * Number(limit);
    const [logs, total] = await Promise.all([
      this.logModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      this.logModel.countDocuments(filter),
    ]);
    return { logs, total };
  }

  async listConflicts(query: any) {
    const { resolutionStatus = 'pending', page = 1, limit = 30 } = query;
    const filter: any = {};
    if (resolutionStatus && resolutionStatus !== 'all') {
      filter.resolutionStatus = resolutionStatus;
    }
    const skip = (Number(page) - 1) * Number(limit);
    const [conflicts, total] = await Promise.all([
      this.conflictModel.find(filter).sort({ detectedAt: -1 }).skip(skip).limit(Number(limit)).lean(),
      this.conflictModel.countDocuments(filter),
    ]);
    return { conflicts, total };
  }

  getAppsScriptTemplate(linkedId?: string, reqOrigin?: string) {
    const base =
      this.configService.get<string>('GOOGLE_REDIRECT_URI')?.replace('/google-sheets/oauth/callback', '') ||
      (reqOrigin ? `${reqOrigin}/api/v1` : 'http://localhost:5000/api/v1');
    const webhookUrl = `${base}/google-sheets/webhook/events`;
    return {
      webhookUrl,
      hasWebhookSecret: Boolean(this.configService.get<string>('GOOGLE_WEBHOOK_SECRET')),
      code: generateGoogleAppsScriptCode({ webhookUrl }),
    };
  }
}
