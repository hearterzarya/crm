import { config } from './config.js';
import { createPrisma } from './db.js';
import { logger } from './lib/logger.js';
import { claimJobs, runJob, runSchedules, workerId } from './jobs/runner.js';

const CONCURRENCY = 4;
const POLL_MS = 1000;
const SCHEDULE_MS = 60_000;
const HEARTBEAT_MS = 30_000;

const db = createPrisma(config.DATABASE_URL);
const deps = { db, config };
const startedAt = new Date();
let stopping = false;
let processed = 0;

const beat = () =>
  db.workerHeartbeat.upsert({
    where: { id: workerId },
    create: { id: workerId, startedAt, lastBeatAt: new Date(), info: { processed } },
    update: { lastBeatAt: new Date(), info: { processed } },
  });

async function loop() {
  while (!stopping) {
    try {
      const jobs = await claimJobs(deps, CONCURRENCY);
      await Promise.all(jobs.map((j) => runJob(deps, j)));
      processed += jobs.length;
      if (jobs.length === 0) await new Promise((r) => setTimeout(r, POLL_MS));
    } catch (err) {
      logger.error({ component: 'worker', err }, 'queue loop error');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

const timers = [
  setInterval(() => void runSchedules(deps).catch((err) => logger.error({ component: 'scheduler', err }, 'schedule failed')), SCHEDULE_MS),
  setInterval(() => void beat().catch((err) => logger.warn({ component: 'worker', err }, 'heartbeat failed')), HEARTBEAT_MS),
];

async function shutdown(signal: string) {
  logger.info({ component: 'worker', signal }, 'worker stopping');
  stopping = true;
  timers.forEach(clearInterval);
  await db.workerHeartbeat.deleteMany({ where: { id: workerId } });
  await db.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await beat();
logger.info({ component: 'worker', workerId, concurrency: CONCURRENCY }, 'worker started');
await loop();
