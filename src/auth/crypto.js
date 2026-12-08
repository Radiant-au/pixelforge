import crypto from 'node:crypto';

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function encryptSecret(plaintext, encryptionKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload, encryptionKey) {
  const parts = payload.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted payload');
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function generateApiKey(prefix = 'pf_live_') {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
}

export function maskApiKey(key) {
  if (key.length <= 12) return `${key.slice(0, 4)}••••`;
  return `${key.slice(0, 8)}••••••••${key.slice(-4)}`;
}

export function signPrivateAssetToken(key, expiresAtSec, encryptionKey) {
  const payload = `${key}:${expiresAtSec}`;
  return crypto.createHmac('sha256', encryptionKey).update(payload).digest('base64url');
}

export function verifyPrivateAssetToken(key, expiresAtSecRaw, sig, encryptionKey) {
  const expiresAtSec = Number.parseInt(String(expiresAtSecRaw || ''), 10);
  if (!Number.isInteger(expiresAtSec) || !sig) return false;
  if (Math.floor(Date.now() / 1000) > expiresAtSec) return false;

  const expected = signPrivateAssetToken(key, expiresAtSec, encryptionKey);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(String(sig), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}
