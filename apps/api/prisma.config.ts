import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not read .env itself; load the workspace .env only when DATABASE_URL is unset.
const envFile = resolve(dirname(fileURLToPath(import.meta.url)), '../../.env');
if (!process.env.DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx --env-file-if-exists=../../.env prisma/seed.ts' },
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
