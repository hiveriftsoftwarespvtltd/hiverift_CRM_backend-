import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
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
  encryptSecret,
  decryptSecret,
  signOAuthState,
  verifyOAuthState,
} from '../utils/google-crypto.util';
import { AuditService } from '../../audit/audit.service';

export const DEFAULT_GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

@Injectable()
export class GoogleOAuthService {
  private readonly logger = new Logger(GoogleOAuthService.name);

  constructor(
    @InjectModel(GoogleConnection.name)
    private readonly connectionModel: Model<GoogleConnectionDocument>,
    @InjectModel(GoogleLinkedSpreadsheet.name)
    private readonly linkedSpreadsheetModel: Model<GoogleLinkedSpreadsheetDocument>,
    private readonly configService: ConfigService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  private getEncryptionKey(): string {
    const key =
      (this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') || '').trim() ||
      (this.configService.get<string>('JWT_SECRET') || '').trim();
    if (!key) {
      throw new BadRequestException(
        'Server encryption key (GOOGLE_ENCRYPTION_KEY) is not configured',
      );
    }
    return key;
  }

  private getCandidateEncryptionKeys(): string[] {
    const keys = [
      (this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') || '').trim(),
      (this.configService.get<string>('JWT_SECRET') || '').trim(),
    ].filter(Boolean);
    return Array.from(new Set(keys));
  }

  private tryDecryptStoredSecret(cipherText?: string): { value: string | null; error?: string } {
    if (!cipherText) return { value: null };
    const keys = this.getCandidateEncryptionKeys();
    if (keys.length === 0) {
      return { value: null, error: 'Server encryption key (GOOGLE_ENCRYPTION_KEY) is not configured' };
    }
    let lastError = 'Unsupported state or unable to authenticate data';
    for (const key of keys) {
      try {
        return { value: decryptSecret(cipherText, key) };
      } catch (err: any) {
        lastError = err?.message || lastError;
      }
    }
    return { value: null, error: lastError };
  }

  private getStateSigningSecret(): string {
    const secret =
      this.configService.get<string>('GOOGLE_WEBHOOK_SECRET') ||
      this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') ||
      this.configService.get<string>('JWT_SECRET');
    if (!secret) {
      throw new BadRequestException('OAuth state signing secret is not configured');
    }
    return secret;
  }

  private getOAuthCredentials() {
    const clientId = (this.configService.get<string>('GOOGLE_CLIENT_ID') || '').trim();
    const clientSecret = (this.configService.get<string>('GOOGLE_CLIENT_SECRET') || '').trim();
    const redirectUri = (
      this.configService.get<string>('GOOGLE_REDIRECT_URI') ||
      'http://localhost:5000/api/v1/google-sheets/oauth/callback'
    ).trim();
    const rawScopes = (this.configService.get<string>('GOOGLE_OAUTH_SCOPES') || '').trim();
    const scopes = rawScopes
      ? rawScopes.split(/[\s,]+/).filter(Boolean)
      : DEFAULT_GOOGLE_OAUTH_SCOPES;

    return { clientId, clientSecret, redirectUri, scopes };
  }

  getOAuthConfigStatus() {
    const { clientId, clientSecret, redirectUri, scopes } = this.getOAuthCredentials();
    const encryptionConfigured = Boolean(
      this.configService.get<string>('GOOGLE_ENCRYPTION_KEY') ||
        this.configService.get<string>('JWT_SECRET'),
    );
    const webhookSecretConfigured = Boolean(
      this.configService.get<string>('GOOGLE_WEBHOOK_SECRET'),
    );

    const missingEnv: string[] = [];
    if (!clientId) missingEnv.push('GOOGLE_CLIENT_ID');
    if (!clientSecret) missingEnv.push('GOOGLE_CLIENT_SECRET');
    if (!this.configService.get<string>('GOOGLE_REDIRECT_URI')) missingEnv.push('GOOGLE_REDIRECT_URI');
    if (!this.configService.get<string>('GOOGLE_ENCRYPTION_KEY')) missingEnv.push('GOOGLE_ENCRYPTION_KEY');

    return {
      configured: Boolean(clientId && clientSecret),
      redirectUri,
      scopes,
      encryptionConfigured,
      webhookSecretConfigured,
      missingEnv,
    };
  }

  initiateOAuth(user: any, reconnectId?: string): { authUrl: string; redirectUri: string } {
    const { clientId, clientSecret, redirectUri, scopes } = this.getOAuthCredentials();
    if (!clientId || !clientSecret) {
      throw new BadRequestException(
        'Google OAuth credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured on the server.',
      );
    }

    const userId = String(user?._id || user?.id || '');
    if (!userId) {
      throw new UnauthorizedException('Authenticated CRM user required to initiate Google OAuth');
    }

    const now = Date.now();
    const state = signOAuthState(
      {
        userId,
        userEmail: user?.email,
        reconnectId: reconnectId || undefined,
        nonce: crypto.randomBytes(16).toString('hex'),
        iat: now,
        exp: now + 10 * 60 * 1000, // 10 minutes TTL
      },
      this.getStateSigningSecret(),
    );

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });

    return {
      authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    };
  }

  async handleOAuthCallback(
    code?: string,
    state?: string,
    oauthError?: string,
  ): Promise<{ frontendRedirectUrl: string }> {
    const frontendBase = (
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:5173'
    ).replace(/\/+$/, '');
    const targetPath = `${frontendBase}/google-sheets/accounts`;

    if (oauthError) {
      return {
        frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent(oauthError)}`,
      };
    }

    if (!code || !state) {
      return {
        frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent('Missing OAuth code or state parameter')}`,
      };
    }

    let statePayload: ReturnType<typeof verifyOAuthState>;
    try {
      statePayload = verifyOAuthState(state, this.getStateSigningSecret());
    } catch (err: any) {
      return {
        frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent(err.message || 'Invalid OAuth state')}`,
      };
    }

    const { clientId, clientSecret, redirectUri, scopes } = this.getOAuthCredentials();
    if (!clientId || !clientSecret) {
      return {
        frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent('Google OAuth client credentials missing on server')}`,
      };
    }

