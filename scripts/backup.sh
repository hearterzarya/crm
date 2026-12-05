#!/usr/bin/env sh
# Writes a compressed dump of the Docker Compose database to ./backups, checks it can be read, and prunes
# dumps older than KEEP_DAYS (default 14). Dumps contain customer personal data: copy them off the host
# only to encrypted storage. ENCRYPTION_KEY is not in the dump; keep it in your secrets manager.
set -eu
cd "$(dirname "$0")/.."

KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p backups
chmod 700 backups
file="backups/everthere-$(date -u +%Y%m%dT%H%M%SZ).dump"

docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$file.partial"
# A dump that pg_restore cannot list is not a backup.
docker compose exec -T postgres pg_restore --list < "$file.partial" > /dev/null
mv "$file.partial" "$file"
chmod 600 "$file"

find backups -name 'everthere-*.dump' -mtime "+$KEEP_DAYS" -delete
echo "Backup written: $file ($(wc -c < "$file") bytes)"
