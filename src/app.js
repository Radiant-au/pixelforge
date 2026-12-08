import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { loadConfig } from './config.js';
import { createStore } from './db/index.js';
import { createImageProcessor } from './media/processor.js';
import { createDiskStorage } from './media/storage.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerMediaRoutes } from './routes/media.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const store = createStore(config);
  const storage = createDiskStorage(config);
  const processor = createImageProcessor(config);

  const fastify = Fastify({
    logger: configOverrides.logger ?? true,
    bodyLimit: config.maxUploadBytes,
    trustProxy: true,
  });

  await fastify.register(cookie);
  await fastify.register(rateLimit, {
    global: false,
  });
  await fastify.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
    },
  });

  // Allow raw image binary uploads on PUT /api/v1/private/assets/*
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream']) {
    fastify.addContentTypeParser(mime, { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }

  await fastify.register(fastifyStatic, {
    root: path.resolve(__dirname, '../public/admin'),
    prefix: '/admin/',
    decorateReply: false,
  });

  fastify.get('/admin', async (_req, reply) => reply.redirect('/admin/'));
  fastify.get('/', async (_req, reply) => reply.redirect('/admin/'));

  const ctx = { config, store, storage, processor };
  await registerMediaRoutes(fastify, ctx);
  await registerAdminRoutes(fastify, ctx);

  fastify.addHook('onClose', async () => {
    store.close();
  });

  return { fastify, config, store, storage, processor };
}
