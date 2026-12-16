import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  GoogleLinkedSpreadsheet,
  GoogleLinkedSpreadsheetDocument,
} from '../schemas/google-linked-spreadsheet.schema';
import { GoogleOAuthService } from './google-oauth.service';
import {
  ConnectSpreadsheetDto,
  UpdateWorksheetDto,
  SaveMappingDto,
} from '../dto/google-sheets.dto';
import { AuditService } from '../../audit/audit.service';

export interface CrmFieldDefinition {
  crmField: string;
  label: string;
  defaultSheetColumn: string;
  required: boolean;
  systemManaged: boolean;
  description: string;
}

export const AUTHORITATIVE_CRM_FIELDS: CrmFieldDefinition[] = [
  {
    crmField: 'crm_lead_id',
    label: 'Permanent Lead ID',
    defaultSheetColumn: 'crm_lead_id',
    required: true,
    systemManaged: true,
    description: 'Mandatory immutable CRM Lead ID (e.g. LEAD-0001). Never regenerated.',
  },
  {
    crmField: 'name',
    label: 'Full Name',
    defaultSheetColumn: 'Name',
    required: true,
    systemManaged: false,
    description: 'Customer full name',
  },
  {
    crmField: 'phone',
    label: 'Mobile Number',
    defaultSheetColumn: 'Mobile',
    required: true,
    systemManaged: false,
    description: 'Primary normalized mobile number',
  },
  {
    crmField: 'email',
    label: 'Email Address',
    defaultSheetColumn: 'Email',
    required: false,
    systemManaged: false,
    description: 'Customer email address',
  },
  {
    crmField: 'company',
    label: 'Company Name',
    defaultSheetColumn: 'Company',
    required: false,
    systemManaged: false,
    description: 'Company or organization name',
  },
  {
    crmField: 'website',
    label: 'Website',
    defaultSheetColumn: 'Website',
    required: false,
    systemManaged: false,
    description: 'Company website URL',
  },
  {
    crmField: 'city',
    label: 'City',
    defaultSheetColumn: 'City',
    required: false,
    systemManaged: false,
    description: 'City or location',
  },
  {
    crmField: 'requirement',
    label: 'Service Required',
    defaultSheetColumn: 'Service',
    required: false,
    systemManaged: false,
    description: 'Service or requirement requested by lead',
  },
  {
    crmField: 'source',
    label: 'Lead Source',
    defaultSheetColumn: 'Source',
    required: false,
    systemManaged: false,
    description: 'CRM Lead source enum',
  },
  {
    crmField: 'assignedTo',
    label: 'Assigned Salesperson',
    defaultSheetColumn: 'Assigned To',
    required: false,
    systemManaged: false,
    description: 'Mapped to CRM salesperson User ID/Name',
  },
  {
    crmField: 'status',
    label: 'Lead Status',
    defaultSheetColumn: 'Status',
    required: false,
    systemManaged: false,
    description: 'CRM pipeline stage (new, assigned, contacted, won, lost, etc.)',
  },
  {
    crmField: 'nextFollowup',
    label: 'Follow-up Date',
    defaultSheetColumn: 'Follow-up Date',
    required: false,
    systemManaged: false,
    description: 'Scheduled follow-up date/time',
  },
  {
    crmField: 'priority',
    label: 'Priority',
    defaultSheetColumn: 'Priority',
    required: false,
    systemManaged: false,
    description: 'Lead priority tier',
  },
  {
    crmField: 'notes',
    label: 'Remarks / Notes',
    defaultSheetColumn: 'Notes',
    required: false,
    systemManaged: false,
    description: 'Latest CRM remarks or notes',
  },
  {
    crmField: 'createdAt',
    label: 'Created At',
    defaultSheetColumn: 'Created At',
    required: false,
    systemManaged: true,
    description: 'System-managed creation timestamp',
  },
  {
    crmField: 'updatedAt',
    label: 'Updated At',
    defaultSheetColumn: 'Updated At',
    required: false,
    systemManaged: true,
    description: 'System-managed last updated timestamp',
  },
  {
    crmField: 'metaLeadId',
    label: 'External / Meta Lead ID',
    defaultSheetColumn: 'id',
    required: false,
    systemManaged: false,
    description: 'Sheet/Meta Lead ID from column "id" (e.g. l:1827947005130490)',
  },
  {
    crmField: 'platform',
    label: 'Ad Platform',
    defaultSheetColumn: 'platform',
    required: false,
    systemManaged: false,
    description: 'Platform code such as fb, ig, google_ads, website_form',
  },
  {
    crmField: 'campaignId',
    label: 'Campaign ID',
    defaultSheetColumn: 'campaign_id',
    required: false,
    systemManaged: false,
    description: 'Ad campaign identifier (c: prefix stripped automatically)',
  },
  {
    crmField: 'campaignName',
    label: 'Campaign Name',
    defaultSheetColumn: 'campaign_name',
    required: false,
    systemManaged: false,
    description: 'Ad campaign display name',
  },
  {
    crmField: 'adSetId',
    label: 'Ad Set ID',
    defaultSheetColumn: 'adset_id',
    required: false,
    systemManaged: false,
    description: 'Ad set / ad group identifier (as: prefix stripped automatically)',
  },
  {
    crmField: 'adSetName',
    label: 'Ad Set Name',
    defaultSheetColumn: 'adset_name',
    required: false,
    systemManaged: false,
    description: 'Ad set / ad group name',
  },
  {
    crmField: 'adId',
    label: 'Ad ID',
    defaultSheetColumn: 'ad_id',
    required: false,
    systemManaged: false,
    description: 'Ad creative identifier (ag: prefix stripped automatically)',
  },
  {
    crmField: 'adName',
    label: 'Ad Name',
    defaultSheetColumn: 'ad_name',
    required: false,
    systemManaged: false,
    description: 'Ad creative name',
  },
  {
    crmField: 'formId',
    label: 'Form ID',
    defaultSheetColumn: 'form_id',
    required: false,
    systemManaged: false,
    description: 'Instant form identifier (f: prefix stripped automatically)',
  },
  {
    crmField: 'formName',
    label: 'Form Name',
    defaultSheetColumn: 'form_name',
    required: false,
    systemManaged: false,
    description: 'Instant form name',
  },
];

