import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import sharp from 'sharp';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/config.js';

function createMultipartBody(fieldName, filename, contentType, buffer, extraFields = {}) {
  const boundary = `----pfBoundary${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];

  for (const [k, v] of Object.entries(extraFields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      ),
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
  );
  chunks.push(buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  return {
    boundary,
    body: Buffer.concat(chunks),
  };
}

describe('PixelForge Media Server', () => {
  let tmpDir;
  let app;
  let samplePng;
  let sampleJpeg;
  const apiKey = 'pf_test_bootstrap_key_123456';
  const adminUser = 'Aksadmin';
  const adminPass = 'AksUTYCCPassword';

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pixelforge-test-'));
    samplePng = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    sampleJpeg = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 210, g: 80, b: 40 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const built = await buildApp({
      envFile: path.join(tmpDir, '.env.missing'),
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      PUBLIC_BASE_URL: 'https://cloud-media.run.place',
      PUBLIC_MEDIA_DIR: path.join(tmpDir, 'public'),
      PRIVATE_MEDIA_DIR: path.join(tmpDir, 'private'),
      DATA_DIR: path.join(tmpDir, 'data'),
      BOOTSTRAP_API_KEY: apiKey,
      ADMIN_USERNAME: adminUser,
      ADMIN_PASSWORD_HASH: hashPassword(adminPass),
      APP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      logger: false,
    });
    app = built.fastify;
  });

  after(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects missing or invalid API keys on /upload', async () => {
    const res = await app.inject({ method: 'POST', url: '/upload' });
    assert.equal(res.statusCode, 401);
  });

  it('supports backward-compatible POST /upload to public storage', async () => {
    const { boundary, body } = createMultipartBody('file', 'sample.png', 'image/png', samplePng);
    const res = await app.inject({
      method: 'POST',
      url: '/upload',
      headers: {
        'x-api-key': apiKey,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: body,
    });

    assert.equal(res.statusCode, 200);
    const json = res.json();
    assert.equal(json.visibility, 'public');
    assert.equal(json.format, 'webp');
    assert.match(json.url, /^https:\/\/cloud-media\.run\.place\/.+\.webp$/);
  });

  it('handles keyed private JPEG uploads, 409 conflicts, signed URLs, listing, and deletion', async () => {
    const key = 'prod/receipt/receipt-001';

    // Raw JPEG PUT upload
    const put1 = await app.inject({
      method: 'PUT',
      url: `/api/v1/private/assets/${key}?format=jpeg`,
      headers: {
        'x-api-key': apiKey,
        'content-type': 'image/jpeg',
      },
      payload: sampleJpeg,
    });
    assert.equal(put1.statusCode, 200);
    assert.equal(put1.json().format, 'jpeg');

    // Duplicate without overwrite=true returns 409
    const putDup = await app.inject({
      method: 'PUT',
      url: `/api/v1/private/assets/${key}?format=jpeg`,
      headers: {
        'x-api-key': apiKey,
        'content-type': 'image/jpeg',
      },
      payload: sampleJpeg,
    });
    assert.equal(putDup.statusCode, 409);

    // Private read requires auth
    const unauthRead = await app.inject({
      method: 'GET',
      url: `/api/v1/private/assets/${key}`,
    });
    assert.equal(unauthRead.statusCode, 401);

    // Authorized private read returns valid JPEG bytes
    const authRead = await app.inject({
      method: 'GET',
      url: `/api/v1/private/assets/${key}`,
      headers: { 'x-api-key': apiKey },
    });
    assert.equal(authRead.statusCode, 200);
    assert.equal(authRead.headers['content-type'], 'image/jpeg');
    assert.equal(authRead.headers['cache-control'], 'private, no-store');
    assert.equal(authRead.rawPayload[0], 0xff);
    assert.equal(authRead.rawPayload[1], 0xd8);

    // Signed URL works without x-api-key
    const signRes = await app.inject({
      method: 'POST',
      url: '/api/v1/private/sign',
      headers: { 'x-api-key': apiKey },
      payload: { key, expiresInSeconds: 30 },
    });
    assert.equal(signRes.statusCode, 200);
    const signedUrl = new URL(signRes.json().url);
    const signedRead = await app.inject({
      method: 'GET',
      url: `${signedUrl.pathname}${signedUrl.search}`,
    });
    assert.equal(signedRead.statusCode, 200);

    // Cursor-paginated listing
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/assets?visibility=private&prefix=prod/receipt/',
      headers: { 'x-api-key': apiKey },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().resources.length, 1);
    assert.equal(listRes.json().resources[0].key, key);

    // Delete + idempotent second delete
    const del1 = await app.inject({
      method: 'DELETE',
      url: `/api/v1/assets/${key}`,
      headers: { 'x-api-key': apiKey },
    });
    assert.equal(del1.statusCode, 200);
    assert.equal(del1.json().result, 'ok');

    const del2 = await app.inject({
      method: 'DELETE',
      url: `/api/v1/assets/${key}`,
      headers: { 'x-api-key': apiKey },
    });
    assert.equal(del2.statusCode, 200);
    assert.equal(del2.json().result, 'not found');
  });

  it('rejects path traversal and corrupt image inputs', async () => {
    const trav = await app.inject({
      method: 'GET',
      url: '/api/v1/private/assets/..%2F..%2Fetc%2Fpasswd',
      headers: { 'x-api-key': apiKey },
    });
    assert.equal(trav.statusCode, 400);

    const corrupt = await app.inject({
      method: 'PUT',
      url: '/api/v1/private/assets/prod/receipt/bad-1?format=jpeg',
      headers: { 'x-api-key': apiKey, 'content-type': 'image/jpeg' },
      payload: Buffer.from('not-an-image'),
    });
    assert.equal(corrupt.statusCode, 400);
  });

  it('authenticates fixed admin account, manages & reveals API keys, and enforces scopes', async () => {
    const badLogin = await app.inject({
      method: 'POST',
      url: '/admin/api/login',
      payload: { username: adminUser, password: 'wrong' },
    });
    assert.equal(badLogin.statusCode, 401);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/admin/api/login',
      payload: { username: adminUser, password: adminPass },
    });
    assert.equal(loginRes.statusCode, 200);
    const cookieHeader = loginRes.headers['set-cookie'];
    assert.ok(cookieHeader);
    const cookiePair = String(cookieHeader).split(';')[0];

    const statsRes = await app.inject({
      method: 'GET',
      url: '/admin/api/stats',
      headers: { cookie: cookiePair },
    });
    assert.equal(statsRes.statusCode, 200);
    assert.ok(statsRes.json().media.totalAssets >= 1);

    // Create scoped API key (public:write only)
    const createKeyRes = await app.inject({
      method: 'POST',
      url: '/admin/api/keys',
      headers: { cookie: cookiePair },
      payload: { name: 'public-only-app', scopes: ['public:write'] },
    });
    assert.equal(createKeyRes.statusCode, 200);
    const createdKey = createKeyRes.json();

    // Reveal API key via dashboard endpoint
    const revealRes = await app.inject({
      method: 'POST',
      url: `/admin/api/keys/${createdKey.id}/reveal`,
      headers: { cookie: cookiePair },
    });
    assert.equal(revealRes.statusCode, 200);
    assert.equal(revealRes.json().plaintextKey, createdKey.plaintextKey);

    // Scoped key cannot write private assets
    const forbiddenRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/private/assets/prod/receipt/denied?format=jpeg',
      headers: {
        'x-api-key': createdKey.plaintextKey,
        'content-type': 'image/jpeg',
      },
      payload: sampleJpeg,
    });
    assert.equal(forbiddenRes.statusCode, 403);

    // Revoke key -> 401
    const disableRes = await app.inject({
      method: 'PATCH',
      url: `/admin/api/keys/${createdKey.id}`,
      headers: { cookie: cookiePair },
      payload: { active: false },
    });
    assert.equal(disableRes.statusCode, 200);

    const revokedUpload = await app.inject({
      method: 'POST',
      url: '/upload',
      headers: { 'x-api-key': createdKey.plaintextKey },
    });
    assert.equal(revokedUpload.statusCode, 401);
  });
});
