import crypto from 'node:crypto';
import os from 'node:os';
import { generateApiKey, signPrivateAssetToken, verifyPassword } from '../auth/crypto.js';
import { ADMIN_COOKIE_NAME, requireAdminSession } from '../auth/middleware.js';
import { ALL_SCOPES } from '../db/index.js';
import { isValidAssetKey } from '../media/storage.js';

export async function registerAdminRoutes(fastify, { config, store, storage, processor }) {
  const adminGuard = requireAdminSession(store);

  fastify.post(
    '/admin/api/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '15 minutes',
        },
      },
    },
    async (req, reply) => {
      const { username, password } = req.body || {};
      const validUser =
        typeof username === 'string' &&
        username.length === config.adminUsername.length &&
        crypto.timingSafeEqual(Buffer.from(username), Buffer.from(config.adminUsername));

      const validPass =
        typeof password === 'string' && verifyPassword(password, config.adminPasswordHash);

      if (!validUser || !validPass) {
        return reply.code(401).send({ error: 'Invalid username or password.' });
      }

      const { rawToken, expiresAt } = store.createAdminSession(
        config.adminUsername,
        config.sessionTtlMs,
      );

      reply.setCookie(ADMIN_COOKIE_NAME, rawToken, {
        path: '/admin',
        httpOnly: true,
        sameSite: 'strict',
        secure: config.isProduction,
        maxAge: Math.floor(config.sessionTtlMs / 1000),
      });

      return { username: config.adminUsername, expiresAt };
    },
  );

  fastify.post('/admin/api/logout', async (req, reply) => {
    const token = req.cookies?.[ADMIN_COOKIE_NAME];
    store.deleteAdminSession(token);
    reply.clearCookie(ADMIN_COOKIE_NAME, { path: '/admin' });
    return { ok: true };
  });

  fastify.get('/admin/api/me', { preHandler: adminGuard }, async (req) => {
    return { username: req.adminSession.username, expiresAt: req.adminSession.expiresAt };
  });

  fastify.get('/admin/api/stats', { preHandler: adminGuard }, async () => {
    const dbStats = store.getStats();
    const disk = await storage.getDiskStats();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    return {
      server: {
        hostname: os.hostname(),
        arch: os.arch(),
        cpus: os.cpus().length,
        loadAvg: os.loadavg(),
        uptimeSeconds: Math.floor(process.uptime()),
        memory: {
          totalBytes: totalMem,
          freeBytes: freeMem,
          usedBytes: totalMem - freeMem,
          processRssBytes: process.memoryUsage().rss,
        },
        disk,
      },
      media: dbStats.totals,
      activeKeys: dbStats.activeKeys,
      daily: dbStats.daily,
      publicBaseUrl: config.publicBaseUrl,
    };
  });

  fastify.get('/admin/api/assets', { preHandler: adminGuard }, async (req) => {
    const { visibility = 'all', search = '', limit = '40', offset = '0' } = req.query || {};
    const { items, total } = store.listRecentAssets({
      visibility,
      search: String(search),
      limit: Number.parseInt(String(limit), 10) || 40,
      offset: Number.parseInt(String(offset), 10) || 0,
    });

    return {
      total,
      resources: items.map((asset) => ({
        ...asset,
        publicUrl: asset.visibility === 'public' ? `${config.publicBaseUrl}/${asset.key}` : null,
        apiUrl: `${config.publicBaseUrl}/api/v1/private/assets/${asset.key}`,
        previewUrl: `/admin/api/assets/preview/${asset.key}`,
      })),
    };
  });

  fastify.post('/admin/api/assets/sign', { preHandler: adminGuard }, async (req, reply) => {
    const { key, expiresInSeconds = 300 } = req.body || {};
    const cleanKey = String(key || '').trim();
    if (!isValidAssetKey(cleanKey)) return reply.code(400).send({ error: 'Invalid asset key.' });

    const asset = store.getAssetByKey(cleanKey);
    if (!asset || asset.visibility !== 'private') {
      return reply.code(404).send({ error: 'Private asset not found.' });
    }

    const ttl = Math.min(Math.max(Number.parseInt(String(expiresInSeconds), 10) || 300, 10), 3600);
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const sig = signPrivateAssetToken(cleanKey, exp, config.encryptionKey);
    const url = `${config.publicBaseUrl}/api/v1/private/assets/${cleanKey}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
    return { url, expiresAt: new Date(exp * 1000).toISOString() };
  });

  fastify.get('/admin/api/assets/preview/*', { preHandler: adminGuard }, async (req, reply) => {
    const key = String(req.params['*'] || '').trim();
    if (!isValidAssetKey(key)) return reply.code(400).send({ error: 'Invalid asset key.' });

    const asset = store.getAssetByKey(key);
    if (!asset) return reply.code(404).send({ error: 'Asset not found.' });

    try {
      const bytes = await storage.read(asset.visibility, key);
      return reply
        .header('Cache-Control', 'private, max-age=60')
        .header('X-Content-Type-Options', 'nosniff')
        .type(asset.content_type)
        .send(bytes);
    } catch {
      return reply.code(404).send({ error: 'Asset file missing on disk.' });
    }
  });

  fastify.post('/admin/api/assets/upload', { preHandler: adminGuard }, async (req, reply) => {
    const file = await req.file();
    if (!file) return reply.code(400).send({ error: 'No file uploaded.' });

    const fields = {};
    if (file.fields) {
      for (const [k, v] of Object.entries(file.fields)) {
        if (v && typeof v === 'object' && 'value' in v) fields[k] = v.value;
      }
    }

    const visibility = String(fields.visibility || 'public').toLowerCase();
    if (visibility !== 'public' && visibility !== 'private') {
      return reply.code(400).send({ error: 'visibility must be public or private' });
    }

    const format = processor.normalizeFormat(fields.format, 'webp');
    if (!format) return reply.code(400).send({ error: 'Unsupported output format.' });

    const buffer = await file.toBuffer();
    const processed = await processor.processImage(buffer, {
      format,
      maxWidth: fields.maxWidth,
      quality: fields.quality,
    });

    const id = crypto.randomUUID();
    const key = fields.key ? String(fields.key).trim() : `${id}.${processed.ext}`;
    if (!isValidAssetKey(key)) return reply.code(400).send({ error: 'Invalid asset key.' });

    if (store.getAssetByKey(key)) {
      return reply.code(409).send({ error: 'Asset key already exists.' });
    }

    const namespace = String(fields.namespace || 'admin').trim().slice(0, 64) || 'admin';
    await storage.write(visibility, key, processed.buffer);

    const record = {
      id,
      key,
      visibility,
      namespace,
      format: processed.format,
      contentType: processed.contentType,
      width: processed.width,
      height: processed.height,
      bytes: processed.bytes,
      sha256: processed.sha256,
      originalName: file.filename || null,
      apiKeyId: null,
      createdAt: new Date().toISOString(),
    };
    store.insertAsset(record);

    return {
      ...record,
      publicUrl: visibility === 'public' ? `${config.publicBaseUrl}/${key}` : null,
      previewUrl: `/admin/api/assets/preview/${key}`,
    };
  });

  fastify.delete('/admin/api/assets/*', { preHandler: adminGuard }, async (req, reply) => {
    const key = String(req.params['*'] || '').trim();
    if (!isValidAssetKey(key)) return reply.code(400).send({ error: 'Invalid asset key.' });

    const existing = store.deleteAssetByKey(key);
    if (!existing) return reply.code(404).send({ error: 'Asset not found.' });

    await storage.remove(existing.visibility, key);
    return { result: 'ok', key };
  });

  // --- API Keys ---
  fastify.get('/admin/api/keys', { preHandler: adminGuard }, async () => {
    return { keys: store.listApiKeys(), availableScopes: ALL_SCOPES };
  });

  fastify.post('/admin/api/keys', { preHandler: adminGuard }, async (req, reply) => {
    const { name, scopes } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName.length > 80) {
      return reply.code(400).send({ error: 'Key name is required (max 80 chars).' });
    }
    const cleanScopes = Array.isArray(scopes)
      ? scopes.filter((s) => ALL_SCOPES.includes(s))
      : ALL_SCOPES;
    if (!cleanScopes.length) {
      return reply.code(400).send({ error: 'Select at least one valid scope.' });
    }

    const plaintextKey = generateApiKey();
    const created = store.createApiKey({
      name: cleanName,
      plaintextKey,
      scopes: cleanScopes,
    });
    return created;
  });

  fastify.post('/admin/api/keys/:id/reveal', { preHandler: adminGuard }, async (req, reply) => {
    const secret = store.revealApiKey(req.params.id);
    if (!secret) return reply.code(404).send({ error: 'API key not found.' });
    return { id: req.params.id, plaintextKey: secret };
  });

  fastify.patch('/admin/api/keys/:id', { preHandler: adminGuard }, async (req, reply) => {
    const { active, scopes, name } = req.body || {};
    const cleanScopes = Array.isArray(scopes)
      ? scopes.filter((s) => ALL_SCOPES.includes(s))
      : undefined;
    const ok = store.updateApiKey(req.params.id, {
      active: typeof active === 'boolean' ? active : undefined,
      scopes: cleanScopes,
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : undefined,
    });
    if (!ok) return reply.code(404).send({ error: 'API key not found.' });
    return { ok: true };
  });

  fastify.delete('/admin/api/keys/:id', { preHandler: adminGuard }, async (req, reply) => {
    const deleted = store.deleteApiKey(req.params.id);
    if (!deleted) return reply.code(404).send({ error: 'API key not found.' });
    return { ok: true };
  });
}
