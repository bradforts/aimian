import crypto from 'node:crypto';

const SALT_BYTES = 16;
const KEY_LEN = 64;
const HEX_REGEX = /^[0-9a-fA-F]+$/;

/**
 * Hashes a plaintext password using `crypto.scryptSync` and a 16-byte random salt,
 * returning `scrypt$<saltHex>$<hashHex>`.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = crypto.scryptSync(password, salt, KEY_LEN);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt$<saltHex>$<hashHex>` digest
 * using `crypto.timingSafeEqual`.
 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }

  const [, saltHex, hashHex] = parts;
  if (
    saltHex.length !== SALT_BYTES * 2 ||
    hashHex.length !== KEY_LEN * 2 ||
    !HEX_REGEX.test(saltHex) ||
    !HEX_REGEX.test(hashHex)
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const derived = crypto.scryptSync(password, salt, expected.length);
    if (derived.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