    try {
      // 1. Exchange authorization code for tokens
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });

      const tokenData: any = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) {
        const msg = tokenData?.error_description || tokenData?.error || 'Failed to exchange OAuth code';
        return {
          frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent(msg)}`,
        };
      }

      // 2. Fetch connected Google user profile (email + name)
      const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const profile: any = await userRes.json().catch(() => ({}));
      if (!userRes.ok || !profile.email) {
        return {
          frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent('Could not read Google account profile email')}`,
        };
      }

      const encKey = this.getEncryptionKey();
      const grantedScopes = tokenData.scope
        ? String(tokenData.scope).split(/\s+/).filter(Boolean)
        : scopes;
      const expiresAt = tokenData.expires_in
        ? new Date(Date.now() + Number(tokenData.expires_in) * 1000)
        : new Date(Date.now() + 3600 * 1000);

      const userObjId = new Types.ObjectId(statePayload.userId);
      const existing = await this.connectionModel
        .findOne({ userId: userObjId, googleAccountEmail: profile.email.toLowerCase() })
        .select('+encryptedRefreshToken');

      const updateFields: any = {
        userId: userObjId,
        googleAccountEmail: profile.email.toLowerCase(),
        googleAccountName: profile.name || profile.email,
        googleUserId: profile.id || undefined,
        encryptedAccessToken: encryptSecret(tokenData.access_token, encKey),
        scopes: grantedScopes,
        connectionStatus: GoogleConnectionStatus.CONNECTED,
        tokenExpiresAt: expiresAt,
        lastVerifiedAt: new Date(),
        connectedAt: existing?.connectedAt || new Date(),
        disconnectedAt: undefined,
        lastError: undefined,
      };

      if (tokenData.refresh_token) {
        updateFields.encryptedRefreshToken = encryptSecret(tokenData.refresh_token, encKey);
      } else if (!existing?.encryptedRefreshToken) {
        this.logger.warn(
          `Google did not return a refresh_token for ${profile.email}; user may need prompt=consent reconnect later.`,
        );
      }

      const saved = await this.connectionModel.findOneAndUpdate(
        { userId: userObjId, googleAccountEmail: profile.email.toLowerCase() },
        { $set: updateFields },
        { upsert: true, returnDocument: 'after' },
      );

      if (this.auditService) {
        await this.auditService.log({
          userId: statePayload.userId,
          action: 'google_oauth_connected',
          module: 'google_sheets',
          recordId: saved._id.toString(),
          description: `Google account ${profile.email} connected for Google Sheets sync`,
        });
      }

      return {
        frontendRedirectUrl: `${targetPath}?oauth=success&email=${encodeURIComponent(profile.email)}`,
      };
    } catch (err: any) {
      this.logger.error(`Google OAuth callback error: ${err.message}`);
      return {
        frontendRedirectUrl: `${targetPath}?oauth=error&reason=${encodeURIComponent(err.message || 'OAuth callback failure')}`,
      };
    }
  }

  async getValidAccessToken(connectionId?: string): Promise<{
    accessToken: string;
    connection: GoogleConnectionDocument;
  }> {
    const query: any = connectionId
      ? { _id: new Types.ObjectId(connectionId) }
      : { connectionStatus: GoogleConnectionStatus.CONNECTED };

    const conn = await this.connectionModel
      .findOne(query)
      .select('+encryptedAccessToken +encryptedRefreshToken')
      .sort({ lastVerifiedAt: -1, updatedAt: -1 });

    if (!conn) {
      throw new NotFoundException('Connected Google account not found. Please connect Google first.');
    }
    if (conn.connectionStatus === GoogleConnectionStatus.DISCONNECTED) {
      throw new BadRequestException(
        `Google account ${conn.googleAccountEmail} is disconnected. Please reconnect first.`,
      );
    }

    const encKey = this.getEncryptionKey();
    const expiresSoon =
      !conn.tokenExpiresAt || conn.tokenExpiresAt.getTime() <= Date.now() + 5 * 60 * 1000;

    if (!expiresSoon && conn.encryptedAccessToken) {
      const accessDecrypted = this.tryDecryptStoredSecret(conn.encryptedAccessToken);
      if (accessDecrypted.value) {
        return {
          accessToken: accessDecrypted.value,
          connection: conn,
        };
      }
      this.logger.warn(
        `Access token decryption failed for ${conn.googleAccountEmail}: ${accessDecrypted.error}. Trying refresh token fallback.`,
      );
    }

    // Refresh token flow
    if (!conn.encryptedRefreshToken) {
      conn.connectionStatus = GoogleConnectionStatus.REVOKED;
      conn.lastError = 'Refresh token missing. Please click Reconnect in Connected Accounts.';
      await conn.save();
      throw new BadRequestException(conn.lastError);
    }

    const refreshDecrypted = this.tryDecryptStoredSecret(conn.encryptedRefreshToken);
    if (!refreshDecrypted.value) {
      const decryptMsg =
        'Saved Google OAuth token could not be decrypted on this server (ensure GOOGLE_ENCRYPTION_KEY in server backend-crm/.env matches, or click Reconnect in Connected Accounts).';
      conn.connectionStatus = GoogleConnectionStatus.ERROR;
      conn.lastError = decryptMsg;
      await conn.save();

      await this.linkedSpreadsheetModel.updateMany(
        { connectionId: conn._id, syncEnabled: true },
        { $set: { syncStatus: 'paused', lastError: decryptMsg } },
      );

      throw new BadRequestException(decryptMsg);
    }

    const refreshToken = refreshDecrypted.value;
    const { clientId, clientSecret } = this.getOAuthCredentials();

    const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });

    const refreshData: any = await refreshRes.json().catch(() => ({}));
    if (!refreshRes.ok || !refreshData.access_token) {
      const errCode = refreshData?.error || '';
      const errMsg = refreshData?.error_description || refreshData?.error || 'Token refresh failed';
      conn.connectionStatus =
        errCode === 'invalid_grant'
          ? GoogleConnectionStatus.REVOKED
          : GoogleConnectionStatus.ERROR;
      conn.lastError = errMsg;
      await conn.save();

      // Pause affected linked spreadsheets cleanly without deleting pending events
      await this.linkedSpreadsheetModel.updateMany(
        { connectionId: conn._id, syncEnabled: true },
        { $set: { syncStatus: 'paused', lastError: `Google token ${conn.connectionStatus}: ${errMsg}` } },
      );

      throw new BadRequestException(`Google authorization error (${errMsg}). Please reconnect account.`);
    }

    conn.encryptedAccessToken = encryptSecret(refreshData.access_token, encKey);
    conn.tokenExpiresAt = refreshData.expires_in
      ? new Date(Date.now() + Number(refreshData.expires_in) * 1000)
      : new Date(Date.now() + 3600 * 1000);
    conn.lastRefreshedAt = new Date();
    conn.connectionStatus = GoogleConnectionStatus.CONNECTED;
    conn.lastError = undefined;
    await conn.save();

    return { accessToken: refreshData.access_token, connection: conn };
  }

  async listConnections() {
    const list = await this.connectionModel
      .find({})
      .select('-encryptedAccessToken -encryptedRefreshToken')
      .sort({ updatedAt: -1 })
      .lean();

    const sheetCounts = await this.linkedSpreadsheetModel.aggregate([
      { $group: { _id: '$connectionId', count: { $sum: 1 } } },
    ]);
    const countMap = new Map(sheetCounts.map((s) => [String(s._id), s.count]));

    return list.map((c: any) => ({
      ...c,
      linkedSpreadsheetsCount: countMap.get(String(c._id)) || 0,
    }));
  }

  async verifyConnection(connectionId: string, user: any) {
    const { accessToken, connection } = await this.getValidAccessToken(connectionId);
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const info: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      connection.connectionStatus = GoogleConnectionStatus.ERROR;
      connection.lastError = info?.error?.message || `HTTP ${res.status}`;
      await connection.save();
      throw new BadRequestException(`Connection check failed: ${connection.lastError}`);
    }

    connection.connectionStatus = GoogleConnectionStatus.CONNECTED;
    connection.googleAccountEmail = info.email || connection.googleAccountEmail;
    connection.googleAccountName = info.name || connection.googleAccountName;
    connection.lastVerifiedAt = new Date();
    connection.lastError = undefined;
    await connection.save();

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_connection_verified',
        module: 'google_sheets',
        recordId: connectionId,
        description: `Verified Google connection ${connection.googleAccountEmail}`,
      });
    }

    return {
      _id: connection._id,
      googleAccountEmail: connection.googleAccountEmail,
      googleAccountName: connection.googleAccountName,
      connectionStatus: connection.connectionStatus,
      tokenExpiresAt: connection.tokenExpiresAt,
      lastVerifiedAt: connection.lastVerifiedAt,
      lastRefreshedAt: connection.lastRefreshedAt,
      scopes: connection.scopes,
    };
  }

  async disconnectConnection(connectionId: string, user: any) {
    const conn = await this.connectionModel
      .findById(connectionId)
      .select('+encryptedAccessToken +encryptedRefreshToken');
    if (!conn) throw new NotFoundException('Google connection not found');

    const refreshDecrypted = this.tryDecryptStoredSecret(conn.encryptedRefreshToken);
    const accessDecrypted = refreshDecrypted.value
      ? { value: null }
      : this.tryDecryptStoredSecret(conn.encryptedAccessToken);
    const tokenToRevoke = refreshDecrypted.value || accessDecrypted.value || '';

    if (tokenToRevoke) {
      try {
        await fetch(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        );
      } catch (e: any) {
        this.logger.warn(`Google token revoke call warning: ${e.message}`);
      }
    }

    conn.connectionStatus = GoogleConnectionStatus.DISCONNECTED;
    conn.encryptedAccessToken = undefined;
    conn.encryptedRefreshToken = undefined;
    conn.disconnectedAt = new Date();
    conn.lastError = undefined;
    await conn.save();

    // Pause linked spreadsheets cleanly while preserving pending queue/history
    await this.linkedSpreadsheetModel.updateMany(
      { connectionId: conn._id },
      { $set: { syncStatus: 'paused', lastError: 'Google account disconnected' } },
    );

    if (this.auditService && user?._id) {
      await this.auditService.log({
        userId: String(user._id),
        action: 'google_oauth_disconnected',
        module: 'google_sheets',
        recordId: connectionId,
        description: `Disconnected Google account ${conn.googleAccountEmail}`,
      });
    }

    return { success: true, message: `Disconnected ${conn.googleAccountEmail}` };
  }
}
