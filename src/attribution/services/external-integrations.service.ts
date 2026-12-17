import { BadRequestException, ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  TrackingIntegrationConfig,
  TrackingIntegrationConfigDocument,
} from '../schemas/tracking-integration-config.schema';
import {
  ExternalAnalyticsMetric,
  ExternalAnalyticsMetricDocument,
} from '../schemas/external-analytics-metric.schema';
import { UpdateIntegrationConfigDto } from '../dto/integration-config.dto';
import { decryptSecret, encryptSecret } from '../../google-sheets/utils/google-crypto.util';
import { ChannelClassifierService } from './channel-classifier.service';
import { AuditService } from '../../audit/audit.service';
import { User, UserDocument } from '../../users/schemas/user.schema';

export const TRACKING_PROVIDERS = [
  'ga4',
  'gtm',
  'gsc',
  'google_ads',
  'meta_capi',
  'looker_studio',
  'privacy',
] as const;

@Injectable()
export class ExternalIntegrationsService {
  private readonly logger = new Logger(ExternalIntegrationsService.name);

  constructor(
    @InjectModel(TrackingIntegrationConfig.name)
    private readonly configModel: Model<TrackingIntegrationConfigDocument>,
    @InjectModel(ExternalAnalyticsMetric.name)
    private readonly externalMetricModel: Model<ExternalAnalyticsMetricDocument>,
    private readonly configService: ConfigService,
    private readonly classifier: ChannelClassifierService,
    @Optional() private readonly auditService?: AuditService,
    @Optional()
    @InjectModel(User.name)
    private readonly userModel?: Model<UserDocument>,
  ) {}

  private getEncryptionKey(): string {
    return (
      this.configService.get<string>('GOOGLE_SHEETS_ENCRYPTION_KEY') ||
      this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') ||
      this.configService.get<string>('JWT_SECRET') ||
      'hiverift-attribution-secret-fallback-v1'
    );
  }

  private toIstYmd(d: Date): string {
    const istMs = d.getTime() + 330 * 60 * 1000;
    return new Date(istMs).toISOString().slice(0, 10);
  }

  private sanitizeConfigResponse(doc: any) {
    if (!doc) return null;
    return {
      provider: doc.provider,
      connectionStatus: doc.connectionStatus || 'pending_connection',
      measurementId: doc.measurementId || '',
      propertyId: doc.propertyId || '',
      containerId: doc.containerId || '',
      stagingContainerId: doc.stagingContainerId || '',
      datasetId: doc.datasetId || '',
      adAccountId: doc.adAccountId || '',
      siteUrl: doc.siteUrl || '',
      customerId: doc.customerId || '',
      testEventCode: doc.testEventCode || '',
      attributionWindowDays: doc.attributionWindowDays || 90,
      hasAccessToken: Boolean(doc.encryptedAccessToken),
      hasRefreshToken: Boolean(doc.encryptedRefreshToken),
      hasApiSecret: Boolean(doc.encryptedApiSecret),
      configurationMetadata: doc.configurationMetadata || {},
      lastSyncAt: doc.lastSyncAt || null,
      lastSyncError: doc.lastSyncError || null,
      updatedAt: doc.updatedAt || null,
    };
  }

