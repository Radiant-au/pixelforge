import crypto from 'node:crypto';
import { extractApiKey, requireApiKey } from '../auth/middleware.js';
import { signPrivateAssetToken, verifyPrivateAssetToken } from '../auth/crypto.js';
import { isValidAssetKey } from '../media/storage.js';

function sanitizeNamespace(ns) {
  const clean = String(ns || 'default').trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(clean) ? clean : 'default';
}

function serializeAsset(asset, publicBaseUrl) {
  return {
    id: asset.id,
    key: asset.key,
    visibility: asset.visibility,
    namespace: asset.namespace,
    format: asset.format,
    contentType: asset.content_type,
    width: asset.width,
    height: asset.height,
    bytes: asset.bytes,
    sha256: asset.sha256,
    originalName: asset.original_name,
    url:
      asset.visibility === 'public'
        ? `${publicBaseUrl}/${asset.key}`
        : `${publicBaseUrl}/api/v1/private/assets/${asset.key}`,
    createdAt: asset.created_at,
  };
}

async function readUploadInput(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (contentType.includes('multipart/form-data')) {
    const file = await req.file();
    if (!file) {
      const err = new Error('No file uploaded.');
      err.statusCode = 400;
      throw err;
    }
    const fields = {};
    if (file.fields) {
      for (const [k, v] of Object.entries(file.fields)) {
        if (v && typeof v === 'object' && 'value' in v) fields[k] = v.value;
      }
    }
    return {
      buffer: await file.toBuffer(),
      originalName: file.filename || null,
      fields,
    };
  }

  if (Buffer.isBuffer(req.body)) {
    return {
      buffer: req.body,
      originalName: null,
      fields: {},
    };
  }

  const err = new Error('Send multipart/form-data or raw image bytes.');
  err.statusCode = 415;
  throw err;
}

