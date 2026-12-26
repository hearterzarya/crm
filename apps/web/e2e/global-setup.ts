import { type ChildProcess, execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apiEnv } from '../playwright.config';

/**
 * Resets the `_test` database, writes throwaway logins for this run to e2e/.state.json, and starts a background
 * worker against the same database so queued jobs (refinery processing, exports) run during the suite.
 */
export default function globalSetup() {
  const state = fileURLToPath(new URL('./.state.json', import.meta.url));
  execSync(`pnpm --filter @everthere/api exec tsx test/e2e-seed.ts "${state}"`, { env: apiEnv, stdio: 'inherit', timeout: 180_000 });
  const apiDir = fileURLToPath(new URL('../../api/', import.meta.url));
  const worker: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], { cwd: apiDir, env: apiEnv, stdio: 'ignore' });
  return () => {
    worker.kill();
  };
}