  private normalizeAllowedUserIds(raw: any): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    for (const item of raw) {
      const id = String(item || '').trim();
      if (id && Types.ObjectId.isValid(id)) {
        seen.add(id);
      }
    }
    return Array.from(seen);
  }

  private normalizePolicy(meta?: Record<string, any>): {
    marketingEditMode: 'admin_only' | 'specific_employees' | 'department_head' | 'marketing_team';
    allowedMarketingUserIds: string[];
  } {
    const rawMode = String(meta?.marketingEditMode || 'admin_only');
    const marketingEditMode = (
      ['admin_only', 'specific_employees', 'department_head', 'marketing_team'].includes(rawMode)
        ? rawMode
        : 'admin_only'
    ) as 'admin_only' | 'specific_employees' | 'department_head' | 'marketing_team';
    return {
      marketingEditMode,
      allowedMarketingUserIds: this.normalizeAllowedUserIds(meta?.allowedMarketingUserIds),
    };
  }

  private canUserModifyProvider(
    user: any,
    provider: string,
    policy: {
      marketingEditMode: string;
      allowedMarketingUserIds: string[];
    },
  ): boolean {
    const role = String(user?.role || '').toLowerCase().trim();
    if (['admin', 'management', 'super_admin', 'superadmin'].includes(role)) {
      return true;
    }
    if (provider === 'privacy') {
      // Governance & access policy settings remain strictly Admin-only
      return false;
    }
    if (!['marketing', 'digital_marketing'].includes(role)) {
      return false;
    }
    if (policy.marketingEditMode === 'marketing_team') {
      return true;
    }
    if (policy.marketingEditMode === 'department_head') {
      return Boolean(user?.isDepartmentHead);
    }
    if (policy.marketingEditMode === 'specific_employees') {
      const uid = String(user?._id || user?.id || user?.sub || '').trim();
      return Boolean(uid && policy.allowedMarketingUserIds.includes(uid));
    }
    return false;
  }

  private async getMarketingEditPolicy() {
    const privacyDoc = await this.configModel
      .findOne({ provider: 'privacy' }, { configurationMetadata: 1 })
      .lean();
    return this.normalizePolicy(privacyDoc?.configurationMetadata);
  }

  async listConfigs(user?: any) {
    // Select encrypted fields ONLY to compute boolean presence flags (never return raw ciphertext!)
    const docs = await this.configModel
      .find({})
      .select('+encryptedAccessToken +encryptedRefreshToken +encryptedApiSecret')
      .lean();

    const byProvider = new Map<string, any>();
    for (const d of docs) {
      byProvider.set(d.provider, this.sanitizeConfigResponse(d));
    }

    const items = TRACKING_PROVIDERS.map((provider) => {
      if (byProvider.has(provider)) return byProvider.get(provider);
      return {
        provider,
        connectionStatus: 'pending_connection',
        measurementId: '',
        propertyId: '',
        containerId: '',
        stagingContainerId: '',
        datasetId: '',
        adAccountId: '',
        siteUrl: '',
        customerId: '',
        testEventCode: '',
        attributionWindowDays: Number(
          this.configService.get<string>('ATTRIBUTION_WINDOW_DAYS') || 90,
        ),
        hasAccessToken: false,
        hasRefreshToken: false,
        hasApiSecret: false,
        configurationMetadata: {},
        lastSyncAt: null,
        lastSyncError: null,
        updatedAt: null,
      };
    });

    // Safe boolean presence report of environment-level integration defaults (never expose values!)
    const envStatus = {
      ga4MeasurementIdEnv: Boolean(this.configService.get<string>('GA4_MEASUREMENT_ID')),
      ga4ApiSecretEnv: Boolean(this.configService.get<string>('GA4_API_SECRET')),
      metaDatasetIdEnv: Boolean(this.configService.get<string>('META_DATASET_ID')),
      metaCapiTokenEnv: Boolean(
        this.configService.get<string>('META_CAPI_ACCESS_TOKEN') ||
          this.configService.get<string>('META_SYSTEM_USER_TOKEN'),
      ),
      attributionWindowDaysEnv: Number(
        this.configService.get<string>('ATTRIBUTION_WINDOW_DAYS') || 90,
      ),
    };

    const privacyDoc = docs.find((d: any) => d.provider === 'privacy');
    const policy = this.normalizePolicy(privacyDoc?.configurationMetadata);
    const role = String(user?.role || '').toLowerCase().trim();
    const isAdmin = ['admin', 'management', 'super_admin', 'superadmin'].includes(role);
    const canEditIntegrations = user
      ? this.canUserModifyProvider(user, 'ga4', policy)
      : false;

    let marketingEmployees: Array<{
      _id: string;
      name: string;
      email: string;
      role: string;
      department?: string;
      designation?: string;
      isDepartmentHead?: boolean;
    }> = [];

    if (isAdmin && this.userModel) {
      const mktUsers = await this.userModel
        .find(
          {
            isActive: { $ne: false },
            role: { $in: ['marketing', 'digital_marketing'] },
          },
          {
            _id: 1,
            name: 1,
            email: 1,
            role: 1,
            department: 1,
            designation: 1,
            isDepartmentHead: 1,
          },
        )
        .sort({ name: 1 })
        .lean();

      marketingEmployees = mktUsers.map((u: any) => ({
        _id: String(u._id),
        name: u.name || u.email || 'Unnamed Employee',
        email: u.email || '',
        role: u.role || 'marketing',
        department: u.department || '',
        designation: u.designation || '',
        isDepartmentHead: Boolean(u.isDepartmentHead),
      }));
    }

    return {
      providers: items,
      envStatus,
      marketingEditMode: policy.marketingEditMode,
      allowedMarketingUserIds: isAdmin ? policy.allowedMarketingUserIds : [],
      marketingEmployees,
      canEditIntegrations,
    };
  }

  async updateConfig(provider: string, dto: UpdateIntegrationConfigDto, user: any) {
    const cleanProvider = String(provider || '').toLowerCase().trim();
    if (!TRACKING_PROVIDERS.includes(cleanProvider as any)) {
      throw new BadRequestException(`Unsupported integration provider: ${provider}`);
    }

    const policy = await this.getMarketingEditPolicy();
    if (!this.canUserModifyProvider(user, cleanProvider, policy)) {
      throw new ForbiddenException(
        cleanProvider === 'privacy'
          ? 'Only Admin / Super Admin can update privacy & integration access policies.'
          : 'Integration Settings are currently locked to Admin / Super Admin. Ask Admin to grant Marketing access.',
      );
    }

    const existing = await this.configModel
      .findOne({ provider: cleanProvider })
      .select('+encryptedAccessToken +encryptedRefreshToken +encryptedApiSecret')
      .lean();

    const masterKey = this.getEncryptionKey();
    const updateData: Record<string, any> = {
      provider: cleanProvider,
      updatedBy: user?._id ? new Types.ObjectId(String(user._id)) : undefined,
      lastSyncError: null,
    };

    const directFields = [
      'measurementId',
      'propertyId',
      'containerId',
      'stagingContainerId',
      'datasetId',
      'adAccountId',
      'siteUrl',
      'customerId',
      'testEventCode',
      'attributionWindowDays',
    ] as const;

    for (const f of directFields) {
      if ((dto as any)[f] !== undefined) {
        updateData[f] = (dto as any)[f];
      }
    }

    if (dto.configurationMetadata !== undefined) {
      const nextMeta = {
        ...(existing?.configurationMetadata || {}),
        ...dto.configurationMetadata,
      };
      if (cleanProvider === 'privacy') {
        if (
          nextMeta.marketingEditMode !== undefined &&
          !['admin_only', 'specific_employees', 'department_head', 'marketing_team'].includes(
            String(nextMeta.marketingEditMode),
          )
        ) {
          throw new BadRequestException('Invalid marketingEditMode option');
        }
        if (nextMeta.allowedMarketingUserIds !== undefined) {
          nextMeta.allowedMarketingUserIds = this.normalizeAllowedUserIds(
            nextMeta.allowedMarketingUserIds,
          );
        }
      }
      updateData.configurationMetadata = nextMeta;
    }

    if (dto.accessToken && dto.accessToken.trim()) {
      updateData.encryptedAccessToken = encryptSecret(dto.accessToken.trim(), masterKey);
    }
    if (dto.refreshToken && dto.refreshToken.trim()) {
      updateData.encryptedRefreshToken = encryptSecret(dto.refreshToken.trim(), masterKey);
    }
    if (dto.apiSecret && dto.apiSecret.trim()) {
      updateData.encryptedApiSecret = encryptSecret(dto.apiSecret.trim(), masterKey);
    }

    const merged = { ...(existing || {}), ...updateData };
    const hasToken =
      Boolean(merged.encryptedAccessToken) ||
      Boolean(merged.encryptedRefreshToken) ||
      Boolean(merged.encryptedApiSecret);

    let nextStatus = 'pending_connection';
    if (dto.enabled === false) {
      nextStatus = 'disabled';
    } else if (cleanProvider === 'gtm' && merged.containerId) {
      nextStatus = 'connected';
    } else if (cleanProvider === 'privacy' || cleanProvider === 'looker_studio') {
      nextStatus = 'connected';
    } else if (cleanProvider === 'ga4' && (merged.measurementId || merged.propertyId)) {
      nextStatus = hasToken ? 'connected' : 'pending_connection';
    } else if (cleanProvider === 'gsc' && merged.siteUrl) {
      nextStatus = hasToken ? 'connected' : 'pending_connection';
    } else if (cleanProvider === 'google_ads' && merged.customerId) {
      nextStatus = hasToken ? 'connected' : 'pending_connection';
    } else if (cleanProvider === 'meta_capi' && merged.datasetId) {
      nextStatus = hasToken ? 'connected' : 'pending_connection';
    }
    updateData.connectionStatus = nextStatus;

    const updated = await this.configModel
      .findOneAndUpdate(
        { provider: cleanProvider },
        { $set: updateData },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      )
      .select('+encryptedAccessToken +encryptedRefreshToken +encryptedApiSecret')
      .lean();

    if (this.auditService && user?._id) {
      await this.auditService
        .log({
          userId: String(user._id),
          action: 'UPDATE_ATTRIBUTION_INTEGRATION',
          module: 'attribution',
          recordId: cleanProvider,
          newValue: { provider: cleanProvider, connectionStatus: nextStatus },
          description: `Updated ${cleanProvider} integration settings (${nextStatus})`,
        })
        .catch(() => {});
    }

    return this.sanitizeConfigResponse(updated);
  }

  async syncProviderMetrics(provider: string, startDate?: string, endDate?: string, user?: any) {
    const cleanProvider = String(provider || '').toLowerCase().trim();
    if (user) {
      const policy = await this.getMarketingEditPolicy();
      if (!this.canUserModifyProvider(user, cleanProvider, policy)) {
        throw new ForbiddenException(
          'Integration Sync is currently locked to Admin / Super Admin. Ask Admin to grant Marketing access.',
        );
      }
    }
    const doc = await this.configModel
      .findOne({ provider: cleanProvider })
      .select('+encryptedAccessToken +encryptedRefreshToken +encryptedApiSecret')
      .lean();

    const endYmd = endDate || this.toIstYmd(new Date());
    const startDt = new Date(`${endYmd}T00:00:00.000Z`);
    startDt.setUTCDate(startDt.getUTCDate() - 29);
    const startYmd = startDate || startDt.toISOString().slice(0, 10);

    if (!doc) {
      return {
        synced: false,
        provider: cleanProvider,
        status: 'pending_connection',
        rowsSynced: 0,
        message: `${cleanProvider.toUpperCase()} is not configured yet. Add credentials in Integration Settings.`,
      };
    }

    const masterKey = this.getEncryptionKey();
    const accessToken = doc.encryptedAccessToken
      ? decryptSecret(doc.encryptedAccessToken, masterKey)
      : '';

    if (cleanProvider === 'ga4') {
      if (!doc.propertyId || !accessToken) {
        return this.markPending(
          cleanProvider,
          'GA4 Property ID or OAuth Access Token missing. Showing pending_connection without fabricating data.',
        );
      }
      return this.syncGa4DataApi(doc.propertyId, accessToken, startYmd, endYmd);
    }

    if (cleanProvider === 'gsc') {
      if (!doc.siteUrl || !accessToken) {
        return this.markPending(
          cleanProvider,
          'Search Console Site URL or OAuth Access Token missing. SEO clicks will appear once connected.',
        );
      }
      return this.syncSearchConsoleApi(doc.siteUrl, accessToken, startYmd, endYmd);
    }

    if (cleanProvider === 'meta_capi' || cleanProvider === 'meta_ads') {
      const metaToken =
        accessToken ||
        this.configService.get<string>('META_SYSTEM_USER_TOKEN') ||
        this.configService.get<string>('META_CAPI_ACCESS_TOKEN') ||
        '';
      if (!doc.adAccountId || !metaToken) {
        return this.markPending(
          cleanProvider,
          'Meta Ad Account ID or System User Token missing for Ads Insights sync.',
        );
      }
      return this.syncMetaInsights(doc.adAccountId, metaToken, startYmd, endYmd);
    }

    return {
      synced: false,
      provider: cleanProvider,
      status: doc.connectionStatus || 'pending_connection',
      rowsSynced: 0,
      message: `${cleanProvider.toUpperCase()} does not require scheduled pull sync (manual spend/webhooks or passive config).`,
    };
  }

  private async markPending(provider: string, message: string) {
    await this.configModel.updateOne(
      { provider },
      { $set: { connectionStatus: 'pending_connection', lastSyncError: message } },
    );
    return { synced: false, provider, status: 'pending_connection', rowsSynced: 0, message };
  }

  private async syncGa4DataApi(
    propertyId: string,
    accessToken: string,
    startYmd: string,
    endYmd: string,
  ) {
    try {
      const res = await fetch(
        `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:runReport`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            dateRanges: [{ startDate: startYmd, endDate: endYmd }],
            dimensions: [
              { name: 'date' },
              { name: 'sessionSource' },
              { name: 'sessionMedium' },
              { name: 'sessionCampaignName' },
              { name: 'landingPagePlusQueryString' },
              { name: 'deviceCategory' },
            ],
            metrics: [
              { name: 'sessions' },
              { name: 'totalUsers' },
              { name: 'engagedSessions' },
              { name: 'keyEvents' },
            ],
            limit: 5000,
          }),
        },
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        const msg = `GA4 Data API HTTP ${res.status}: ${errText.slice(0, 200)}`;
        await this.configModel.updateOne(
          { provider: 'ga4' },
          { $set: { connectionStatus: 'error', lastSyncError: msg } },
        );
        return { synced: false, provider: 'ga4', status: 'error', rowsSynced: 0, message: msg };
      }

      const data: any = await res.json();
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      let rowsSynced = 0;

      for (const row of rows) {
        const dVals = row.dimensionValues || [];
        const mVals = row.metricValues || [];
        const rawDate = String(dVals[0]?.value || '');
        const ymd =
          rawDate.length === 8
            ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
            : endYmd;
        const src = String(dVals[1]?.value || '(direct)');
        const med = String(dVals[2]?.value || '(none)');
        const camp = String(dVals[3]?.value || '(not set)');
        const landingRaw = String(dVals[4]?.value || '/');
        const device = String(dVals[5]?.value || 'unknown');

        const classified = this.classifier.classifyTouch({
          source: src,
          medium: med,
          campaign: camp,
          landingPath: landingRaw,
        });

        await this.externalMetricModel.updateOne(
          {
            provider: 'ga4',
            date: ymd,
            source: classified.source,
            medium: classified.medium,
            campaign: classified.campaign || camp,
            landingPath: classified.landingPath || '/',
            device,
          },
          {
            $set: {
              canonicalChannel: classified.canonicalChannel,
              sessions: Number(mVals[0]?.value || 0),
              users: Number(mVals[1]?.value || 0),
              engagedSessions: Number(mVals[2]?.value || 0),
              keyEvents: Number(mVals[3]?.value || 0),
              syncedAt: new Date(),
            },
          },
          { upsert: true },
        );
        rowsSynced++;
      }

      await this.configModel.updateOne(
        { provider: 'ga4' },
        { $set: { connectionStatus: 'connected', lastSyncAt: new Date(), lastSyncError: null } },
      );
      return { synced: true, provider: 'ga4', status: 'connected', rowsSynced };
    } catch (err: any) {
      const msg = err?.message || 'GA4 sync exception';
      this.logger.warn(`GA4 sync failed: ${msg}`);
      await this.configModel.updateOne(
        { provider: 'ga4' },
        { $set: { connectionStatus: 'error', lastSyncError: msg } },
      );
      return { synced: false, provider: 'ga4', status: 'error', rowsSynced: 0, message: msg };
    }
  }

  private async syncSearchConsoleApi(
    siteUrl: string,
    accessToken: string,
    startYmd: string,
    endYmd: string,
  ) {
    try {
      const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
        siteUrl,
      )}/searchAnalytics/query`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          startDate: startYmd,
          endDate: endYmd,
          dimensions: ['date', 'page', 'device'],
          rowLimit: 5000,
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        const msg = `Search Console API HTTP ${res.status}: ${errText.slice(0, 200)}`;
        await this.configModel.updateOne(
          { provider: 'gsc' },
          { $set: { connectionStatus: 'error', lastSyncError: msg } },
        );
        return { synced: false, provider: 'gsc', status: 'error', rowsSynced: 0, message: msg };
      }

      const data: any = await res.json();
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      let rowsSynced = 0;

      for (const row of rows) {
        const keys = row.keys || [];
        const ymd = String(keys[0] || endYmd);
        const page = this.classifier.sanitizeLandingPath(keys[1] || '/') || '/';
        const device = String(keys[2] || 'all').toLowerCase();

        await this.externalMetricModel.updateOne(
          {
            provider: 'gsc',
            date: ymd,
            source: 'google_search_console',
            medium: 'organic',
            campaign: 'seo',
            landingPath: page,
            device,
          },
          {
            $set: {
              canonicalChannel: 'google_organic_search',
              clicks: Number(row.clicks || 0),
              impressions: Number(row.impressions || 0),
              ctr: Number(row.ctr || 0),
              position: Number(row.position || 0),
              syncedAt: new Date(),
            },
          },
          { upsert: true },
        );
        rowsSynced++;
      }

      await this.configModel.updateOne(
        { provider: 'gsc' },
        { $set: { connectionStatus: 'connected', lastSyncAt: new Date(), lastSyncError: null } },
      );
      return { synced: true, provider: 'gsc', status: 'connected', rowsSynced };
    } catch (err: any) {
      const msg = err?.message || 'GSC sync exception';
      await this.configModel.updateOne(
        { provider: 'gsc' },
        { $set: { connectionStatus: 'error', lastSyncError: msg } },
      );
      return { synced: false, provider: 'gsc', status: 'error', rowsSynced: 0, message: msg };
    }
  }

  private async syncMetaInsights(
    adAccountId: string,
    accessToken: string,
    startYmd: string,
    endYmd: string,
  ) {
    try {
      const act = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;
      const timeRange = encodeURIComponent(JSON.stringify({ since: startYmd, until: endYmd }));
      const url = `https://graph.facebook.com/v20.0/${encodeURIComponent(
        act,
      )}/insights?level=campaign&time_increment=1&fields=campaign_id,campaign_name,spend,clicks,impressions,date_start&time_range=${timeRange}&access_token=${encodeURIComponent(
        accessToken,
      )}`;

      const res = await fetch(url);
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        const msg = `Meta Insights API HTTP ${res.status}: ${errText.slice(0, 200)}`;
        await this.configModel.updateOne(
          { provider: 'meta_capi' },
          { $set: { lastSyncError: msg } },
        );
        return { synced: false, provider: 'meta_ads', status: 'error', rowsSynced: 0, message: msg };
      }

      const data: any = await res.json();
      const rows = Array.isArray(data?.data) ? data.data : [];
      let rowsSynced = 0;

      for (const row of rows) {
        await this.externalMetricModel.updateOne(
          {
            provider: 'meta_ads',
            date: String(row.date_start || endYmd),
            source: 'meta',
            medium: 'paid_social',
            campaign: String(row.campaign_name || row.campaign_id || 'meta_campaign'),
            landingPath: '/',
            device: 'all',
          },
          {
            $set: {
              canonicalChannel: 'meta_ads',
              campaignId: String(row.campaign_id || ''),
              spend: Number(row.spend || 0),
              clicks: Number(row.clicks || 0),
              impressions: Number(row.impressions || 0),
              syncedAt: new Date(),
            },
          },
          { upsert: true },
        );
        rowsSynced++;
      }

      await this.configModel.updateOne(
        { provider: 'meta_capi' },
        { $set: { connectionStatus: 'connected', lastSyncAt: new Date(), lastSyncError: null } },
      );
      return { synced: true, provider: 'meta_ads', status: 'connected', rowsSynced };
    } catch (err: any) {
      const msg = err?.message || 'Meta insights sync error';
      return { synced: false, provider: 'meta_ads', status: 'error', rowsSynced: 0, message: msg };
    }
  }

  /**
   * Generates the consent-aware first-party tracking script for www.hiverift.com.
   * Zero browser fingerprinting, zero PII collection, Google Consent Mode v2 integrated,
   * and GTM dataLayer push strictly AFTER backend confirmation.
   */
  generateWebsiteSdkScript(apiBaseUrl: string): string {
    const cleanBase = String(apiBaseUrl || '/api/v1').replace(/\/+$/, '');
    return `/* HiveRift First-Party Marketing Attribution & Consent SDK v1.0 */
