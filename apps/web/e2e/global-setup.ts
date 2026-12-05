import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apiEnv } from '../playwright.config';

/** Resets the `_test` database and writes throwaway logins for this run to e2e/.state.json. */
export default function globalSetup() {
  const state = fileURLToPath(new URL('./.state.json', import.meta.url));
  execSync(`pnpm --filter @everthere/api exec tsx test/e2e-seed.ts "${state}"`, { env: apiEnv, stdio: 'inherit', timeout: 180_000 });
}
