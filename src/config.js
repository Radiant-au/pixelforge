import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function loadConfig(overrides = {}) {
  const envFile = overrides.envFile ?? path.resolve(process.cwd(), '.env');
  if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile);
  }

  const env = { ...process.env, ...overrides };

  const host = (env.HOST || '127.0.0.1').trim();
  const port = Number.parseInt(env.PORT || '3000', 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const publicBaseUrl = (env.PUBLIC_BASE_URL || env.URL || `http://localhost:${port}`)
    .trim()
    .replace(/\/+$/, '');

  const publicMediaDir = path.resolve(env.PUBLIC_MEDIA_DIR || env.MEDIA_DIR || '/var/www/media');
  const privateMediaDir = path.resolve(env.PRIVATE_MEDIA_DIR || './private-uploads');
  const dataDir = path.resolve(env.DATA_DIR || './data');

  if (publicMediaDir === privateMediaDir) {
    throw new Error('PUBLIC_MEDIA_DIR and PRIVATE_MEDIA_DIR must be different directories.');
  }

  const bootstrapApiKey = (env.BOOTSTRAP_API_KEY || env.API_KEY || '').trim();
  const adminUsername = (env.ADMIN_USERNAME || 'Aksadmin').trim();
  const adminPasswordHash = (env.ADMIN_PASSWORD_HASH || '').trim();

  let encryptionKeyHex = (env.APP_ENCRYPTION_KEY || '').trim();
  if (!encryptionKeyHex) {
    // Deterministic dev fallback only when not provided; production .env must set APP_ENCRYPTION_KEY
    const seed = bootstrapApiKey || adminPasswordHash || 'pixelforge-dev-fallback';
    encryptionKeyHex = crypto.createHash('sha256').update(seed).digest('hex');
  }
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) {
    throw new Error('APP_ENCRYPTION_KEY must be a 64-character hex string (32 bytes).');
  }

  return {
    host,
    port,
    publicBaseUrl,
    publicMediaDir,
    privateMediaDir,
    dataDir,
    bootstrapApiKey,
    adminUsername,
    adminPasswordHash,
    encryptionKey: Buffer.from(encryptionKeyHex, 'hex'),
    isProduction: env.NODE_ENV === 'production',
    maxUploadBytes: Number.parseInt(env.MAX_UPLOAD_BYTES || String(15 * 1024 * 1024), 10),
    maxInputPixels: Number.parseInt(env.MAX_INPUT_PIXELS || '20000000', 10),
    sharpMaxConcurrency: Math.max(1, Number.parseInt(env.SHARP_MAX_CONCURRENCY || '2', 10)),
    sessionTtlMs: 12 * 60 * 60 * 1000,
  };
}