@Injectable()
export class GoogleSpreadsheetsService {
  private readonly logger = new Logger(GoogleSpreadsheetsService.name);

  constructor(
    @InjectModel(GoogleLinkedSpreadsheet.name)
    private readonly linkedModel: Model<GoogleLinkedSpreadsheetDocument>,
    private readonly oauthService: GoogleOAuthService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  getAvailableCrmFields(): CrmFieldDefinition[] {
    return AUTHORITATIVE_CRM_FIELDS;
  }

  private async googleFetch(connectionId: string, url: string, init?: RequestInit) {
    const { accessToken } = await this.oauthService.getValidAccessToken(connectionId);
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(init?.headers || {}),
      },
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `Google API error (${res.status})`;
      throw new BadRequestException(msg);
    }
    return data;
  }

  async listRemoteSpreadsheets(connectionId: string, search?: string) {
    const clauses = [
      "mimeType='application/vnd.google-apps.spreadsheet'",
      'trashed=false',
    ];
    if (search && search.trim()) {
      const escaped = search.trim().replace(/'/g, "\\'");
      clauses.push(`name contains '${escaped}'`);
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const fields = encodeURIComponent('files(id,name,webViewLink,modifiedTime,owners(emailAddress,displayName))');
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&includeItemsFromAllDrives=true&supportsAllDrives=true&fields=${fields}&orderBy=modifiedTime%20desc&pageSize=50`;
    const data = await this.googleFetch(connectionId, url);
    return (data.files || []).map((f: any) => ({
      spreadsheetId: f.id,
      spreadsheetName: f.name,
      spreadsheetUrl: f.webViewLink,
      modifiedTime: f.modifiedTime,
      ownerEmail: f.owners?.[0]?.emailAddress,
    }));
  }

  async listRemoteWorksheets(connectionId: string, spreadsheetId: string) {
    const fields = encodeURIComponent('spreadsheetId,spreadsheetUrl,properties.title,sheets.properties');
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=${fields}`;
    const data = await this.googleFetch(connectionId, url);
    return {
      spreadsheetId: data.spreadsheetId,
      spreadsheetName: data.properties?.title || spreadsheetId,
      spreadsheetUrl: data.spreadsheetUrl,
      worksheets: (data.sheets || []).map((s: any) => ({
        worksheetId: String(s.properties?.sheetId ?? '0'),
        worksheetName: s.properties?.title || 'Sheet1',
        index: s.properties?.index ?? 0,
        rowCount: s.properties?.gridProperties?.rowCount ?? 0,
        columnCount: s.properties?.gridProperties?.columnCount ?? 0,
      })),
    };
  }

  async getWorksheetHeaders(connectionId: string, spreadsheetId: string, worksheetName: string) {
    const escapedSheet = worksheetName.replace(/'/g, "''");
    const range = encodeURIComponent(`'${escapedSheet}'!A1:ZZ6`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}`;
    const data = await this.googleFetch(connectionId, url);
    const values: any[][] = data.values || [];
    const headers: string[] = (values[0] || []).map((h) => String(h || '').trim());
    const sampleRows = values.slice(1).map((row) => {
      const obj: Record<string, string> = {};
      headers.forEach((hdr, idx) => {
        if (hdr) obj[hdr] = row[idx] !== undefined ? String(row[idx]) : '';
      });
      return obj;
    });

    const hasCrmLeadIdColumn = headers.some(
      (h) => h.toLowerCase() === 'crm_lead_id' || h.toLowerCase() === 'lead_id',
    );

    return {
      headers,
      sampleRows,
      hasCrmLeadIdColumn,
    };
  }

  async ensureCrmLeadIdColumn(linkedId: string, user: any) {
    const linked = await this.linkedModel.findById(linkedId);
    if (!linked) throw new NotFoundException('Linked spreadsheet not found');

    const { headers } = await this.getWorksheetHeaders(
      linked.connectionId.toString(),
      linked.spreadsheetId,
      linked.worksheetName,
    );

    const existingIdx = headers.findIndex((h) => h.toLowerCase() === 'crm_lead_id');
    if (existingIdx !== -1) {
      return {
        created: false,
        columnName: headers[existingIdx],
        columnIndex: existingIdx,
        headers,
        message: 'crm_lead_id column already exists in this worksheet.',
      };
    }

    const nextColIdx = headers.length;
    const colLetter = this.columnIndexToLetter(nextColIdx);
    const escapedSheet = linked.worksheetName.replace(/'/g, "''");
    const range = encodeURIComponent(`'${escapedSheet}'!${colLetter}1`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(linked.spreadsheetId)}/values/${range}?valueInputOption=USER_ENTERED`;

    await this.googleFetch(linked.connectionId.toString(), url, {
      method: 'PUT',
      body: JSON.stringify({ values: [['crm_lead_id']] }),
    });

    const updatedHeaders = [...headers, 'crm_lead_id'];
    linked.headersSnapshot = updatedHeaders;
    await linked.save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_sheet_id_column_created',
        module: 'google_sheets',
        recordId: linkedId,
        description: `Created mandatory crm_lead_id column (${colLetter}1) on ${linked.spreadsheetName} / ${linked.worksheetName}`,
      });
    }

    return {
      created: true,
      columnName: 'crm_lead_id',
      columnIndex: nextColIdx,
      headers: updatedHeaders,
      message: `Added crm_lead_id header column at ${colLetter}1.`,
    };
  }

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

  async connectSpreadsheet(dto: ConnectSpreadsheetDto, user: any) {
    // Verify connection exists and is valid
    await this.oauthService.getValidAccessToken(dto.connectionId);

    const dup = await this.linkedModel.findOne({
      spreadsheetId: dto.spreadsheetId.trim(),
      worksheetName: dto.worksheetName.trim(),
    });
    if (dup) {
      throw new ConflictException(
        `Worksheet "${dto.worksheetName}" of spreadsheet "${dto.spreadsheetName}" is already linked.`,
      );
    }

    let headers: string[] = [];
    try {
      const hdrData = await this.getWorksheetHeaders(
        dto.connectionId,
        dto.spreadsheetId.trim(),
        dto.worksheetName.trim(),
      );
      headers = hdrData.headers;
    } catch (e: any) {
      this.logger.warn(`Could not auto-read headers while linking spreadsheet: ${e.message}`);
    }

    // Build initial suggested mapping for matching columns
    const autoMapping: any[] = [];
    for (const def of AUTHORITATIVE_CRM_FIELDS) {
      const idx = headers.findIndex(
        (h) =>
          h.toLowerCase() === def.defaultSheetColumn.toLowerCase() ||
          h.toLowerCase() === def.crmField.toLowerCase(),
      );
      if (idx !== -1) {
        autoMapping.push({
          crmField: def.crmField,
          sheetColumn: headers[idx],
          columnIndex: idx,
          required: def.required,
          systemManaged: def.systemManaged,
        });
      }
    }

    const validation = this.validateMappingConfig(autoMapping, headers);

    const created = await new this.linkedModel({
      connectionId: new Types.ObjectId(dto.connectionId),
      spreadsheetId: dto.spreadsheetId.trim(),
      spreadsheetName: dto.spreadsheetName.trim(),
      spreadsheetUrl: dto.spreadsheetUrl,
      worksheetId: String(dto.worksheetId),
      worksheetName: dto.worksheetName.trim(),
      leadScope: dto.leadScope || { mode: 'all' },
      headersSnapshot: headers,
      mappingConfiguration: autoMapping,
      mappingValidated: validation.valid,
      mappingValidatedAt: validation.valid ? new Date() : undefined,
      createdBy: new Types.ObjectId(String(user._id)),
      createdByName: user?.name || user?.email || 'Admin',
    }).save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_spreadsheet_linked',
        module: 'google_sheets',
        recordId: created._id.toString(),
        description: `Linked Google Spreadsheet ${created.spreadsheetName} (${created.worksheetName})`,
      });
    }

    return created;
  }

  async listLinkedSpreadsheets() {
    return this.linkedModel
      .find({})
      .populate('connectionId', 'googleAccountEmail googleAccountName connectionStatus lastVerifiedAt')
      .sort({ updatedAt: -1 })
      .lean();
  }

  async getLinkedSpreadsheet(id: string) {
    const doc = await this.linkedModel
      .findById(id)
      .populate('connectionId', 'googleAccountEmail googleAccountName connectionStatus lastVerifiedAt')
      .lean();
    if (!doc) throw new NotFoundException('Linked spreadsheet not found');
    return doc;
  }

  async updateWorksheet(id: string, dto: UpdateWorksheetDto, user: any) {
    const doc = await this.linkedModel.findById(id);
    if (!doc) throw new NotFoundException('Linked spreadsheet not found');

    const conflict = await this.linkedModel.findOne({
      _id: { $ne: doc._id },
      spreadsheetId: doc.spreadsheetId,
      worksheetName: dto.worksheetName.trim(),
    });
    if (conflict) {
      throw new ConflictException(`Worksheet "${dto.worksheetName}" is already linked.`);
    }

    const hdrData = await this.getWorksheetHeaders(
      doc.connectionId.toString(),
      doc.spreadsheetId,
      dto.worksheetName.trim(),
    );

    doc.worksheetId = String(dto.worksheetId);
    doc.worksheetName = dto.worksheetName.trim();
    if (dto.leadScope) doc.leadScope = dto.leadScope as any;
    doc.headersSnapshot = hdrData.headers;
    doc.mappingValidated = false;
    await doc.save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_worksheet_updated',
        module: 'google_sheets',
        recordId: id,
        description: `Updated worksheet to ${doc.worksheetName} on ${doc.spreadsheetName}`,
      });
    }

    return doc;
  }

  async disconnectSpreadsheet(id: string, user: any) {
    const doc = await this.linkedModel.findByIdAndDelete(id);
    if (!doc) throw new NotFoundException('Linked spreadsheet not found');

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_spreadsheet_disconnected',
        module: 'google_sheets',
        recordId: id,
        description: `Disconnected spreadsheet ${doc.spreadsheetName} (${doc.worksheetName})`,
      });
    }

    return { success: true, message: `Disconnected ${doc.spreadsheetName}` };
  }

  validateMappingConfig(
    mappingConfiguration: Array<{ crmField: string; sheetColumn: string; columnIndex?: number }>,
    headers: string[] = [],
  ) {
    const errors: string[] = [];
    const warnings: string[] = [];

    const validFieldNames = new Set(AUTHORITATIVE_CRM_FIELDS.map((f) => f.crmField));
    const usedSheetCols = new Map<string, string>();
    const mappedCrmFields = new Set<string>();

    for (const item of mappingConfiguration || []) {
      const crmField = String(item.crmField || '').trim();
      const sheetCol = String(item.sheetColumn || '').trim();
      if (!crmField || !sheetCol) continue;

      if (!validFieldNames.has(crmField)) {
        errors.push(`Unknown CRM field "${crmField}".`);
        continue;
      }
      if (mappedCrmFields.has(crmField)) {
        errors.push(`CRM field "${crmField}" is mapped multiple times.`);
      }
      mappedCrmFields.add(crmField);

      const sheetColLower = sheetCol.toLowerCase();
      if (usedSheetCols.has(sheetColLower)) {
        errors.push(
          `Sheet column "${sheetCol}" cannot be mapped to both "${usedSheetCols.get(sheetColLower)}" and "${crmField}".`,
        );
      }
      usedSheetCols.set(sheetColLower, crmField);

      if (headers.length > 0 && !headers.some((h) => h.trim().toLowerCase() === sheetColLower)) {
        warnings.push(`Column "${sheetCol}" was not found in Row 1 of the worksheet.`);
      }
    }

    if (!mappedCrmFields.has('crm_lead_id')) {
      errors.push('Permanent Lead ID (crm_lead_id) mapping is mandatory.');
    }
    if (!mappedCrmFields.has('name')) {
      errors.push('Full Name (name) mapping is required.');
    }
    if (!mappedCrmFields.has('phone')) {
      errors.push('Mobile Number (phone) mapping is required.');
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      mappedCount: mappedCrmFields.size,
    };
  }

  async saveMapping(id: string, dto: SaveMappingDto, user: any) {
    const doc = await this.linkedModel.findById(id);
    if (!doc) throw new NotFoundException('Linked spreadsheet not found');

    let headers = dto.headersSnapshot || doc.headersSnapshot || [];
    try {
      const hdrData = await this.getWorksheetHeaders(
        doc.connectionId.toString(),
        doc.spreadsheetId,
        doc.worksheetName,
      );
      headers = hdrData.headers;
    } catch {
      // Fallback to provided snapshot if live read unavailable
    }

    const validation = this.validateMappingConfig(dto.mappingConfiguration, headers);
    if (!validation.valid) {
      throw new BadRequestException(validation.errors.join(' '));
    }

    const enriched = dto.mappingConfiguration.map((item) => {
      const def = AUTHORITATIVE_CRM_FIELDS.find((f) => f.crmField === item.crmField);
      const colIdx = headers.findIndex(
        (h) => h.trim().toLowerCase() === item.sheetColumn.trim().toLowerCase(),
      );
      return {
        crmField: item.crmField.trim(),
        sheetColumn: item.sheetColumn.trim(),
        columnIndex: colIdx !== -1 ? colIdx : item.columnIndex,
        required: def?.required ?? false,
        systemManaged: def?.systemManaged ?? false,
      };
    });

    doc.mappingConfiguration = enriched;
    doc.headersSnapshot = headers;
    doc.mappingValidated = true;
    doc.mappingValidatedAt = new Date();
    await doc.save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_column_mapping_saved',
        module: 'google_sheets',
        recordId: id,
        description: `Saved & validated ${enriched.length} column mappings for ${doc.spreadsheetName} (${doc.worksheetName})`,
      });
    }

    return { linkedSpreadsheet: doc, validation };
  }

  async previewMapping(id: string) {
    const doc = await this.linkedModel.findById(id).lean();
    if (!doc) throw new NotFoundException('Linked spreadsheet not found');

    const { headers, sampleRows, hasCrmLeadIdColumn } = await this.getWorksheetHeaders(
      doc.connectionId.toString(),
      doc.spreadsheetId,
      doc.worksheetName,
    );

    const previewRows = sampleRows.slice(0, 5).map((rawRow) => {
      const mapped: Record<string, string> = {};
      for (const m of doc.mappingConfiguration || []) {
        mapped[m.crmField] = rawRow[m.sheetColumn] ?? '';
      }
      return mapped;
    });

    return {
      headers,
      hasCrmLeadIdColumn,
      mappingConfiguration: doc.mappingConfiguration || [],
      previewRows,
    };
  }
}
