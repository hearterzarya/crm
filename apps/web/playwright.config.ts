import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig, devices } from '@playwright/test';

/**
 * Browser end-to-end suite. It starts its own API (port 4100) against the `_test` database and its own web
 * server (port 5174), so a running development stack is never touched. GoHighLevel writes stay disabled.
 */
const envFile = new URL('../../.env', import.meta.url);
const fromFile = existsSync(envFile) ? (parseEnv(readFileSync(envFile, 'utf8')) as Record<string, string>) : {};
const testDb = process.env.TEST_DATABASE_URL ?? fromFile.TEST_DATABASE_URL;
if (!testDb || !new URL(testDb).pathname.endsWith('_test')) throw new Error('Set TEST_DATABASE_URL to a database whose name ends in _test');

const WEB = 'http://localhost:5174';
export const apiEnv: Record<string, string> = {
  ...fromFile,
  ...(process.env as Record<string, string>),
  APP_ENV: 'test',
  DATABASE_URL: testDb,
  PORT: '4100',
  APP_ORIGIN: WEB,
  GHL_WRITES_ENABLED: 'false',
  MFA_REQUIRED_FOR_PRIVILEGED: 'true',
  LOG_LEVEL: 'warn',
};

export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // PW_CHANNEL=msedge or chrome runs against an installed browser instead of Playwright's bundled Chromium.
  use: { baseURL: WEB, trace: 'retain-on-failure', screenshot: 'only-on-failure', ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}) },
  projects: [
    { name: 'auth', testMatch: /auth\.setup\.ts/ },
    { name: 'owner', testMatch: /(owner|refinery)\.spec\.ts/, dependencies: ['auth'], use: { ...devices['Desktop Chrome'], ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}), storageState: 'e2e/.auth/owner.json' } },
    { name: 'agent', testMatch: /agent\.spec\.ts/, dependencies: ['auth'], use: { ...devices['Desktop Chrome'], ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}), storageState: 'e2e/.auth/agent.json' } },
  ],
  webServer: [
    { command: 'pnpm --filter @everthere/api exec tsx src/server.ts', url: 'http://127.0.0.1:4100/api/v1/health', env: apiEnv, reuseExistingServer: false, timeout: 60_000 },
    { command: 'pnpm exec vite --bypass-lock', url: WEB, env: { WEB_PORT: '5174', API_TARGET: 'http://127.0.0.1:4100' }, reuseExistingServer: false, timeout: 60_000 },
  ],
});
