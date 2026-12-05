#!/usr/bin/env sh
# Replaces the Docker Compose database with a dump made by scripts/backup.sh.
# Takes a fresh backup first, stops the API and worker, restores in one transaction, then starts them again.
set -eu
cd "$(dirname "$0")/.."

file="${1:?usage: scripts/restore.sh backups/everthere-YYYYMMDDTHHMMSSZ.dump}"
[ -f "$file" ] || { echo "No such file: $file" >&2; exit 1; }

printf 'This replaces ALL data in the compose database with %s.\nType RESTORE to continue: ' "$file"
read -r answer
[ "$answer" = "RESTORE" ] || { echo "Cancelled."; exit 1; }

echo "Taking a safety backup of the current data first..."
sh "$(dirname "$0")/backup.sh"

docker compose stop api worker
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --single-transaction' < "$file"
# Bring the schema up to the running version in case the dump predates newer migrations.
docker compose run --rm migrate
docker compose up -d api worker
echo "Restored from $file"
