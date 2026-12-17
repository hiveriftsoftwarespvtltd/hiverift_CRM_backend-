import 'reflect-metadata';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Types } from 'mongoose';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { LeadsController } from '../leads/leads.controller';
import { ClientsController } from '../clients/clients.controller';
import { QuotationsController } from '../quotations/quotations.controller';
import { PaymentsController } from '../payments/payments.controller';
import { UsersController } from '../users/users.controller';
import { WhatsappInboxController } from '../whatsapp-campaigns/whatsapp-inbox.controller';
import { MetaController } from '../meta/meta.controller';
import { LeadStatus, LeadSource } from '../leads/schemas/lead.schema';
import { LeadsService } from '../leads/leads.service';
import { MarketingController } from './marketing.controller';
import { MarketingLeadTrackingAccessGuard } from './guards/marketing-access.guard';
import { MarketingService } from './marketing.service';
import { MarketingSyncService } from './services/marketing-sync.service';
import { MarketingSearchQueryDto } from './dto/marketing-query.dto';
import {
  MARKETING_STATUSES,
  mapCrmStatusToMarketingStatus,
} from './utils/marketing-status-mapper.util';
import {
  MARKETING_PUBLIC_FIELDS,
  escapeCsvCell,
  serializeMarketingTrackingRecord,
} from './utils/marketing-allowlist.util';

const FORBIDDEN_PII_KEYS = [
  'name',
  'phone',
  'whatsapp',
  'email',
  'company',
  'address',
  'city',
  'requirement',
  'clientRef',
  'notes',
  'followups',
  'messages',
  'metaRawData',
  'assignedTo',
  'createdBy',
  '_id',
  'crm_lead_object_id',
];

