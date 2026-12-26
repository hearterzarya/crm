# syntax=docker/dockerfile:1.7
# One image for the API and the worker (different commands), plus a `migrate` target that carries the Prisma CLI.

FROM node:24-bookworm-slim AS base
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY apps apps
COPY packages packages
RUN pnpm --filter @everthere/api db:generate && pnpm build
# Production dependencies only, plus the bundled API/worker and the built web app.
RUN pnpm --filter @everthere/api deploy --prod /out

# Applies pending migrations, then exits. Run before starting a new API version.
FROM build AS migrate
WORKDIR /app/apps/api
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# Encrypted refinery uploads and exports; a named volume mounted here inherits the node owner.
RUN mkdir -p /var/lib/everthere/refinery && chown -R node:node /var/lib/everthere
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/server.js"]
