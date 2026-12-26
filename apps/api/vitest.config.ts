import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { defineConfig } from 'vitest/config';

// Local runs read the repo .env; CI provides the same variables directly.
const envFile = new URL('../../.env', import.meta.url);
const fromFile = existsSync(envFile) ? (parseEnv(readFileSync(envFile, 'utf8')) as Record<string, string>) : {};
const testDb = process.env.TEST_DATABASE_URL ?? fromFile.TEST_DATABASE_URL;
if (!testDb) throw new Error('Set TEST_DATABASE_URL to a dedicated database whose name ends in _test');
if (!new URL(testDb).pathname.endsWith('_test')) {
  throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test; tests truncate every table');
}

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    env: {
      ...fromFile,
      APP_ENV: 'test',
      DATABASE_URL: testDb,
      APP_ORIGIN: 'http://localhost:5173',
      GHL_WRITES_ENABLED: 'false',
      MFA_REQUIRED_FOR_PRIVILEGED: 'true',
      // Encrypted refinery files written by tests go to a throwaway folder, never the working tree.
      REFINERY_STORAGE_DIR: join(tmpdir(), 'everthere-refinery-test'),
    },
    // Integration files share one database; run files one at a time so truncation and counts stay predictable.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
