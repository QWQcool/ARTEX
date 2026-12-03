import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const ALNUM_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function deriveKeyFromEnv(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.scryptSync(trimmed, 'artex-fleet-master-salt-v1', KEY_LEN);
}

export function loadOrCreateMasterKey(dataDir: string, envKey = ''): Buffer {
  if (envKey.trim() !== '') {
    return deriveKeyFromEnv(envKey);
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, '.master.key');
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    throw new Error(`Invalid master key format at ${keyPath}`);
  }
  const key = crypto.randomBytes(KEY_LEN);
  fs.writeFileSync(keyPath, key.toString('hex') + '\n', { mode: 0o600 });
  return key;
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  if (!plaintext) return '';
  if (key.length !== KEY_LEN) {
    throw new Error(`Master key must be ${KEY_LEN} bytes`);
  }
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext: string, key: Buffer): string {
  if (!ciphertext) return '';
  if (key.length !== KEY_LEN) {
    throw new Error(`Master key must be ${KEY_LEN} bytes`);
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted secret envelope');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const payload = Buffer.from(parts[3], 'base64');
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('Corrupted encrypted secret parameters');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(payload), decipher.final()]);
  return decrypted.toString('utf8');
}

export function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '****';
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function generateRandomSecret(length = 24, format: 'hex' | 'alnum' = 'hex'): string {
  if (format === 'hex') {
    return crypto.randomBytes(length).toString('hex');
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALNUM_CHARS[crypto.randomInt(0, ALNUM_CHARS.length)];
  }
  return out;
}

export function generateArtexPassword(): string {
  // ARTEX requires 12..72 bytes in validatePassword(); 20-char alphanumeric satisfies both.
  return generateRandomSecret(20, 'alnum');
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
