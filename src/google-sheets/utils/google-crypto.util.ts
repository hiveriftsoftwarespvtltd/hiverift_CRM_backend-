import * as crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function encryptSecret(plainText: string, masterKey: string): string {
  if (!plainText) return '';
  const key = deriveKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(cipherText: string, masterKey: string): string {
  if (!cipherText) return '';
  const parts = cipherText.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = deriveKey(masterKey);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export interface OAuthStatePayload {
  userId: string;
  userEmail?: string;
  reconnectId?: string;
  nonce: string;
  iat: number;
  exp: number;
}

export function signOAuthState(payload: OAuthStatePayload, signingSecret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', signingSecret)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyOAuthState(stateToken: string, signingSecret: string): OAuthStatePayload {
  if (!stateToken || !stateToken.includes('.')) {
    throw new Error('Malformed OAuth state parameter');
  }
  const [encoded, signature] = stateToken.split('.');
  if (!encoded || !signature) {
    throw new Error('Incomplete OAuth state parameter');
  }

  const expectedSig = crypto
    .createHmac('sha256', signingSecret)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid OAuth state signature');
  }

  const parsed: OAuthStatePayload = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  );

  if (!parsed?.userId || !parsed?.exp || Date.now() > parsed.exp) {
    throw new Error('OAuth state has expired. Please try connecting again.');
  }
  return parsed;
}
