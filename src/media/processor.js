import crypto from 'node:crypto';
import sharp from 'sharp';

sharp.concurrency(1);

const FORMAT_META = {
  webp: { ext: 'webp', contentType: 'image/webp', defaultQuality: 80 },
  jpeg: { ext: 'jpg', contentType: 'image/jpeg', defaultQuality: 88 },
  jpg: { ext: 'jpg', contentType: 'image/jpeg', defaultQuality: 88 },
  png: { ext: 'png', contentType: 'image/png', defaultQuality: 90 },
  avif: { ext: 'avif', contentType: 'image/avif', defaultQuality: 65 },
};

const ALLOWED_INPUT_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'tiff']);

function createSemaphore(maxConcurrent) {
  let active = 0;
  const waiters = [];

  return async function runLimited(fn) {
    if (active >= maxConcurrent) {
      await new Promise((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function createImageProcessor(config) {
  const runLimited = createSemaphore(config.sharpMaxConcurrency);

  return {
    normalizeFormat(rawFormat, fallback = 'webp') {
      const key = String(rawFormat || fallback).trim().toLowerCase();
      return FORMAT_META[key] ? (key === 'jpg' ? 'jpeg' : key) : null;
    },

    getFormatMeta(format) {
      return FORMAT_META[format] || FORMAT_META.webp;
    },

    async processImage(inputBuffer, options = {}) {
      if (!Buffer.isBuffer(inputBuffer) || inputBuffer.byteLength === 0) {
        const err = new Error('Empty image buffer.');
        err.statusCode = 400;
        throw err;
      }

      const format = this.normalizeFormat(options.format, 'webp');
      if (!format) {
        const err = new Error('Unsupported output format. Use webp, jpeg, png, or avif.');
        err.statusCode = 400;
        throw err;
      }

      const meta = FORMAT_META[format];
      const maxWidth = clampInt(options.maxWidth, 16, 4096, 1920);
      const maxHeight = clampInt(options.maxHeight, 16, 4096, null);
      const quality = clampInt(options.quality, 10, 100, meta.defaultQuality);

      return runLimited(async () => {
        let image;
        let sourceMeta;
        try {
          image = sharp(inputBuffer, { limitInputPixels: config.maxInputPixels });
          sourceMeta = await image.metadata();
        } catch {
          const err = new Error('Invalid, corrupt, or oversized image file.');
          err.statusCode = 400;
          throw err;
        }

        if (!sourceMeta.format || !ALLOWED_INPUT_FORMATS.has(sourceMeta.format)) {
          const err = new Error('Unsupported image format.');
          err.statusCode = 400;
          throw err;
        }

        const resizeOpts = { width: maxWidth, withoutEnlargement: true, fit: 'inside' };
        if (maxHeight) resizeOpts.height = maxHeight;

        let pipeline = image.autoOrient().resize(resizeOpts);
        if (format === 'webp') pipeline = pipeline.webp({ quality });
        else if (format === 'jpeg') pipeline = pipeline.jpeg({ quality, mozjpeg: true });
        else if (format === 'png') pipeline = pipeline.png({ compressionLevel: 9 });
        else if (format === 'avif') pipeline = pipeline.avif({ quality });

        const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');

        return {
          buffer: data,
          format,
          ext: meta.ext,
          contentType: meta.contentType,
          width: info.width,
          height: info.height,
          bytes: info.size,
          sha256,
        };
      });
    },
  };
}
