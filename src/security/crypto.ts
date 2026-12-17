import crypto from 'node:crypto';

const CIPHER_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX_REGEX = /^[0-9a-fA-F]{64}$/;
const HEX_REGEX = /^[0-9a-fA-F]*$/;

function parseKey(keyHex: string): Buffer {
  if (!KEY_HEX_REGEX.test(keyHex)) {
    throw new Error('Encryption key must be a 64-character hex string (32 bytes)');
  }
  return Buffer.from(keyHex, 'hex');
}

/**
 * Encrypts a plaintext secret using AES-256-GCM and encodes as `v1:<ivHex>:<tagHex>:<ctHex>`.
 */
export function encryptSecret(plaintext: string, keyHex: string): string {
  const key = parseKey(keyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a `v1:<ivHex>:<tagHex>:<ctHex>` secret encrypted with AES-256-GCM.
 */
export function decryptSecret(ciphertext: string, keyHex: string): string {
  const key = parseKey(keyHex);
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted secret format');
  }
  const [, ivHex, tagHex, ctHex] = parts;
  if (
    ivHex.length !== IV_BYTES * 2 ||
    tagHex.length !== TAG_BYTES * 2 ||
    ctHex.length % 2 !== 0 ||
    !HEX_REGEX.test(ivHex) ||
    !HEX_REGEX.test(tagHex) ||
    !HEX_REGEX.test(ctHex)
  ) {
    throw new Error('Invalid encrypted secret encoding');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const encrypted = Buffer.from(ctHex, 'hex');

  const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Computes a deterministic SHA-256 hex digest of an Aimian API key.
 */
export function hashApiKey(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

/**
 * Generates a new Aimian API key with `aim_` prefix, its SHA-256 hash, and display prefix.
 */
export function generateApiKey(): { plaintext: string; hash: string; prefix: string } {
  const token = crypto.randomBytes(24).toString('base64url');
  const plaintext = `aim_${token}`;
  return {
    plaintext,
    hash: hashApiKey(plaintext),
    prefix: plaintext.slice(0, 12),
  };
}