(function (w, d) {
  'use strict';
  if (w.__hiveRiftSdkInitialized) return;
  w.__hiveRiftSdkInitialized = true;

  var API_BASE = '${cleanBase}';
  var CONSENT_KEY = 'hr_consent_v1';
  var ATTR_KEY = 'hr_attribution_v1';
  var WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
  var FORM_STARTED = {};
  var LAST_ROUTE_PV = '';

  function safeParse(str, fallback) {
    try { return str ? JSON.parse(str) : fallback; } catch (_) { return fallback; }
  }

  function uuidV4() {
    if (w.crypto && w.crypto.randomUUID) return w.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function getConsent() {
    var saved = safeParse(w.localStorage.getItem(CONSENT_KEY), null);
    if (saved && saved.signals) return saved;
    return {
      status: 'pending',
      version: 'v1',
      signals: {
        analytics_storage: 'denied',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      },
    };
  }

  function syncGtagConsent(signals) {
    if (typeof w.gtag === 'function') {
      w.gtag('consent', 'update', signals);
    } else {
      w.dataLayer = w.dataLayer || [];
      w.dataLayer.push(['consent', 'update', signals]);
    }
  }

  function getOrCreateAttrState() {
    var consent = getConsent();
    var allowed = consent.signals.analytics_storage === 'granted';
    var existing = safeParse(w.localStorage.getItem(ATTR_KEY), null);
    var now = Date.now();
    if (existing && existing.expiresAt && existing.expiresAt > now) {
      return existing;
    }
    return {
      visitorId: allowed ? 'hr_v1_' + uuidV4() : 'anon_' + uuidV4(),
      firstTouch: null,
      latestTouch: null,
      lastNonDirectTouch: null,
      expiresAt: now + WINDOW_MS,
    };
  }

  function postJson(path, payload) {
    try {
      var url = API_BASE + path;
      if (navigator.sendBeacon && path.indexOf('/event') > -1) {
        var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(function () {});
    } catch (_) {}
  }

  function readUrlParams() {
    var params = new URLSearchParams(w.location.search || '');
    var pick = function (k) {
      var v = params.get(k);
      if (!v || v.indexOf('@') > -1) return undefined; // Never retain email-like strings
      return v.slice(0, 128);
    };
    var refHost = '';
    try {
      if (d.referrer) {
        var u = new URL(d.referrer);
        if (u.hostname && u.hostname !== w.location.hostname) refHost = u.hostname;
      }
    } catch (_) {}
    return {
      source: pick('utm_source'),
      medium: pick('utm_medium'),
      campaign: pick('utm_campaign'),
      content: pick('utm_content'),
      term: pick('utm_term'),
      utmId: pick('utm_id'),
      gclid: pick('gclid'),
      gbraid: pick('gbraid'),
      wbraid: pick('wbraid'),
      fbclid: pick('fbclid'),
      adId: pick('ad_id'),
      adsetId: pick('adset_id'),
      placement: pick('placement'),
      landingPath: (w.location.pathname || '/').slice(0, 255),
      referrerHost: refHost || undefined,
    };
  }

  function isDirectSignal(sig) {
    return !(
      sig.source ||
      sig.medium ||
      sig.campaign ||
      sig.gclid ||
      sig.gbraid ||
      sig.wbraid ||
      sig.fbclid ||
      sig.referrerHost
    );
  }

  function captureTouchpoint() {
    var sig = readUrlParams();
    var consent = getConsent();
    var state = getOrCreateAttrState();
    var snap = Object.assign({}, sig, { timestamp: new Date().toISOString() });

    if (!state.firstTouch) state.firstTouch = snap;
    state.latestTouch = snap;
    if (!isDirectSignal(sig)) state.lastNonDirectTouch = snap;
    state.expiresAt = Date.now() + WINDOW_MS;

    if (consent.signals.analytics_storage === 'granted') {
      w.localStorage.setItem(ATTR_KEY, JSON.stringify(state));
      postJson('/attribution/public/touchpoint', Object.assign({
        visitorId: state.visitorId,
        consentStatus: consent.status,
        consentVersion: consent.version,
        consentSignals: consent.signals,
      }, sig));
    }
    return state;
  }

  function trackPageView() {
    var currentPath = (w.location.pathname || '/') + (w.location.search || '');
    if (currentPath === LAST_ROUTE_PV) return;
    LAST_ROUTE_PV = currentPath;
    var state = captureTouchpoint();
    var touch = state.lastNonDirectTouch || state.latestTouch || {};
    var consent = getConsent();
    postJson('/attribution/public/event', {
      eventId: 'pv_' + uuidV4(),
      eventName: 'page_view',
      visitorId: state.visitorId,
      source: touch.source,
      medium: touch.medium,
      campaign: touch.campaign,
      pagePath: w.location.pathname || '/',
      consentGranted: consent.signals.analytics_storage === 'granted',
    });
  }

  // SPA navigation listener
  var origPush = w.history && w.history.pushState;
  if (origPush) {
    w.history.pushState = function () {
      var ret = origPush.apply(this, arguments);
      setTimeout(trackPageView, 50);
      return ret;
    };
  }
  w.addEventListener('popstate', function () { setTimeout(trackPageView, 50); });

  // Form start listener (once per form element)
  d.addEventListener('focusin', function (e) {
    var target = e.target;
    if (!target || !target.form) return;
    var formKey = target.form.id || target.form.name || 'default_form';
    if (FORM_STARTED[formKey]) return;
    FORM_STARTED[formKey] = true;
    var state = getOrCreateAttrState();
    var touch = state.lastNonDirectTouch || state.latestTouch || {};
    postJson('/attribution/public/event', {
      eventId: 'fs_' + uuidV4(),
      eventName: 'form_start',
      visitorId: state.visitorId,
      source: touch.source,
      medium: touch.medium,
      campaign: touch.campaign,
      formType: formKey,
      pagePath: w.location.pathname || '/',
      consentGranted: getConsent().signals.analytics_storage === 'granted',
    });
  }, true);

  // Tel & WhatsApp click listener
  d.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!el) return;
    var href = String(el.getAttribute('href') || '').toLowerCase();
    var evName = null;
    if (href.indexOf('tel:') === 0) evName = 'click_phone';
    else if (href.indexOf('wa.me/') > -1 || href.indexOf('api.whatsapp.com') > -1) evName = 'click_whatsapp';
    if (!evName) return;
    var state = getOrCreateAttrState();
    var touch = state.lastNonDirectTouch || state.latestTouch || {};
    postJson('/attribution/public/event', {
      eventId: evName + '_' + uuidV4(),
      eventName: evName,
      visitorId: state.visitorId,
      source: touch.source,
      medium: touch.medium,
      campaign: touch.campaign,
      pagePath: w.location.pathname || '/',
      consentGranted: getConsent().signals.analytics_storage === 'granted',
    });
  }, true);

  w.HiveRiftConsent = {
    grant: function (customSignals, version) {
      var signals = Object.assign({
        analytics_storage: 'granted',
        ad_storage: 'granted',
        ad_user_data: 'granted',
        ad_personalization: 'granted',
      }, customSignals || {});
      var record = { status: 'granted', version: version || 'v1', signals: signals };
      w.localStorage.setItem(CONSENT_KEY, JSON.stringify(record));
      syncGtagConsent(signals);
      var state = captureTouchpoint();
      postJson('/attribution/public/consent', {
        visitorId: state.visitorId,
        consentStatus: 'granted',
        consentVersion: record.version,
        consentSignals: signals,
      });
    },
    withdraw: function (version) {
      var signals = {
        analytics_storage: 'denied',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      };
      var record = { status: 'denied', version: version || 'v1', signals: signals };
      w.localStorage.setItem(CONSENT_KEY, JSON.stringify(record));
      syncGtagConsent(signals);
      var prev = safeParse(w.localStorage.getItem(ATTR_KEY), null);
      w.localStorage.removeItem(ATTR_KEY);
      if (prev && prev.visitorId) {
        postJson('/attribution/public/consent', {
          visitorId: prev.visitorId,
          consentStatus: 'denied',
          consentVersion: record.version,
          consentSignals: signals,
        });
      }
    },
    getStatus: getConsent,
  };

  w.HiveRiftAttribution = {
    getState: getOrCreateAttrState,
    enrichLeadPayload: function (basePayload) {
      var state = getOrCreateAttrState();
      var touch = state.lastNonDirectTouch || state.latestTouch || state.firstTouch || {};
      var consent = getConsent();
      return Object.assign({}, basePayload || {}, {
        originType: 'website_form',
        visitorId: state.visitorId,
        utmSource: touch.source,
        utmMedium: touch.medium,
        utmCampaign: touch.campaign,
        utmContent: touch.content,
        utmTerm: touch.term,
        utmId: touch.utmId,
        gclid: touch.gclid,
        gbraid: touch.gbraid,
        wbraid: touch.wbraid,
        fbclid: touch.fbclid,
        adId: touch.adId,
        adsetId: touch.adsetId,
        placement: touch.placement,
        landingPath: touch.landingPath || w.location.pathname || '/',
        referrerHost: touch.referrerHost,
        consentStatus: consent.status,
        consentVersion: consent.version,
      });
    },
    trackLeadSuccess: function (meta) {
      // Call ONLY inside backend 200/201 callback after CRM Lead is created
      w.dataLayer = w.dataLayer || [];
      w.dataLayer.push({
        event: 'hiverift_lead_success',
        service_category: (meta && meta.serviceCategory) || 'general',
        form_type: (meta && meta.formType) || 'quote',
        crm_lead_id: (meta && meta.crmLeadId) || undefined,
      });
    },
  };

  trackPageView();
})(window, document);
`;
  }
}
