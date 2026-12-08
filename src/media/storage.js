import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, readFile, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SAFE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,220}$/;

export function isValidAssetKey(key) {
  if (typeof key !== 'string' || !SAFE_KEY_RE.test(key)) return false;
  if (key.includes('..') || key.includes('//') || key.endsWith('/')) return false;
  return true;
}

export function createDiskStorage(config) {
  mkdirSyncSafe(config.publicMediaDir);
  mkdirSyncSafe(config.privateMediaDir);

  function rootFor(visibility) {
    return visibility === 'private' ? config.privateMediaDir : config.publicMediaDir;
  }

  function resolveAssetPath(visibility, key) {
    if (!isValidAssetKey(key)) {
      const err = new Error('Invalid asset key.');
      err.statusCode = 400;
      throw err;
    }
    const root = rootFor(visibility);
    const resolved = path.resolve(root, key);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      const err = new Error('Path traversal rejected.');
      err.statusCode = 400;
      throw err;
    }
    return resolved;
  }

  return {
    resolveAssetPath,

    async exists(visibility, key) {
      const target = resolveAssetPath(visibility, key);
      try {
        await access(target, fsConstants.F_OK);
        return true;
      } catch {
        return false;
      }
    },

    async write(visibility, key, buffer) {
      const target = resolveAssetPath(visibility, key);
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true });
      const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
      await writeFile(tmpPath, buffer);
      try {
        await rename(tmpPath, target);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      return target;
    },

    async read(visibility, key) {
      const target = resolveAssetPath(visibility, key);
      return readFile(target);
    },

    async remove(visibility, key) {
      const target = resolveAssetPath(visibility, key);
      try {
        await unlink(target);
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        throw err;
      }
    },

    async getDiskStats() {
      const stats = await statfs(config.publicMediaDir);
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      return {
        totalBytes,
        freeBytes,
        usedBytes: Math.max(0, totalBytes - freeBytes),
      };
    },
  };
}

import { mkdirSync } from 'node:fs';
function mkdirSyncSafe(dir) {
  mkdirSync(dir, { recursive: true });
}
