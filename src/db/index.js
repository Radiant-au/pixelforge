import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret, maskApiKey, sha256Hex } from '../auth/crypto.js';

export const ALL_SCOPES = [
  'public:write',
  'private:write',
  'private:read',
  'assets:delete',
  'assets:list',
];

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

export function createStore(config) {
  mkdirSync(config.dataDir, { recursive: true });
  const dbPath = path.join(config.dataDir, 'pixelforge.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_ciphertext TEXT NOT NULL,
      scopes TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      visibility TEXT NOT NULL CHECK(visibility IN ('public', 'private')),
      namespace TEXT NOT NULL DEFAULT 'default',
      format TEXT NOT NULL,
      content_type TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      original_name TEXT,
      api_key_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assets_visibility_key ON assets(visibility, key);
    CREATE INDEX IF NOT EXISTS idx_assets_created_at ON assets(created_at DESC);

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_daily (
      day TEXT PRIMARY KEY,
      uploads INTEGER NOT NULL DEFAULT 0,
      upload_bytes INTEGER NOT NULL DEFAULT 0,
      private_reads INTEGER NOT NULL DEFAULT 0,
      private_read_bytes INTEGER NOT NULL DEFAULT 0,
      deletes INTEGER NOT NULL DEFAULT 0
    );
  `);

  function seedBootstrapKey() {
    if (!config.bootstrapApiKey) return;
    const countRow = db.prepare('SELECT COUNT(*) AS count FROM api_keys').get();
    if (countRow.count > 0) return;

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO api_keys (id, name, key_prefix, key_hash, key_ciphertext, scopes, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      crypto.randomUUID(),
      'Default Bootstrap Key',
      maskApiKey(config.bootstrapApiKey),
      sha256Hex(config.bootstrapApiKey),
      encryptSecret(config.bootstrapApiKey, config.encryptionKey),
      JSON.stringify(ALL_SCOPES),
      now,
    );
  }

  seedBootstrapKey();

  function recordUsage(field, bytes = 0) {
    const day = todayKey();
    db.prepare('INSERT OR IGNORE INTO usage_daily (day) VALUES (?)').run(day);
    if (field === 'upload') {
      db.prepare(
        'UPDATE usage_daily SET uploads = uploads + 1, upload_bytes = upload_bytes + ? WHERE day = ?',
      ).run(bytes, day);
    } else if (field === 'private_read') {
      db.prepare(
        'UPDATE usage_daily SET private_reads = private_reads + 1, private_read_bytes = private_read_bytes + ? WHERE day = ?',
      ).run(bytes, day);
    } else if (field === 'delete') {
      db.prepare('UPDATE usage_daily SET deletes = deletes + 1 WHERE day = ?').run(day);
    }
  }

  return {
    dbPath,
    close() {
      db.close();
    },

    // --- API Keys ---
    findApiKeyBySecret(secret) {
      if (!secret) return null;
      const hash = sha256Hex(secret);
      const row = db
        .prepare('SELECT id, name, key_prefix, scopes, active, last_used_at, created_at FROM api_keys WHERE key_hash = ?')
        .get(hash);
      if (!row || !row.active) return null;
      db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
      return {
        ...row,
        active: Boolean(row.active),
        scopes: JSON.parse(row.scopes),
      };
    },

    listApiKeys() {
      const rows = db
        .prepare('SELECT id, name, key_prefix, scopes, active, last_used_at, created_at FROM api_keys ORDER BY created_at DESC')
        .all();
      return rows.map((row) => ({
        ...row,
        active: Boolean(row.active),
        scopes: JSON.parse(row.scopes),
      }));
    },

    createApiKey({ name, plaintextKey, scopes }) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO api_keys (id, name, key_prefix, key_hash, key_ciphertext, scopes, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        id,
        name,
        maskApiKey(plaintextKey),
        sha256Hex(plaintextKey),
        encryptSecret(plaintextKey, config.encryptionKey),
        JSON.stringify(scopes),
        now,
      );
      return {
        id,
        name,
        key_prefix: maskApiKey(plaintextKey),
        plaintextKey,
        scopes,
        active: true,
        last_used_at: null,
        created_at: now,
      };
    },

    revealApiKey(id) {
      const row = db.prepare('SELECT id, key_ciphertext FROM api_keys WHERE id = ?').get(id);
      if (!row) return null;
      return decryptSecret(row.key_ciphertext, config.encryptionKey);
    },

    updateApiKey(id, { active, scopes, name }) {
      const existing = db.prepare('SELECT id, name, scopes, active FROM api_keys WHERE id = ?').get(id);
      if (!existing) return null;
      const nextName = name !== undefined ? name : existing.name;
      const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;
      const nextScopes = scopes !== undefined ? JSON.stringify(scopes) : existing.scopes;
      db.prepare('UPDATE api_keys SET name = ?, active = ?, scopes = ? WHERE id = ?').run(
        nextName,
        nextActive,
        nextScopes,
        id,
      );
      return true;
    },

    deleteApiKey(id) {
      const res = db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
      return res.changes > 0;
    },

    // --- Assets ---
    getAssetByKey(key) {
      return db.prepare('SELECT * FROM assets WHERE key = ?').get(key) || null;
    },

    insertAsset(asset) {
      db.prepare(`
        INSERT INTO assets (
          id, key, visibility, namespace, format, content_type,
          width, height, bytes, sha256, original_name, api_key_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        asset.id,
        asset.key,
        asset.visibility,
        asset.namespace,
        asset.format,
        asset.contentType,
        asset.width,
        asset.height,
        asset.bytes,
        asset.sha256,
        asset.originalName ?? null,
        asset.apiKeyId ?? null,
        asset.createdAt,
      );
      recordUsage('upload', asset.bytes);
    },

    upsertAsset(asset) {
      db.prepare(`
        INSERT INTO assets (
          id, key, visibility, namespace, format, content_type,
          width, height, bytes, sha256, original_name, api_key_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          id = excluded.id,
          visibility = excluded.visibility,
          namespace = excluded.namespace,
          format = excluded.format,
          content_type = excluded.content_type,
          width = excluded.width,
          height = excluded.height,
          bytes = excluded.bytes,
          sha256 = excluded.sha256,
          original_name = excluded.original_name,
          api_key_id = excluded.api_key_id,
          created_at = excluded.created_at
      `).run(
        asset.id,
        asset.key,
        asset.visibility,
        asset.namespace,
        asset.format,
        asset.contentType,
        asset.width,
        asset.height,
        asset.bytes,
        asset.sha256,
        asset.originalName ?? null,
        asset.apiKeyId ?? null,
        asset.createdAt,
      );
      recordUsage('upload', asset.bytes);
    },

    deleteAssetByKey(key) {
      const existing = db.prepare('SELECT * FROM assets WHERE key = ?').get(key);
      if (!existing) return null;
      db.prepare('DELETE FROM assets WHERE key = ?').run(key);
      recordUsage('delete');
      return existing;
    },

    recordPrivateRead(bytes) {
      recordUsage('private_read', bytes);
    },

    listAssets({ visibility, prefix = '', search = '', cursor = '', limit = 50 } = {}) {
      const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
      const clauses = [];
      const params = [];

      if (visibility && visibility !== 'all') {
        clauses.push('visibility = ?');
        params.push(visibility);
      }
      if (prefix) {
        clauses.push('key LIKE ?');
        params.push(`${prefix}%`);
      }
      if (search) {
        clauses.push('(key LIKE ? OR namespace LIKE ? OR COALESCE(original_name, \'\') LIKE ?)');
        const q = `%${search}%`;
        params.push(q, q, q);
      }
      if (cursor) {
        clauses.push('key > ?');
        params.push(cursor);
      }

      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM assets ${where} ORDER BY key ASC LIMIT ?`)
        .all(...params, safeLimit + 1);

      const hasMore = rows.length > safeLimit;
      const items = hasMore ? rows.slice(0, safeLimit) : rows;
      const nextCursor = hasMore ? items[items.length - 1].key : undefined;
      return { items, nextCursor };
    },

    listRecentAssets({ visibility, search = '', limit = 40, offset = 0 } = {}) {
      const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 100);
      const safeOffset = Math.max(0, Number(offset) || 0);
      const clauses = [];
      const params = [];

      if (visibility && visibility !== 'all') {
        clauses.push('visibility = ?');
        params.push(visibility);
      }
      if (search) {
        clauses.push('(key LIKE ? OR namespace LIKE ? OR COALESCE(original_name, \'\') LIKE ?)');
        const q = `%${search}%`;
        params.push(q, q, q);
      }

      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) AS count FROM assets ${where}`).get(...params).count;
      const items = db
        .prepare(`SELECT * FROM assets ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, safeLimit, safeOffset);
      return { items, total };
    },

    getStats() {
      const totals = db.prepare(`
        SELECT
          COUNT(*) AS totalAssets,
          COALESCE(SUM(bytes), 0) AS totalBytes,
          COALESCE(SUM(CASE WHEN visibility = 'public' THEN 1 ELSE 0 END), 0) AS publicCount,
          COALESCE(SUM(CASE WHEN visibility = 'public' THEN bytes ELSE 0 END), 0) AS publicBytes,
          COALESCE(SUM(CASE WHEN visibility = 'private' THEN 1 ELSE 0 END), 0) AS privateCount,
          COALESCE(SUM(CASE WHEN visibility = 'private' THEN bytes ELSE 0 END), 0) AS privateBytes
        FROM assets
      `).get();

      const activeKeys = db.prepare('SELECT COUNT(*) AS count FROM api_keys WHERE active = 1').get().count;
      const daily = db
        .prepare('SELECT * FROM usage_daily ORDER BY day DESC LIMIT 30')
        .all()
        .reverse();

      return { totals, activeKeys, daily };
    },

    // --- Admin Sessions ---
    createAdminSession(username, ttlMs) {
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();
      const expiresAt = new Date(now + ttlMs).toISOString();
      db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(new Date(now).toISOString());
      db.prepare(
        'INSERT INTO admin_sessions (token_hash, username, expires_at, created_at) VALUES (?, ?, ?, ?)',
      ).run(sha256Hex(rawToken), username, expiresAt, new Date(now).toISOString());
      return { rawToken, expiresAt };
    },

    getAdminSession(rawToken) {
      if (!rawToken) return null;
      const row = db
        .prepare('SELECT token_hash, username, expires_at FROM admin_sessions WHERE token_hash = ?')
        .get(sha256Hex(rawToken));
      if (!row) return null;
      if (Date.parse(row.expires_at) <= Date.now()) {
        db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(row.token_hash);
        return null;
      }
      return { username: row.username, expiresAt: row.expires_at };
    },

    deleteAdminSession(rawToken) {
      if (!rawToken) return;
      db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(sha256Hex(rawToken));
    },
  };
}
