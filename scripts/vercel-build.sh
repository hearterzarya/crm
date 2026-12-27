#!/usr/bin/env sh
# Vercel build: compile the web app and API, apply pending migrations, and create the first owner when
# BOOTSTRAP_OWNER_PASSWORD is set (safe to repeat; it never changes an existing owner).
set -eu
pnpm --filter @everthere/api db:generate
pnpm build
# Only production owns the database; previews must not migrate it.
[ "${VERCEL_ENV:-}" = production ] || exit 0
export DATABASE_URL="${DATABASE_URL_UNPOOLED:-$DATABASE_URL}"
cd apps/api
pnpm exec prisma migrate deploy
if [ -n "${BOOTSTRAP_OWNER_PASSWORD:-}" ]; then node dist/seed.js; fi