export async function registerMediaRoutes(fastify, { config, store, storage, processor }) {
  fastify.get('/health', async () => {
    store.getStats();
    return {
      ok: true,
      service: 'pixelforge',
      uptimeSeconds: Math.floor(process.uptime()),
    };
  });

  async function handleUpload(req, reply, forcedOptions = {}) {
    const { buffer, originalName, fields } = await readUploadInput(req);
    const query = req.query || {};

    const visibility =
      forcedOptions.visibility ||
      (fields.visibility || query.visibility || 'public').toLowerCase();
    if (visibility !== 'public' && visibility !== 'private') {
      return reply.code(400).send({ error: 'visibility must be public or private' });
    }

    const requiredScope = visibility === 'private' ? 'private:write' : 'public:write';
    if (!req.apiKey.scopes.includes(requiredScope)) {
      return reply.code(403).send({ error: `API key missing required scope: ${requiredScope}` });
    }

    const overwrite =
      String(forcedOptions.overwrite ?? fields.overwrite ?? query.overwrite ?? 'false') === 'true';
    const format = processor.normalizeFormat(
      forcedOptions.format ?? fields.format ?? query.format,
      forcedOptions.defaultFormat || 'webp',
    );
    if (!format) {
      return reply.code(400).send({ error: 'Unsupported format. Use webp, jpeg, png, or avif.' });
    }

    const processed = await processor.processImage(buffer, {
      format,
      maxWidth: forcedOptions.maxWidth ?? fields.maxWidth ?? query.maxWidth,
      maxHeight: forcedOptions.maxHeight ?? fields.maxHeight ?? query.maxHeight,
      quality: forcedOptions.quality ?? fields.quality ?? query.quality,
    });

    const id = crypto.randomUUID();
    const rawKey = forcedOptions.key ?? fields.key ?? query.key;
    const key = rawKey ? String(rawKey).trim() : `${id}.${processed.ext}`;
    if (!isValidAssetKey(key)) {
      return reply.code(400).send({ error: 'Invalid asset key.' });
    }

    const existing = store.getAssetByKey(key);
    if (existing && !overwrite) {
      return reply.code(409).send({ error: 'Asset key already exists.', key });
    }
    if (!existing && (await storage.exists(visibility, key)) && !overwrite) {
      return reply.code(409).send({ error: 'Asset key already exists on disk.', key });
    }

    const namespace = sanitizeNamespace(forcedOptions.namespace ?? fields.namespace ?? query.namespace);
    await storage.write(visibility, key, processed.buffer);

    const assetRecord = {
      id: existing ? existing.id : id,
      key,
      visibility,
      namespace,
      format: processed.format,
      contentType: processed.contentType,
      width: processed.width,
      height: processed.height,
      bytes: processed.bytes,
      sha256: processed.sha256,
      originalName,
      apiKeyId: req.apiKey.id,
      createdAt: new Date().toISOString(),
    };

    if (existing && overwrite) {
      if (existing.visibility !== visibility) {
        await storage.remove(existing.visibility, existing.key);
      }
      store.upsertAsset(assetRecord);
    } else {
      store.insertAsset(assetRecord);
    }

    return {
      id: assetRecord.id,
      key: assetRecord.key,
      visibility: assetRecord.visibility,
      namespace: assetRecord.namespace,
      format: assetRecord.format,
      contentType: assetRecord.contentType,
      url:
        visibility === 'public'
          ? `${config.publicBaseUrl}/${assetRecord.key}`
          : `${config.publicBaseUrl}/api/v1/private/assets/${assetRecord.key}`,
      width: assetRecord.width,
      height: assetRecord.height,
      bytes: assetRecord.bytes,
      sha256: assetRecord.sha256,
    };
  }

  // Backward-compatible public upload
  fastify.post(
    '/upload',
    { preHandler: requireApiKey(store, 'public:write') },
    async (req, reply) => handleUpload(req, reply, { visibility: 'public', defaultFormat: 'webp' }),
  );

  // Unified v1 upload
  fastify.post(
    '/api/v1/assets',
    { preHandler: requireApiKey(store) },
    async (req, reply) => handleUpload(req, reply),
  );

  // Keyed private upload (ideal for welcome-project StorageProvider)
  fastify.put(
    '/api/v1/private/assets/*',
    { preHandler: requireApiKey(store, 'private:write') },
    async (req, reply) => {
      const key = String(req.params['*'] || '').trim();
      return handleUpload(req, reply, {
        visibility: 'private',
        key,
        defaultFormat: 'jpeg',
      });
    },
  );

  // Private authenticated read (via x-api-key OR signed query token)
  fastify.get('/api/v1/private/assets/*', async (req, reply) => {
    const key = String(req.params['*'] || '').trim();
    if (!isValidAssetKey(key)) {
      return reply.code(400).send({ error: 'Invalid asset key.' });
    }

    const { exp, sig } = req.query || {};
    let authorized = false;

    if (exp && sig) {
      authorized = verifyPrivateAssetToken(key, exp, sig, config.encryptionKey);
      if (!authorized) return reply.code(401).send({ error: 'Invalid or expired signed URL.' });
    } else {
      const secret = extractApiKey(req);
      const keyRecord = store.findApiKeyBySecret(secret);
      if (!keyRecord) return reply.code(401).send({ error: 'Invalid or missing API key' });
      if (!keyRecord.scopes.includes('private:read')) {
        return reply.code(403).send({ error: 'API key missing required scope: private:read' });
      }
      authorized = true;
    }

    const asset = store.getAssetByKey(key);
    if (!asset || asset.visibility !== 'private') {
      return reply.code(404).send({ error: 'Private asset not found.' });
    }

    let bytes;
    try {
      bytes = await storage.read('private', key);
    } catch {
      return reply.code(404).send({ error: 'Private asset file missing.' });
    }

    store.recordPrivateRead(bytes.byteLength);
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .type(asset.content_type)
      .send(bytes);
  });

  // Issue short-lived signed download URL for private assets
  fastify.post(
    '/api/v1/private/sign',
    { preHandler: requireApiKey(store, 'private:read') },
    async (req, reply) => {
      const body = req.body || {};
      const key = String(body.key || '').trim();
      if (!isValidAssetKey(key)) {
        return reply.code(400).send({ error: 'Invalid asset key.' });
      }
      const asset = store.getAssetByKey(key);
      if (!asset || asset.visibility !== 'private') {
        return reply.code(404).send({ error: 'Private asset not found.' });
      }

      const rawTtl = Number.parseInt(String(body.expiresInSeconds || '60'), 10);
      const ttl = Math.min(Math.max(Number.isInteger(rawTtl) ? rawTtl : 60, 5), 3600);
      const exp = Math.floor(Date.now() / 1000) + ttl;
      const sig = signPrivateAssetToken(key, exp, config.encryptionKey);
      const url = `${config.publicBaseUrl}/api/v1/private/assets/${key}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
      return { url, expiresAt: new Date(exp * 1000).toISOString() };
    },
  );

  // Delete asset (idempotent)
  fastify.delete(
    '/api/v1/assets/*',
    { preHandler: requireApiKey(store, 'assets:delete') },
    async (req, reply) => {
      const key = String(req.params['*'] || '').trim();
      if (!isValidAssetKey(key)) {
        return reply.code(400).send({ error: 'Invalid asset key.' });
      }

      const existing = store.deleteAssetByKey(key);
      if (existing) {
        await storage.remove(existing.visibility, key);
        return { result: 'ok', key };
      }

      const removedPublic = await storage.remove('public', key);
      const removedPrivate = await storage.remove('private', key);
      return { result: removedPublic || removedPrivate ? 'ok' : 'not found', key };
    },
  );

  // List assets with cursor pagination
  fastify.get(
    '/api/v1/assets',
    { preHandler: requireApiKey(store, 'assets:list') },
    async (req) => {
      const { visibility = 'all', prefix = '', cursor = '', limit = '50' } = req.query || {};
      const { items, nextCursor } = store.listAssets({
        visibility,
        prefix: String(prefix),
        cursor: String(cursor),
        limit: Number.parseInt(String(limit), 10) || 50,
      });
      return {
        resources: items.map((item) => serializeAsset(item, config.publicBaseUrl)),
        nextCursor,
      };
    },
  );
}
