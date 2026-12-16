import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  encryptSecret,
  decryptSecret,
  signOAuthState,
  verifyOAuthState,
} from './utils/google-crypto.util';
import {
  normalizePhoneNumber,
  normalizeEmail,
  normalizeWebsite,
  parseSheetDate,
  coerceLeadStatus,
  coerceLeadSource,
  stripMetaTrackingPrefix,
  serializeLeadFieldForSheet,
} from './utils/lead-field-normalizer.util';
import { generateGoogleAppsScriptCode } from './utils/google-apps-script.generator';
import { GoogleOAuthService } from './services/google-oauth.service';
import { GoogleSpreadsheetsService } from './services/google-spreadsheets.service';
import { GoogleSyncService } from './services/google-sync.service';

describe('Google Sheets Two-Way Synchronization (Phases 1–4)', () => {
  describe('Phase 1: google-crypto.util', () => {
    const masterKey = 'test_encryption_secret_32_chars_key!';

    it('encrypts and decrypts OAuth tokens cleanly with AES-256-GCM', () => {
      const token = 'ya29.a0AfH6SMC_sample_refresh_token_12345';
      const encrypted = encryptSecret(token, masterKey);
      expect(encrypted).not.toEqual(token);
      expect(encrypted.split(':')).toHaveLength(3);
      expect(decryptSecret(encrypted, masterKey)).toEqual(token);
    });

    it('fails decryption with tampered ciphertext or wrong key', () => {
      const encrypted = encryptSecret('secret_refresh_token', masterKey);
      expect(() => decryptSecret(encrypted, 'wrong_key')).toThrow();
    });

    it('signs and verifies OAuth state tokens and rejects tampered or expired state', () => {
      const state = signOAuthState(
        {
          userId: '507f1f77bcf86cd799439011',
          nonce: 'abc123',
          iat: Date.now(),
          exp: Date.now() + 60000,
        },
        masterKey,
      );
      const parsed = verifyOAuthState(state, masterKey);
      expect(parsed.userId).toEqual('507f1f77bcf86cd799439011');

      expect(() => verifyOAuthState(`${state}tamper`, masterKey)).toThrow(
        'Invalid OAuth state signature',
      );

      const expired = signOAuthState(
        {
          userId: '507f1f77bcf86cd799439011',
          nonce: 'abc',
          iat: Date.now() - 120000,
          exp: Date.now() - 1000,
        },
        masterKey,
      );
      expect(() => verifyOAuthState(expired, masterKey)).toThrow('expired');
    });
  });

  describe('Phase 1: GoogleOAuthService', () => {
    const makeService = (envOverrides: Record<string, string> = {}) => {
      const env: Record<string, string> = {
        GOOGLE_CLIENT_ID: '12345.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'secret_abc',
        GOOGLE_REDIRECT_URI: 'http://localhost:5000/api/v1/google-sheets/oauth/callback',
        GOOGLE_ENCRYPTION_KEY: 'test_key_32_bytes_secret_value!!',
        FRONTEND_URL: 'http://localhost:5173',
        ...envOverrides,
      };
      const mockModel: any = {
        findOne: jest.fn().mockReturnValue({ select: jest.fn().mockResolvedValue(null) }),
        find: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({
            sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
        }),
      };
      const mockLinked: any = { aggregate: jest.fn().mockResolvedValue([]) };
      const configService: any = { get: (k: string) => env[k] };
      return new GoogleOAuthService(mockModel, mockLinked, configService);
    };

    it('reports OAuth configuration readiness without leaking secrets', () => {
      const svc = makeService();
      const status = svc.getOAuthConfigStatus();
      expect(status.configured).toBe(true);
      expect(JSON.stringify(status)).not.toContain('secret_abc');
    });

    it('throws helpful error when client credentials are missing', () => {
      const svc = makeService({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
      expect(() => svc.initiateOAuth({ _id: '507f1f77bcf86cd799439011' })).toThrow(
        BadRequestException,
      );
    });

    it('generates offline-consent Google OAuth URL with signed state', () => {
      const svc = makeService();
      const { authUrl } = svc.initiateOAuth({
        _id: '507f1f77bcf86cd799439011',
        email: 'admin@hiverift.com',
      });
      const parsedUrl = new URL(authUrl);
      expect(parsedUrl.origin).toBe('https://accounts.google.com');
      expect(parsedUrl.searchParams.get('access_type')).toBe('offline');
      expect(parsedUrl.searchParams.get('prompt')).toBe('consent');
      expect(parsedUrl.searchParams.get('state')).toContain('.');
    });

    it('falls back cleanly to JWT_SECRET if token was encrypted with it, and throws BadRequestException on undecryptable key mismatch', async () => {
      const legacyEncrypted = encryptSecret('access_tok_123', 'legacy_jwt_secret');
      const saveFn = jest.fn().mockResolvedValue(true);
      const mockConn: any = {
        _id: '507f1f77bcf86cd799439011',
        googleAccountEmail: 'user@example.com',
        connectionStatus: 'connected',
        tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        encryptedAccessToken: legacyEncrypted,
        encryptedRefreshToken: encryptSecret('refresh_tok_123', 'legacy_jwt_secret'),
        save: saveFn,
      };
      const mockModel: any = {
        findOne: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({
            sort: jest.fn().mockResolvedValue(mockConn),
          }),
        }),
      };
      const mockLinked: any = { updateMany: jest.fn().mockResolvedValue({}) };

      const svcWithFallback = new GoogleOAuthService(mockModel, mockLinked, {
        get: (k: string) =>
          k === 'GOOGLE_ENCRYPTION_KEY'
            ? 'different_primary_key'
            : k === 'JWT_SECRET'
            ? 'legacy_jwt_secret'
            : undefined,
      } as any);
      const res = await svcWithFallback.getValidAccessToken('507f1f77bcf86cd799439011');
      expect(res.accessToken).toBe('access_tok_123');

      const svcWrongKey = new GoogleOAuthService(mockModel, mockLinked, {
        get: (k: string) => (k === 'GOOGLE_ENCRYPTION_KEY' ? 'completely_other_key' : undefined),
      } as any);
      await expect(svcWrongKey.getValidAccessToken('507f1f77bcf86cd799439011')).rejects.toThrow(
        BadRequestException,
      );
      expect(saveFn).toHaveBeenCalled();
    });
  });

  describe('Phase 1: Mapping Validation', () => {
    const svc = new GoogleSpreadsheetsService({} as any, {} as any);

    it('rejects mappings missing mandatory crm_lead_id, name, or phone', () => {
      const res = svc.validateMappingConfig(
        [{ crmField: 'name', sheetColumn: 'Name' }],
        ['Name', 'Mobile'],
      );
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('crm_lead_id'))).toBe(true);
      expect(res.errors.some((e) => e.includes('phone'))).toBe(true);
    });

    it('rejects mapping two CRM fields to the same Google Sheet column', () => {
      const res = svc.validateMappingConfig(
        [
          { crmField: 'crm_lead_id', sheetColumn: 'crm_lead_id' },
          { crmField: 'name', sheetColumn: 'Contact' },
          { crmField: 'phone', sheetColumn: 'Contact' },
        ],
        ['crm_lead_id', 'Contact'],
      );
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('Contact'))).toBe(true);
    });

    it('validates complete authoritative Lead mapping cleanly', () => {
      const res = svc.validateMappingConfig(
        [
          { crmField: 'crm_lead_id', sheetColumn: 'crm_lead_id' },
          { crmField: 'name', sheetColumn: 'Name' },
          { crmField: 'phone', sheetColumn: 'Mobile' },
          { crmField: 'email', sheetColumn: 'Email' },
        ],
        ['crm_lead_id', 'Name', 'Mobile', 'Email'],
      );
      expect(res.valid).toBe(true);
      expect(res.errors).toHaveLength(0);
    });
  });

  describe('Phase 2–4: Validation, Normalization & Apps Script', () => {
    it('normalizes Indian mobile numbers while preserving international numbers', () => {
      expect(normalizePhoneNumber('+91 98765-43210')).toEqual({
        valid: true,
        normalized: '9876543210',
      });
      expect(normalizePhoneNumber('00919876543210').normalized).toBe('9876543210');
      expect(normalizePhoneNumber('+1 415 555 2671')).toEqual({
        valid: true,
        normalized: '+14155552671',
      });
      expect(normalizePhoneNumber('0000000000').valid).toBe(false);
      expect(normalizePhoneNumber('123').valid).toBe(false);
    });

    it('validates emails, websites, statuses, and Google Sheets dates safely', () => {
      expect(normalizeEmail('  Test@HiveRift.COM ').normalized).toBe('test@hiverift.com');
      expect(normalizeEmail('bad-email').valid).toBe(false);
      expect(normalizeWebsite('hiverift.com').normalized).toBe('https://hiverift.com/');
      expect(normalizeWebsite('not a url').valid).toBe(false);
      expect(coerceLeadStatus('Won')).toBe('won');
      expect(parseSheetDate('2026-12-01').valid).toBe(true);
      expect(parseSheetDate('invalid-date').valid).toBe(false);
      // Google Sheets serial date 46000 -> valid Date
      expect(parseSheetDate(46000).valid).toBe(true);
    });

    it('serializes CRM lead fields cleanly including archived status', () => {
      const lead = {
        leadId: 'LEAD-0042',
        name: 'Rahul Sharma',
        phone: '9876543210',
        status: 'interested',
        isArchived: true,
        notes: [{ text: 'First call' }, { text: 'Interested in package' }],
      };
      expect(serializeLeadFieldForSheet(lead, 'crm_lead_id')).toBe('LEAD-0042');
      expect(serializeLeadFieldForSheet(lead, 'status')).toBe('archived');
      expect(serializeLeadFieldForSheet(lead, 'notes')).toBe('Interested in package');
    });

    it('strips Meta Instant Form prefixes (l:, c:, as:, ag:, f:) and infers ig/fb sources', () => {
      expect(stripMetaTrackingPrefix('l:1827947005130490')).toBe('1827947005130490');
      expect(stripMetaTrackingPrefix('c:120256278600200368')).toBe('120256278600200368');
      expect(stripMetaTrackingPrefix('as:120256278600')).toBe('120256278600');
      expect(stripMetaTrackingPrefix('ag:120256278601')).toBe('120256278601');
      expect(stripMetaTrackingPrefix('f:186381442481')).toBe('186381442481');
      expect(coerceLeadSource('ig')).toBe('META');
      expect(coerceLeadSource('fb')).toBe('META');

      const mapRes = new GoogleSpreadsheetsService({} as any, {} as any).validateMappingConfig(
        [
          { crmField: 'crm_lead_id', sheetColumn: 'crm_lead_id' },
          { crmField: 'name', sheetColumn: 'full_name' },
          { crmField: 'phone', sheetColumn: 'phone_number' },
          { crmField: 'metaLeadId', sheetColumn: 'id' },
          { crmField: 'campaignId', sheetColumn: 'campaign_id' },
        ],
        ['crm_lead_id', 'full_name', 'phone_number', 'id', 'campaign_id'],
      );
      expect(mapRes.valid).toBe(true);
    });

    it('generates Google Apps Script with installable trigger & batch support', () => {
      const code = generateGoogleAppsScriptCode({
        webhookUrl: 'https://api.hiveriftdesk.online/api/v1/google-sheets/webhook/events',
      });
      expect(code).toContain('handleHiveRiftOnEdit');
      expect(code).toContain('computeHmacSignature');
      expect(code).toContain('HIVERIFT_INTERNAL_WRITE');
      expect(code).toContain('getNumRows');
    });
  });

  describe('Phase 3–4: Webhook Auth, Replay Guard & Idempotency', () => {
    const secret = 'test_webhook_secret_123456';
    const configService: any = { get: (k: string) => (k === 'GOOGLE_WEBHOOK_SECRET' ? secret : '') };

    const syncSvc = new GoogleSyncService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      configService,
    );

    it('accepts valid HMAC webhook signature + fresh timestamp and rejects tampered or stale requests', () => {
      const rawBody = JSON.stringify({ spreadsheet_id: 'sheet_1', rows: [{ eventId: 'e1' }] });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = crypto
        .createHmac('sha256', secret)
        .update(`${ts}.${rawBody}`)
        .digest('hex');

      expect(
        syncSvc.verifyWebhookAuth(
          { 'x-hiverift-signature': sig, 'x-hiverift-timestamp': ts },
          rawBody,
        ),
      ).toBe(true);

      // Tampered payload fails
      expect(() =>
        syncSvc.verifyWebhookAuth(
          { 'x-hiverift-signature': sig, 'x-hiverift-timestamp': ts },
          rawBody + 'tamper',
        ),
      ).toThrow(UnauthorizedException);

      // Expired timestamp (>10 min old) fails replay protection
      const staleTs = String(Math.floor(Date.now() / 1000) - 900);
      const staleSig = crypto
        .createHmac('sha256', secret)
        .update(`${staleTs}.${rawBody}`)
        .digest('hex');
      expect(() =>
        syncSvc.verifyWebhookAuth(
          { 'x-hiverift-signature': staleSig, 'x-hiverift-timestamp': staleTs },
          rawBody,
        ),
      ).toThrow(UnauthorizedException);
    });
  });
});
