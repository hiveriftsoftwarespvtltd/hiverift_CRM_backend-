import { Types } from 'mongoose';
import { ForbiddenException } from '@nestjs/common';
import { ChannelClassifierService } from './services/channel-classifier.service';
import { AttributionEngineService } from './services/attribution-engine.service';
import { AnalyticsMetricsService } from './services/analytics-metrics.service';
import { TouchpointCollectorService } from './services/touchpoint-collector.service';
import { ExternalIntegrationsService } from './services/external-integrations.service';
import {
  AttributionAccessGuard,
  resolveAttributionScope,
} from './guards/attribution-access.guard';

describe('HiveRift Attribution Engine & Analytics Suite', () => {
  const classifier = new ChannelClassifierService();

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'ATTRIBUTION_WINDOW_DAYS') return '90';
      return undefined;
    }),
  } as any;

  describe('ChannelClassifierService (15 Channels + HiveRift Custom Channel Precedence + PII Hygiene)', () => {
    it('prioritizes Google Business Profile above generic Google Organic Search', () => {
      const result = classifier.classifyTouch({
        source: 'google',
        medium: 'organic',
        campaign: 'gbp_noida_listing',
        landingPath: '/contact?utm_source=gbp',
      });
      expect(result.canonicalChannel).toBe('google_business_profile');
      expect(result.isDirect).toBe(false);
    });

    it('classifies Facebook Ads, Instagram Ads, Google Ads, WhatsApp, Email, Influencer, Offline/QR, YouTube, LinkedIn & Direct correctly', () => {
      expect(
        classifier.classifyTouch({ source: 'fb', medium: 'paid_social', fbclid: 'fb_123' }).canonicalChannel,
      ).toBe('facebook_ads');

      expect(
        classifier.classifyTouch({ source: 'ig', medium: 'cpc', campaign: 'ig_scale' }).canonicalChannel,
      ).toBe('instagram_ads');

      expect(
        classifier.classifyTouch({ gclid: 'EAIaIQobChMI' }).canonicalChannel,
      ).toBe('google_ads');

      expect(
        classifier.classifyTouch({ referrer: 'https://www.google.co.in/' }).canonicalChannel,
      ).toBe('google_organic_search');

      expect(
        classifier.classifyTouch({ source: 'whatsapp', medium: 'broadcast' }).canonicalChannel,
      ).toBe('whatsapp_campaign');

      expect(
        classifier.classifyTouch({ source: 'newsletter', medium: 'email' }).canonicalChannel,
      ).toBe('email_newsletter');

      expect(
        classifier.classifyTouch({ source: 'creator_rahul', medium: 'influencer' }).canonicalChannel,
      ).toBe('influencer');

      expect(
        classifier.classifyTouch({ source: 'brochure', medium: 'qr' }).canonicalChannel,
      ).toBe('offline_qr');

      expect(
        classifier.classifyTouch({ referrer: 'https://www.youtube.com/watch?v=abc' }).canonicalChannel,
      ).toBe('youtube_organic');

      expect(
        classifier.classifyTouch({ referrer: 'https://www.linkedin.com/feed/' }).canonicalChannel,
      ).toBe('linkedin_organic');

      const direct = classifier.classifyTouch({});
      expect(direct.canonicalChannel).toBe('direct_unknown');
      expect(direct.isDirect).toBe(true);
    });

    it('sanitizes PII email/phone params out of landing paths and rejects PII in UTM builder', () => {
      const sanitized = classifier.sanitizeLandingPath(
        '/quote?email=victim@gmail.com&phone=9876543210&utm_source=google&plan=growth',
      );
      expect(sanitized).not.toContain('victim@gmail.com');
      expect(sanitized).not.toContain('9876543210');
      expect(sanitized).toContain('plan=growth');

      expect(() =>
        classifier.buildAndValidateUtmUrl({
          websiteUrl: 'https://www.hiverift.com/services/web?tab=pricing#form',
          source: 'facebook',
          medium: 'paid_social',
          campaignName: 'lead@hiverift.com',
        }),
      ).toThrow(/personal information/i);

      const built = classifier.buildAndValidateUtmUrl({
        websiteUrl: 'https://www.hiverift.com/services/web?tab=pricing#form',
        source: 'Facebook Ads',
        medium: 'Paid Social',
        campaignName: 'HR_Web_Oct_2026',
        campaignContent: 'video_1',
        campaignTerm: 'crm',
        campaignId: 'cmp_101',
      });
      expect(built.trackingUrl).toContain('tab=pricing');
      expect(built.trackingUrl).toContain('utm_source=facebook_ads');
      expect(built.trackingUrl).toContain('utm_medium=paid_social');
      expect(built.trackingUrl).toContain('#form');
    });
  });

  describe('AttributionEngineService (First Touch, Latest Touch, Last Non-Direct & Zero-PII Masking)', () => {
    it('enforces PDF Journey Example: First=Google Organic, Latest=Direct, Last Non-Direct=Instagram', () => {
      const engine = new AttributionEngineService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        classifier,
        mockConfigService,
      );

      const now = new Date('2026-12-17T10:00:00Z');
      const t1 = classifier.classifyTouch({
        referrer: 'https://www.google.com/',
        timestamp: new Date('2026-12-10T10:00:00Z'),
      });
      const t2 = classifier.classifyTouch({
        referrer: 'https://www.instagram.com/hiverift/',
        timestamp: new Date('2026-12-14T10:00:00Z'),
      });
      const t3 = classifier.classifyTouch({
        timestamp: new Date('2026-12-17T09:00:00Z'),
      });

      const resolved = engine.resolveMultiTouchState([t1, t2, t3], 90, now);
      expect(resolved.firstTouch?.canonicalChannel).toBe('google_organic_search');
      expect(resolved.latestTouch?.canonicalChannel).toBe('direct_unknown');
      expect(resolved.latestTouch?.isDirect).toBe(true);
      expect(resolved.lastNonDirectTouch?.canonicalChannel).toBe('instagram_organic');
    });

    it('drops expired touchpoints older than configurable lookback window (90 days)', () => {
      const engine = new AttributionEngineService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        classifier,
        mockConfigService,
      );
      const refNow = new Date('2026-12-17T10:00:00Z');
      const oldTouch = classifier.classifyTouch({
        source: 'facebook',
        medium: 'paid_social',
        timestamp: new Date('2026-06-01T10:00:00Z'), // > 190 days ago
      });
      const freshTouch = classifier.classifyTouch({
        source: 'google',
        medium: 'cpc',
        gclid: 'abc',
        timestamp: new Date('2026-12-15T10:00:00Z'),
      });

      const resolved = engine.resolveMultiTouchState([oldTouch, freshTouch], 90, refNow);
      expect(resolved.firstTouch?.canonicalChannel).toBe('google_ads');
    });

    it('strictly masks all PII fields for marketing scope in Lead Attribution detail', async () => {
      const mockLeadId = new Types.ObjectId();
      const mockLeadDoc = {
        _id: mockLeadId,
        leadId: 'LEAD-9001',
        name: 'Confidential Client Name',
        phone: '9988776655',
        email: 'secret@client.com',
        company: 'Secret Corp',
        city: 'Noida',
        status: 'interested',
        source: 'meta',
        originType: 'website_form',
        serviceCategory: 'crm_development',
        assignedTo: { _id: new Types.ObjectId(), name: 'Sales Rep Riya' },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const mockAttrDoc = {
        lead: mockLeadId,
        crmLeadId: 'LEAD-9001',
        visitorId: 'hr_v1_abc',
        attributionWindowDays: 90,
        consentStatus: 'granted',
        firstTouch: { canonicalChannel: 'facebook_ads', source: 'fb', medium: 'paid_social', isDirect: false },
        latestTouch: { canonicalChannel: 'direct_unknown', source: 'direct', medium: '(none)', isDirect: true },
        lastNonDirectTouch: { canonicalChannel: 'facebook_ads', source: 'fb', medium: 'paid_social', isDirect: false },
      };

      const mockChain = () => ({
        find: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([]),
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
        }),
      });
      const engine = new AttributionEngineService(
        { findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(mockAttrDoc) }) } as any,
        mockChain() as any,
        mockChain() as any,
        {
          findOne: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(mockLeadDoc),
          }),
        } as any,
        classifier,
        mockConfigService,
      );

      const mktScope = resolveAttributionScope({
        _id: new Types.ObjectId(),
        role: 'marketing',
        department: 'Marketing and Lead Tracking',
      });
      expect(mktScope.maskPii).toBe(true);

      const mktDetail: any = await engine.getLeadAttributionDetail('LEAD-9001', mktScope);
      expect(mktDetail.leadSummary.leadId).toBe('LEAD-9001');
      expect(mktDetail.leadSummary.name).toBeUndefined();
      expect(mktDetail.leadSummary.phone).toBeUndefined();
      expect(mktDetail.leadSummary.email).toBeUndefined();
      expect(mktDetail.leadSummary.company).toBeUndefined();
      expect(mktDetail.leadSummary.assignedTo).toBeUndefined();
    });

    it('lists attributed leads for marketing without passing empty path to populate()', async () => {
      const populateSpy = jest.fn().mockImplementation((path: string) => {
        if (!path) {
          throw new Error('FieldPath cannot be constructed with empty string');
        }
        return queryChain;
      });
      const leanMock = jest.fn().mockResolvedValue([
        {
          _id: new Types.ObjectId(),
          leadId: 'LEAD-9002',
          marketingReference: 'MKT-XYZ98765',
          source: 'meta',
          platform: 'ig',
          status: 'new',
          createdAt: new Date(),
        },
      ]);
      const queryChain: any = {
        select: jest.fn().mockReturnThis(),
        populate: populateSpy,
        sort: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        lean: leanMock,
      };
      const engine = new AttributionEngineService(
        { find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) } as any,
        {} as any,
        {} as any,
        {
          find: jest.fn().mockReturnValue(queryChain),
          countDocuments: jest.fn().mockResolvedValue(1),
        } as any,
        classifier,
        mockConfigService,
      );

      const mktScope = resolveAttributionScope({
        _id: new Types.ObjectId(),
        role: 'marketing',
        department: 'Marketing and Lead Tracking',
      });
      const listRes = await engine.listAttributedLeads({ preset: 'last_30_days', page: 1 } as any, mktScope);
      expect(populateSpy).not.toHaveBeenCalled();
      expect(listRes.items).toHaveLength(1);
      expect(listRes.items[0].leadId).toBe('LEAD-9002');
      expect((listRes.items[0] as any).name).toBeUndefined();

      const adminScope = resolveAttributionScope({ _id: new Types.ObjectId(), role: 'admin' });
      await engine.listAttributedLeads({ page: 1 } as any, adminScope);
      expect(populateSpy).toHaveBeenCalledWith('assignedTo', 'name email role');
    });
  });

  describe('AnalyticsMetricsService Safe Ratio (N/A / null on zero denominator)', () => {
    it('returns null instead of Infinity or NaN when denominator is 0', () => {
      const metrics = new AnalyticsMetricsService(
        {} as any, {} as any, {} as any, {} as any, {} as any,
        {} as any, {} as any, {} as any, {} as any, {} as any,
      );
      expect(metrics.safeRatio(25000, 0)).toBeNull();
      expect(metrics.safeRatio(25000, 10)).toBe(2500);
    });
  });

  describe('TouchpointCollectorService Server-Confirmed Conversion Enforcement & Deduplication', () => {
    it('rejects raw web generate_lead attempts and deduplicates duplicate eventIds', async () => {
      const trackingEventModelMock = {
        findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ eventId: 'evt_dup_1' }) }),
      } as any;

      const collector = new TouchpointCollectorService(
        {} as any,
        trackingEventModelMock,
        {} as any,
        {} as any,
        {} as any,
        classifier,
        mockConfigService,
      );

      const webLeadAttempt = await collector.collectPublicWebEvent({
        eventName: 'generate_lead',
        visitorId: 'hr_v1_test',
      } as any);
      expect(webLeadAttempt.recorded).toBe(false);
      expect((webLeadAttempt as any).reason).toBe('generate_lead_server_only');

      const dupResult = await collector.recordConversionEvent({
        eventId: 'evt_dup_1',
        eventName: 'generate_lead',
        eventOrigin: 'crm_server',
        crmLeadId: 'LEAD-100',
      });
      expect(dupResult.recorded).toBe(false);
      expect(dupResult.duplicate).toBe(true);
    });
  });

  describe('AttributionAccessGuard RBAC Enforcement', () => {
    const guard = new AttributionAccessGuard();
    const makeCtx = (user: any) =>
      ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;

    it('allows marketing user in Marketing and Lead Tracking, sales, and admin; blocks development/hr', () => {
      expect(
        guard.canActivate(makeCtx({ role: 'marketing', department: 'Marketing and Lead Tracking' })),
      ).toBe(true);
      expect(guard.canActivate(makeCtx({ role: 'sales' }))).toBe(true);
      expect(guard.canActivate(makeCtx({ role: 'admin' }))).toBe(true);
      expect(() => guard.canActivate(makeCtx({ role: 'development' }))).toThrow();
      expect(() => guard.canActivate(makeCtx({ role: 'hr' }))).toThrow();
    });

    it('isolates sales rep conversion events & links clientRef payments for collected revenue', async () => {
      const salesUid = new Types.ObjectId();
      const ownedLeadId = new Types.ObjectId();
      const clientObjId = new Types.ObjectId();

      const leadModelMock = {
        distinct: jest.fn().mockResolvedValue([ownedLeadId]),
      } as any;
      const trackingEventModelMock = {
        aggregate: jest.fn().mockResolvedValue([]),
        find: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            skip: jest.fn().mockReturnValue({
              limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
            }),
          }),
        }),
        countDocuments: jest.fn().mockResolvedValue(0),
      } as any;

      const dealMock = { find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) } as any;
      const quoMock = { find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) } as any;
      const payMock = {
        find: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            { client: clientObjId, invoiceAmount: 50000, receivedAmount: 35000, status: 'partial' },
          ]),
        }),
      } as any;
      const invMock = { find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) } as any;

      const metrics = new AnalyticsMetricsService(
        leadModelMock, dealMock, payMock, invMock, quoMock,
        {} as any, {} as any, {} as any, {} as any, trackingEventModelMock,
      );

      const salesScope = resolveAttributionScope({ _id: salesUid, role: 'sales' });
      await metrics.getConversionEventsLog({ preset: 'last_30_days' }, salesScope);
      expect(leadModelMock.distinct).toHaveBeenCalled();

      const revLookup = await (metrics as any).getRevenueLookupForLeads([
        { _id: ownedLeadId, clientRef: clientObjId },
      ]);
      expect(revLookup.collectedByLead.get(String(ownedLeadId))).toBe(35000);
      expect(revLookup.bookedByLead.get(String(ownedLeadId))).toBe(50000);
    });
  });

  describe('ExternalIntegrationsService Admin-Controlled Marketing Access Policy', () => {
    it('enforces admin_only, specific_employees, department_head, and marketing_team modes while keeping privacy Admin-only', async () => {
      let currentMode = 'admin_only';
      let currentAllowedIds: string[] = [];
      const mktMember = { _id: new Types.ObjectId(), role: 'marketing', isDepartmentHead: false };
      const otherMktMember = { _id: new Types.ObjectId(), role: 'marketing', isDepartmentHead: false };
      const mktHead = { _id: new Types.ObjectId(), role: 'marketing', isDepartmentHead: true };
      const adminUser = { _id: new Types.ObjectId(), role: 'admin' };

      const configModelMock: any = {
        find: jest.fn(() => ({
          select: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([
              {
                provider: 'privacy',
                configurationMetadata: {
                  marketingEditMode: currentMode,
                  allowedMarketingUserIds: currentAllowedIds,
                },
              },
            ]),
          }),
        })),
        findOne: jest.fn((filter: any) => ({
          select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
          lean: jest.fn().mockResolvedValue(
            filter?.provider === 'privacy'
              ? {
                  provider: 'privacy',
                  configurationMetadata: {
                    marketingEditMode: currentMode,
                    allowedMarketingUserIds: currentAllowedIds,
                  },
                }
              : null,
          ),
        })),
        findOneAndUpdate: jest.fn((_filter: any, update: any) => ({
          select: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(update.$set),
          }),
        })),
      };

      const userModelMock: any = {
        find: jest.fn(() => ({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([
              {
                _id: mktMember._id,
                name: 'VVVV',
                email: 'vvvv@example.com',
                role: 'marketing',
                department: 'Marketing and Lead Tracking',
                isDepartmentHead: false,
              },
            ]),
          }),
        })),
      };

      const svc = new ExternalIntegrationsService(
        configModelMock,
        {} as any,
        mockConfigService,
        classifier,
        undefined,
        userModelMock,
      );

      // 1. Default admin_only: marketing user blocked; Admin receives marketingEmployees list
      await expect(svc.updateConfig('ga4', { measurementId: 'G-TEST1234' }, mktMember)).rejects.toThrow(
        ForbiddenException,
      );
      const adminList = await svc.listConfigs(adminUser);
      expect(adminList.marketingEmployees).toHaveLength(1);
      expect(adminList.marketingEmployees[0].name).toBe('VVVV');
      const mktList = await svc.listConfigs(mktMember);
      expect(mktList.marketingEmployees).toHaveLength(0);

      // 2. specific_employees: ONLY named employee allowed, other marketing member blocked
      currentMode = 'specific_employees';
      currentAllowedIds = [String(mktMember._id)];
      const namedRes = await svc.updateConfig('ga4', { measurementId: 'G-NAMED1' }, mktMember);
      expect(namedRes?.measurementId).toBe('G-NAMED1');
      await expect(
        svc.updateConfig('ga4', { measurementId: 'G-OTHER' }, otherMktMember),
      ).rejects.toThrow(ForbiddenException);

      // 3. department_head: only marketing head allowed, regular member blocked
      currentMode = 'department_head';
      await expect(svc.updateConfig('ga4', { measurementId: 'G-TEST1234' }, mktMember)).rejects.toThrow(
        ForbiddenException,
      );
      const headRes = await svc.updateConfig('ga4', { measurementId: 'G-TEST1234' }, mktHead);
      expect(headRes?.measurementId).toBe('G-TEST1234');

      // 4. marketing_team: marketing employee can edit ga4, but still cannot modify privacy policy
      currentMode = 'marketing_team';
      const empRes = await svc.updateConfig('gtm', { containerId: 'GTM-123456' }, mktMember);
      expect(empRes?.containerId).toBe('GTM-123456');
      await expect(
        svc.updateConfig('privacy', { configurationMetadata: { marketingEditMode: 'admin_only' } }, mktMember),
      ).rejects.toThrow(ForbiddenException);

      // 5. Admin can always update privacy access policy with normalized allowedMarketingUserIds
      const adminRes = await svc.updateConfig(
        'privacy',
        {
          configurationMetadata: {
            marketingEditMode: 'specific_employees',
            allowedMarketingUserIds: [String(mktMember._id), 'invalid-id'],
          },
        },
        adminUser,
      );
      expect(adminRes?.configurationMetadata?.marketingEditMode).toBe('specific_employees');
      expect(adminRes?.configurationMetadata?.allowedMarketingUserIds).toEqual([String(mktMember._id)]);
    });
  });
});
