import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import sharp from 'sharp';
import { randomUUID, timingSafeEqual } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import path from 'path';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const fastify = Fastify({ logger: true });
await fastify.register(multipart, { limits: { fileSize: 15 * 1024 * 1024 } }); // 15MB max

const API_KEY = process.env.API_KEY; // e.g. "my-secret-key"
const BASE_URL = process.env.URL; // e.g. "https://media.yourdomain.com"
const MEDIA_DIR = process.env.MEDIA_DIR || '/var/www/media';

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/tiff',
]);

function isValidKey(provided) {
  if (!provided || !API_KEY || provided.length !== API_KEY.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(API_KEY));
}

fastify.post('/upload', async (req, reply) => {
  if (!isValidKey(req.headers['x-api-key'])) {
    return reply.code(401).send({ error: 'Invalid API key' });
  }

  const file = await req.file();
  if (!file) return reply.code(400).send({ error: 'No file uploaded' });

  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    return reply.code(400).send({
      error: 'Unsupported file type. Allowed: jpg, jpeg, png, webp, gif, avif, tiff',
    });
  }

  const inputBuffer = await file.toBuffer();

  // Convert to WebP & cap width at 1920px
  let data, info;
  try {
    ({ data, info } = await sharp(inputBuffer)
      .autoOrient()
      .resize({ width: 1920, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true }));
  } catch {
    return reply.code(400).send({ error: 'Invalid or unsupported image file' });
  }

  const id = randomUUID();
  const filename = `${id}.webp`;

  // Save optimized file directly to local disk
  await mkdir(MEDIA_DIR, { recursive: true });
  await writeFile(path.join(MEDIA_DIR, filename), data);

  return {
    id,
    url: `${BASE_URL}/${filename}`,
    width: info.width,
    height: info.height,
    bytes: info.size,
  };
});

await fastify.listen({ port: 3000, host: '0.0.0.0' });