describe('Marketing Lead Tracking Module', () => {
  describe('Status Mapping (CRM LeadStatus -> 9 Marketing Statuses)', () => {
    it('maps every existing CRM LeadStatus accurately without changing source enum', () => {
      expect(mapCrmStatusToMarketingStatus(LeadStatus.NEW, false)).toBe('New');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.ASSIGNED, false)).toBe('New');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.CONTACTED, false)).toBe('Contacted');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.INTERESTED, false)).toBe('Interested');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.REQUIREMENT, false)).toBe('Interested');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.QUOTATION, false)).toBe('Interested');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.NEGOTIATION, false)).toBe('Interested');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.NOT_CONNECTED, false)).toBe('Follow-up');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.NOT_PICKED, false)).toBe('Follow-up');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.LOST, false)).toBe('Lost');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.WON, false)).toBe('Converted');
      expect(mapCrmStatusToMarketingStatus(LeadStatus.NEW, true)).toBe('Converted');
      expect(mapCrmStatusToMarketingStatus('hold', false)).toBe('Hold');
      expect(mapCrmStatusToMarketingStatus('cold', false)).toBe('Cold');
      expect(mapCrmStatusToMarketingStatus('invalid', false)).toBe('Invalid');
      expect(MARKETING_STATUSES).toHaveLength(9);
    });
  });

  describe('Zero-PII Serializer & CSV Safety', () => {
    it('strips every PII and internal field outside the 14-field allowlist', () => {
      const dirtyDoc: any = {
        _id: new Types.ObjectId(),
        crm_lead_object_id: new Types.ObjectId(),
        crm_lead_id: 'LEAD-0042',
        marketing_reference: 'MKT-9A1B2C3D',
        lead_name: 'Rohan Mehta',
        source: 'meta',
        platform: 'fb',
        campaign_id: 'camp_123',
        campaign_name: 'Spring Sale',
        adset_id: 'adset_456',
        adset_name: 'Lookalike 1%',
        ad_id: 'ad_789',
        ad_name: 'Video Ad 1',
        lead_created_at: new Date('2026-04-01T10:00:00.000Z'),
        current_status: 'Lost',
        lost_reason: 'Price / Budget Constraint',
        status_updated_at: new Date('2026-04-02T11:00:00.000Z'),
        last_synced_at: new Date('2026-04-02T11:01:00.000Z'),
        // Sensitive PII fields that MUST never survive serialization
        name: 'John Customer',
        phone: '9876543210',
        whatsapp: '9876543210',
        email: 'john@example.com',
        company: 'Secret Corp',
        address: '123 Main St',
        requirement: 'ERP deal 50k',
        notes: [{ text: 'Sales confidential note' }],
        followups: [{ summary: 'Called today' }],
        assignedTo: { name: 'Sales Rep A', email: 'rep@hiverift.com' },
        metaRawData: { phone_number: '+919876543210' },
      };

      const sanitized = serializeMarketingTrackingRecord(dirtyDoc);
      expect(Object.keys(sanitized).sort()).toEqual([...MARKETING_PUBLIC_FIELDS].sort());
      expect(sanitized.lead_name).toBe('Rohan Mehta');
      expect(sanitized.lost_reason).toBe('Price / Budget Constraint');

      for (const forbidden of FORBIDDEN_PII_KEYS) {
        expect((sanitized as any)[forbidden]).toBeUndefined();
      }
      expect(JSON.stringify(sanitized)).not.toContain('9876543210');
      expect(JSON.stringify(sanitized)).not.toContain('john@example.com');
      expect(JSON.stringify(sanitized)).not.toContain('John Customer');
      expect(JSON.stringify(sanitized)).not.toContain('Sales Rep A');
    });

    it('neutralizes CSV formula injection payloads', () => {
      expect(escapeCsvCell('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
      expect(escapeCsvCell('+123456')).toBe("'+123456");
      expect(escapeCsvCell('-sum(A1:A2)')).toBe("'-sum(A1:A2)");
      expect(escapeCsvCell('@evil')).toBe("'@evil");
      expect(escapeCsvCell('Normal Campaign, Q2')).toBe('"Normal Campaign, Q2"');
    });
  });

  describe('Exact Search Validation & Zero Enumeration', () => {
    it('accepts exact LEAD-XXXX and MKT-XXXXXXXX identifiers and rejects partial/PII queries', async () => {
      const validLead = plainToInstance(MarketingSearchQueryDto, { q: 'lead-0012' });
      expect(validLead.q).toBe('LEAD-0012');
      expect(await validate(validLead)).toHaveLength(0);

      const validMkt = plainToInstance(MarketingSearchQueryDto, { q: 'MKT-9F12A0BC' });
      expect(await validate(validMkt)).toHaveLength(0);

      const validMetaId = plainToInstance(MarketingSearchQueryDto, { q: 'l:1827947005130490' });
      expect(validMetaId.q).toBe('1827947005130490');
      expect(await validate(validMetaId)).toHaveLength(0);

      for (const bad of ['LEAD', '9876543210', '919876543210', 'john@gmail.com', 'Ravi Sharma', '0012']) {
        const dto = plainToInstance(MarketingSearchQueryDto, { q: bad });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
      }
    });
  });

  describe('RBAC Route Hardening (Marketing Role Isolation)', () => {
    const getRoles = (target: any, method?: string): string[] | undefined => {
      if (method) {
        return Reflect.getMetadata(ROLES_KEY, target.prototype[method]);
      }
      return Reflect.getMetadata(ROLES_KEY, target);
    };

    it('blocks marketing role from all Sales, Client, Quotation, Payment, WhatsApp, and Users endpoints', () => {
      for (const method of ['findAll', 'getStats', 'getTodayFollowups', 'getUpcomingReminders', 'findOne', 'addNote']) {
        const roles = getRoles(LeadsController, method) || [];
        expect(roles.length).toBeGreaterThan(0);
        expect(roles).not.toContain('marketing');
      }

      for (const method of ['findAll', 'findOne']) {
        const roles = getRoles(ClientsController, method) || [];
        expect(roles.length).toBeGreaterThan(0);
        expect(roles).not.toContain('marketing');
      }

      expect(getRoles(QuotationsController)).not.toContain('marketing');
      expect(getRoles(PaymentsController)).not.toContain('marketing');
      expect(getRoles(WhatsappInboxController)).not.toContain('marketing');

      for (const method of [
        'sendWhatsAppMessage',
        'sendWhatsAppTemplate',
        'getWhatsAppConversations',
        'deleteWhatsAppMessage',
        'clearWhatsAppConversation',
        'resyncIncompleteLeads',
      ]) {
        const roles = getRoles(MetaController, method) || [];
        expect(roles.length).toBeGreaterThan(0);
        expect(roles).not.toContain('marketing');
      }

      for (const method of ['findAll', 'findOne']) {
        const roles = getRoles(UsersController, method) || [];
        expect(roles.length).toBeGreaterThan(0);
        expect(roles).not.toContain('marketing');
      }
    });

    it('allows marketing & management on MarketingController but excludes sales role', () => {
      const controllerRoles = getRoles(MarketingController) || [];
      expect(controllerRoles).toContain('marketing');
      expect(controllerRoles).toContain('digital_marketing');
      expect(controllerRoles).toContain('admin');
      expect(controllerRoles).not.toContain('sales');
    });

    it('restricts Marketing Lead Tracking API to Marketing and Lead Tracking department or admins', () => {
      const guard = new MarketingLeadTrackingAccessGuard();
      const makeCtx = (user: any) =>
        ({
          switchToHttp: () => ({ getRequest: () => ({ user }) }),
        }) as any;

      expect(guard.canActivate(makeCtx({ role: 'admin', department: 'Management' }))).toBe(true);
      expect(
        guard.canActivate(makeCtx({ role: 'marketing', department: 'Marketing and Lead Tracking' })),
      ).toBe(true);
      expect(
        guard.canActivate(
          makeCtx({ role: 'digital_marketing', department: 'Marketing and Lead Tracking' }),
        ),
      ).toBe(true);
      expect(() =>
        guard.canActivate(makeCtx({ role: 'marketing', department: 'Marketing' })),
      ).toThrow(ForbiddenException);
      expect(() =>
        guard.canActivate(makeCtx({ role: 'digital_marketing', department: 'Digital Marketing' })),
      ).toThrow(ForbiddenException);
    });
  });

  describe('MarketingService Search, Export Permission & Audit Log', () => {
    it('enforces canExportMarketingReports and writes audit logs on approved export', async () => {
      const sampleTrackingDoc = {
        crm_lead_id: 'LEAD-0101',
        marketing_reference: 'MKT-ABCDEF12',
        lead_name: 'Vikram Rao',
        source: 'google',
        platform: 'google_ads',
        campaign_id: 'gcamp_1',
        campaign_name: 'Search Ads CRM',
        adset_id: 'gadset_1',
        adset_name: 'CRM Keywords',
        ad_id: 'gad_1',
        ad_name: 'Responsive Search Ad',
        lead_created_at: new Date('2026-04-05T09:00:00.000Z'),
        current_status: 'Converted',
        lost_reason: null,
        status_updated_at: new Date('2026-04-06T12:00:00.000Z'),
        last_synced_at: new Date('2026-04-06T12:00:05.000Z'),
      };

      const mockTrackingModel: any = {
        find: jest.fn(() => ({
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn().mockReturnThis(),
          lean: jest.fn().mockResolvedValue([sampleTrackingDoc]),
        })),
        findOne: jest.fn(({ $or }) => ({
          lean: jest.fn().mockResolvedValue(
            $or?.some((c: any) => c.crm_lead_id === 'LEAD-0101' || c.marketing_reference === 'MKT-ABCDEF12')
              ? sampleTrackingDoc
              : null,
          ),
        })),
      };
      const mockAuditService: any = { log: jest.fn().mockResolvedValue(undefined) };
      const service = new MarketingService(mockTrackingModel, mockAuditService);

      // Search exact hit returns 14-field allowlist only
      const found = await service.searchExactLead({ q: 'LEAD-0101' });
      expect(found.crm_lead_id).toBe('LEAD-0101');
      expect(found.current_status).toBe('Converted');
      expect(Object.keys(found).sort()).toEqual([...MARKETING_PUBLIC_FIELDS].sort());

      // Search miss throws generic NotFoundException
      await expect(service.searchExactLead({ q: 'LEAD-9999' })).rejects.toThrow(NotFoundException);

      // Export denied if marketing user lacks permission
      await expect(
        service.exportCsv({}, { _id: 'u1', role: 'marketing', canExportMarketingReports: false }, '127.0.0.1'),
      ).rejects.toThrow(ForbiddenException);

      // Export succeeds & logs audit when permitted
      const exported = await service.exportCsv(
        { source: 'google' },
        { _id: 'u1', role: 'marketing', canExportMarketingReports: true },
        '127.0.0.1',
      );
      expect(exported.count).toBe(1);
      expect(exported.csv).toContain('crm_lead_id,marketing_reference,lead_name,source');
      expect(exported.csv).toContain('LEAD-0101,MKT-ABCDEF12,Vikram Rao,google');
      expect(mockAuditService.log).toHaveBeenCalledTimes(1);
    });
  });

  describe('MarketingSyncService Idempotency', () => {
    it('upserts safe tracking record without projecting any PII fields', async () => {
      const leadIdObj = new Types.ObjectId();
      const mockLeadModel: any = {
        findOneAndUpdate: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue({ marketingReference: 'MKT-11223344' }),
        })),
      };
      const mockTrackingModel: any = {
        findOneAndUpdate: jest.fn((_filter, update) => ({
          lean: jest.fn().mockResolvedValue(update.$set),
        })),
      };

      const syncService = new MarketingSyncService(mockLeadModel, mockTrackingModel);
      const synced = await syncService.upsertFromSafeLeadProjection({
        _id: leadIdObj,
        leadId: 'LEAD-0088',
        name: 'Aarav Sharma',
        metaLeadId: 'l:1827947005130490',
        source: 'instagram',
        platform: 'ig',
        campaignId: 'ig_cmp_9',
        campaignName: 'Reels Campaign',
        status: LeadStatus.NOT_CONNECTED,
        isConverted: false,
        createdAt: new Date('2026-04-03T10:00:00.000Z'),
      });

      const syncedLost = await syncService.upsertFromSafeLeadProjection({
        _id: new Types.ObjectId(),
        leadId: 'LEAD-0089',
        name: 'Lost Prospect',
        source: 'meta',
        platform: 'fb',
        status: LeadStatus.LOST,
        lostReason: 'Not looking anymore',
        isConverted: false,
        createdAt: new Date('2026-04-04T10:00:00.000Z'),
      });
      expect((syncedLost as any).current_status).toBe('Lost');
      expect((syncedLost as any).lost_reason).toBe('Not looking anymore');

      expect(synced).toBeTruthy();
      expect((synced as any).marketing_reference).toBe('MKT-11223344');
      expect((synced as any).lead_name).toBe('Aarav Sharma');
      expect((synced as any).platform_lead_id).toBe('1827947005130490');
      expect((synced as any).current_status).toBe('Follow-up');
      expect((synced as any).phone).toBeUndefined();
      expect((synced as any).email).toBeUndefined();
    });

    it('recovers from E11000 crm_lead_id collision when stale tracking record points to a deleted lead', async () => {
      const staleLeadId = new Types.ObjectId();
      const newLeadId = new Types.ObjectId();
      const trackingRowId = new Types.ObjectId();

      const mockLeadModel: any = {
        findById: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue(null),
        })),
      };

      const dupErr: any = new Error(
        'E11000 duplicate key error collection: hiverift_CRM.marketing_lead_tracking index: crm_lead_id_1 dup key: { crm_lead_id: "LEAD-1546" }',
      );
      dupErr.code = 11000;
      dupErr.keyPattern = { crm_lead_id: 1 };

      const mockTrackingModel: any = {
        findOneAndUpdate: jest.fn(() => ({
          lean: jest.fn().mockRejectedValue(dupErr),
        })),
        findOne: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue({
            _id: trackingRowId,
            crm_lead_object_id: staleLeadId,
            crm_lead_id: 'LEAD-1546',
            marketing_reference: 'MKT-OLD11111',
            is_deleted: false,
          }),
        })),
        deleteOne: jest.fn().mockResolvedValue({ deletedCount: 1 }),
        findByIdAndUpdate: jest.fn((_id, update) => ({
          lean: jest.fn().mockResolvedValue(update.$set),
        })),
      };

      const syncService = new MarketingSyncService(mockLeadModel, mockTrackingModel);
      const result: any = await syncService.upsertFromSafeLeadProjection({
        _id: newLeadId,
        leadId: 'LEAD-1546',
        marketingReference: 'MKT-NEW22222',
        source: 'meta',
        platform: 'fb',
        status: LeadStatus.NEW,
        isConverted: false,
        createdAt: new Date('2026-12-15T04:00:00.000Z'),
      });

      expect(mockTrackingModel.findByIdAndUpdate).toHaveBeenCalledWith(
        trackingRowId,
        expect.objectContaining({
          $set: expect.objectContaining({
            crm_lead_object_id: newLeadId,
            crm_lead_id: 'LEAD-1546',
            is_deleted: false,
          }),
        }),
        { returnDocument: 'after' },
      );
      expect(result.crm_lead_object_id).toEqual(newLeadId);
    });

    it('keeps syncIncremental running when two active leads share the same leadId', async () => {
      const activeLeadA = new Types.ObjectId();
      const duplicateLeadB = new Types.ObjectId();
      const nextLeadC = new Types.ObjectId();

      const leads = [
        {
          _id: duplicateLeadB,
          leadId: 'LEAD-1546',
          marketingReference: 'MKT-DUP22222',
          source: 'meta',
          status: LeadStatus.NEW,
          createdAt: new Date('2026-12-15T04:00:00.000Z'),
        },
        {
          _id: nextLeadC,
          leadId: 'LEAD-1547',
          marketingReference: 'MKT-NEXT3333',
          source: 'google',
          status: LeadStatus.CONTACTED,
          createdAt: new Date('2026-12-15T04:01:00.000Z'),
        },
      ];

      const mockLeadModel: any = {
        find: jest.fn(() => ({
          sort: jest.fn(() => ({
            lean: jest.fn().mockResolvedValue(leads),
          })),
        })),
        findById: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue({ _id: activeLeadA, isArchived: false, leadId: 'LEAD-1546' }),
        })),
      };

      const dupErr: any = new Error('E11000 dup key crm_lead_id_1');
      dupErr.code = 11000;
      dupErr.keyPattern = { crm_lead_id: 1 };

      const mockTrackingModel: any = {
        find: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue([]),
        })),
        findOneAndUpdate: jest.fn((filter, update) => ({
          lean: jest.fn().mockImplementation(async () => {
            if (String(filter.crm_lead_object_id) === String(duplicateLeadB)) {
              throw dupErr;
            }
            return update.$set;
          }),
        })),
        findOne: jest.fn(() => ({
          lean: jest.fn().mockResolvedValue({
            _id: new Types.ObjectId(),
            crm_lead_object_id: activeLeadA,
            crm_lead_id: 'LEAD-1546',
            marketing_reference: 'MKT-ACT11111',
            is_deleted: false,
          }),
        })),
      };

      const syncService = new MarketingSyncService(mockLeadModel, mockTrackingModel);
      const summary = await syncService.syncIncremental();
      expect(summary.synced).toBe(2);
      expect(mockTrackingModel.findOneAndUpdate).toHaveBeenCalledTimes(2);
    });
  });

  describe('Google Ads Webhook & Website UTM Attribution', () => {
    const buildLeadsService = () => {
      const savedDocs: any[] = [];
      const mockLeadModel: any = function (doc: any) {
        return {
          ...doc,
          _id: new Types.ObjectId(),
          save: jest.fn(async () => {
            const saved = { ...doc, _id: new Types.ObjectId(), createdAt: new Date(), updatedAt: new Date() };
            savedDocs.push(saved);
            return saved;
          }),
        };
      };
      mockLeadModel.find = jest.fn(() => ({ lean: jest.fn().mockResolvedValue(savedDocs) }));
      mockLeadModel.findOne = jest.fn(async (query: any) => {
        if (query?.leadId) return savedDocs.find((d) => d.leadId === query.leadId) || null;
        if (query?.googleLeadId) return savedDocs.find((d) => d.googleLeadId === query.googleLeadId) || null;
        if (query?.$or) return null;
        return null;
      });

      const noopModel: any = { find: jest.fn(() => ({ lean: jest.fn().mockResolvedValue([]) })), findOne: jest.fn() };
      const mockNotif: any = { create: jest.fn().mockResolvedValue(undefined) };
      const mockRoundRobin: any = { getNextAssignee: jest.fn().mockResolvedValue(null) };

      const service = new LeadsService(
        mockLeadModel,
        noopModel,
        noopModel,
        noopModel,
        noopModel,
        mockNotif,
        mockRoundRobin,
      );
      return { service, savedDocs };
    };

    it('validates GOOGLE_ADS_WEBHOOK_KEY and deduplicates on googleLeadId', async () => {
      const prevKey = process.env.GOOGLE_ADS_WEBHOOK_KEY;
      process.env.GOOGLE_ADS_WEBHOOK_KEY = 'secret-google-ads-key-123';
      try {
        const { service } = buildLeadsService();

        await expect(
          service.ingestGoogleAdsWebhook({ google_key: 'wrong-key', lead_id: 'g-1' }),
        ).rejects.toThrow(ForbiddenException);

        const first = await service.ingestGoogleAdsWebhook({
          google_key: 'secret-google-ads-key-123',
          lead_id: 'g-lead-777',
          campaign_id: 'camp-g-10',
          campaign_name: 'Google Search ERP',
          adgroup_id: 'ag-1',
          creative_id: 'cr-9',
          form_id: 'form-1',
          user_column_data: [
            { column_id: 'FULL_NAME', string_value: 'Aarav Patel' },
            { column_id: 'PHONE_NUMBER', string_value: '+91 9811122233' },
            { column_id: 'EMAIL', string_value: 'aarav@example.com' },
          ],
        });

        expect(first.duplicate).toBe(false);
        expect(first.lead.source).toBe(LeadSource.GOOGLE);
        expect(first.lead.platform).toBe('google_ads');
        expect(first.lead.googleLeadId).toBe('g-lead-777');
        expect(first.lead.campaignId).toBe('camp-g-10');

        const second = await service.ingestGoogleAdsWebhook({
          google_key: 'secret-google-ads-key-123',
          lead_id: 'g-lead-777',
        });
        expect(second.duplicate).toBe(true);
        expect(second.lead.leadId).toBe(first.lead.leadId);
      } finally {
        process.env.GOOGLE_ADS_WEBHOOK_KEY = prevKey;
      }
    });

    it('captures UTM parameters on Website public-webhook leads', async () => {
      const { service } = buildLeadsService();
      const created = await service.createPublicLead({
        name: 'Website Prospect',
        phone: '9876501234',
        utm_source: 'instagram',
        utm_medium: 'paid_social',
        utm_campaign: 'Diwali_Offer_2026',
        utm_content: 'Reel_Creative_B',
      });

      expect(created.source).toBe(LeadSource.META);
      expect(created.platform).toBe('instagram');
      expect(created.utmSource).toBe('instagram');
      expect(created.utmCampaign).toBe('Diwali_Offer_2026');
      expect(created.campaignName).toBe('Diwali_Offer_2026');
      expect(created.adName).toBe('Reel_Creative_B');
    });
  });
});
