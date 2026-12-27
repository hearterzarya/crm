import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { waitUntil } from '@vercel/functions';
import { config as base } from './config.js';
import { createPrisma } from './db.js';
import { buildApp } from './http/app.js';
import { claimJobs, runJob, runSchedules } from './jobs/runner.js';
import { logger } from './lib/logger.js';

/**
 * Vercel entry: the whole API as one function. There is no always-on worker, so each request drains the job queue
 * after its response is sent, and a daily cron covers days nobody signs in.
 */

/** Vercel rejects request bodies over 4.5 MB before they reach the function. */
const MAX_UPLOAD = 4 * 1024 * 1024;
const config = {
  ...base,
  UPLOAD_MAX_BYTES: Math.min(base.UPLOAD_MAX_BYTES, MAX_UPLOAD),
  REFINERY_MAX_BYTES: Math.min(base.REFINERY_MAX_BYTES, MAX_UPLOAD),
  // Only scratch space: finished files go to Blob storage, and nothing else is writable here.
  REFINERY_STORAGE_DIR: join(tmpdir(), 'refinery'),
};
/** Stop claiming well before the function's 300 s limit. A job cut off anyway is picked up again after 10 minutes. */
const DRAIN_MS = 200_000;

// ponytail: direct connections, one small pool per instance; move to the pooled URL if connections run out.
// The pooled Neon URL rejects the session options createPrisma sets.
const db = createPrisma(process.env.DATABASE_URL_UNPOOLED ?? config.DATABASE_URL);
const deps = { db, config };
const app = await buildApp(deps);
await app.ready();

const startedAt = new Date();
let lastBeat = 0;
let lastSchedule = 0;
let requested = false;
let running: Promise<void> | null = null;

async function beat() {
  if (Date.now() - lastBeat < 30_000) return;
  lastBeat = Date.now();
  await db.workerHeartbeat.upsert({ where: { id: 'vercel' }, create: { id: 'vercel', startedAt, lastBeatAt: new Date() }, update: { lastBeatAt: new Date() } });
}

async function drain() {
  const deadline = Date.now() + DRAIN_MS;
  if (Date.now() - lastSchedule > 60_000) {
    lastSchedule = Date.now();
    await runSchedules(deps);
  }
  while (requested && Date.now() < deadline) {
    requested = false;
    for (let jobs = await claimJobs(deps, 4); jobs.length; jobs = Date.now() < deadline ? await claimJobs(deps, 4) : []) {
      await Promise.all(jobs.map((j) => runJob(deps, j)));
    }
  }
}

/** One drain at a time per instance; a request that arrives meanwhile makes it look at the queue once more. */
function kick(): Promise<void> {
  requested = true;
  running ??= drain()
    .catch((err) => logger.error({ component: 'worker', err }, 'queue drain failed'))
    .finally(() => {
      running = null;
    });
  return running;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  await beat().catch((err) => logger.warn({ component: 'worker', err }, 'heartbeat failed'));
  if (req.url?.split('?')[0] === '/api/cron') {
    const secret = process.env.CRON_SECRET;
    const ok = Boolean(secret) && req.headers.authorization === `Bearer ${secret}`;
    if (ok) await kick();
    res.statusCode = ok ? 200 : 401;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok }));
    return;
  }
  const sent = finished(res).catch(() => undefined);
  waitUntil(sent.then(kick));
  app.server.emit('request', req, res);
  await sent;
}
