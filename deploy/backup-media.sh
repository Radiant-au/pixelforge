#!/usr/bin/env bash
set -euo pipefail

# Nightly backup for PixelForge media + SQLite database.
# Configure REMOTE_TARGET (e.g., "contabo:/backups/pixelforge") in cron or env.
REMOTE_TARGET="${REMOTE_TARGET:-}"
DATA_DIR="${DATA_DIR:-/var/lib/pixelforge}"
PUBLIC_MEDIA_DIR="${PUBLIC_MEDIA_DIR:-/var/www/media}"
PRIVATE_MEDIA_DIR="${PRIVATE_MEDIA_DIR:-/var/www/private-media}"
TMP_DB_BACKUP="/tmp/pixelforge-backup.db"

if [ -z "$REMOTE_TARGET" ]; then
  echo "Set REMOTE_TARGET (e.g. REMOTE_TARGET=contabo:/backups/pixelforge)" >&2
  exit 1
fi

node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('${DATA_DIR}/pixelforge.db', { readOnly: true });
  db.exec(\"VACUUM INTO '${TMP_DB_BACKUP}'\");
  db.close();
"

rsync -az --delete "${PUBLIC_MEDIA_DIR}/" "${REMOTE_TARGET}/public-media/"
rsync -az --delete "${PRIVATE_MEDIA_DIR}/" "${REMOTE_TARGET}/private-media/"
rsync -az "${TMP_DB_BACKUP}" "${REMOTE_TARGET}/pixelforge.db"
rm -f "${TMP_DB_BACKUP}"
echo "Backup completed at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
