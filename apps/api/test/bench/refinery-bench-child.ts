/** Child process for the crash-recovery benchmark: runs one refinery job until the parent kills it. */
import { loadConfig } from '../../src/config.js';
import { createPrisma } from '../../src/db.js';
import { processJob } from '../../src/domain/refinery/engine.js';

const [jobId, workspaceId, storageDir] = process.argv.slice(2) as [string, string, string];
const config = loadConfig({ ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL, REFINERY_STORAGE_DIR: storageDir });
const db = createPrisma(config.DATABASE_URL);
await processJob({ db, config }, workspaceId, { jobId }, { id: '00000000-0000-0000-0000-000000000000', attempts: 1, maxAttempts: 5 });
await db.$disconnect();
