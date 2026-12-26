import { hostname } from 'node:os';
import type { Prisma } from '../generated/prisma/client.js';
import type { Deps } from '../http/context.js';
import { systemCtx } from '../http/context.js';
import { logger } from '../lib/logger.js';
import { backoff, GhlError } from '../integrations/ghl/client.js';
import { HoldJob, PermanentJobError, importCallsPage, importContactsPage, importOpportunitiesPage, pushContact, pushOpportunity, verifyPayments } from '../integrations/ghl/sync.js';
import { loadConnection, syncSettings } from '../integrations/ghl/service.js';
import { processWebhookEvent } from '../integrations/ghl/webhooks.js';
import { handleTrigger, type TriggerPayload } from '../domain/workflows.js';
import { processImportBatch } from '../domain/imports.js';
import { rescoreLead } from '../domain/scoring.js';
import { enqueue, type Topic } from '../domain/outbox.js';
import { audit } from '../domain/audit.js';
import { inspectUpload, processJob } from '../domain/refinery/engine.js';
import { generateExport } from '../domain/refinery/exports.js';
import { runRefinerySync } from '../domain/refinery/ghlSync.js';
import { purgeRefinery } from '../domain/refinery/retention.js';

type Job = { id: string; workspaceId: string | null; topic: string; payload: Prisma.JsonValue; attempts: number; maxAttempts: number };
type Handler = (deps: Deps, workspaceId: string, payload: never, job: Job) => Promise<unknown>;

export const workerId = `${hostname()}:${process.pid}`;
const STUCK_AFTER_MS = 10 * 60_000;

async function recalcScores(deps: Deps, workspaceId: string, payload: { afterId: string | null; ruleVersion: number }) {
  const leads = await deps.db.lead.findMany({
    where: { workspaceId, ...(payload.afterId ? { id: { gt: payload.afterId } } : {}), status: { notIn: ['closed_won', 'closed_lost', 'duplicate'] } },
    orderBy: { id: 'asc' },
    take: 500,
    select: { id: true },
  });
  for (const l of leads) await rescoreLead(deps.db, workspaceId, l.id, `rule_change_v${payload.ruleVersion}`);
  if (leads.length === 500) await enqueue(deps.db, 'scoring.recalculate', { afterId: leads.at(-1)!.id, ruleVersion: payload.ruleVersion }, { workspaceId });
  return { rescored: leads.length };
}

export const HANDLERS: Record<Topic, Handler> = {
  'ghl.contact.push': (d, w, p) => pushContact(d, w, p),
  'ghl.opportunity.push': (d, w, p) => pushOpportunity(d, w, p),
  'ghl.import.contacts': (d, w, p) => importContactsPage(d, w, p),
  'ghl.import.opportunities': (d, w, p) => importOpportunitiesPage(d, w, p),
  'ghl.import.calls': (d, w, p) => importCallsPage(d, w, p),
  'ghl.reconcile': async (d, w) => {
    const conn = await loadConnection(d.db, w);
    if (!conn || !['connected', 'permission_missing'].includes(conn.status)) return { skipped: 'not connected' };
    const settings = syncSettings(conn);
    const active = await d.db.syncJob.findMany({ where: { connectionId: conn.id, status: { in: ['queued', 'running'] } }, select: { kind: true } });
    const activeKinds = new Set(active.map((a) => a.kind));
    const started: string[] = [];
    const queueSync = async (kind: 'reconcile' | 'opportunity_import' | 'call_import', topic: 'ghl.import.contacts' | 'ghl.import.opportunities' | 'ghl.import.calls') => {
      if (activeKinds.has(kind) || (kind === 'reconcile' && activeKinds.has('contact_import'))) return;
      const job = await d.db.syncJob.create({ data: { workspaceId: w, connectionId: conn.id, kind } });
      await enqueue(d.db, topic, { syncJobId: job.id }, { workspaceId: w, dedupeKey: `${topic}:${job.id}:0` });
      started.push(job.id);
    };
    await queueSync('reconcile', 'ghl.import.contacts');
    if (settings.syncOpportunities) await queueSync('opportunity_import', 'ghl.import.opportunities');
    if (settings.syncCalls) await queueSync('call_import', 'ghl.import.calls');
    return started.length ? { started } : { skipped: 'sync already running' };
  },
  'ghl.payment.verify': (d, w, p) => verifyPayments(d, w, p),
  'webhook.process': (d, w, p) => processWebhookEvent(d, w, p),
  'workflow.trigger': (d, w, p, job) => handleTrigger(d, w, p as TriggerPayload, job.id),
  'import.process': (d, w, p) => processImportBatch(d, w, p),
  'scoring.recalculate': (d, w, p) => recalcScores(d, w, p),
  'refinery.inspect': (d, w, p, job) => inspectUpload(d, w, p, job),
  'refinery.process': (d, w, p, job) => processJob(d, w, p, job),
  'refinery.export': (d, w, p) => generateExport(d, w, p),
  'refinery.sync': (d, w, p, job) => runRefinerySync(d, w, p, job),
};

/** Claims due jobs atomically. SKIP LOCKED lets several workers share the queue without double-processing. */
export async function claimJobs(deps: Deps, limit: number): Promise<Job[]> {
  await deps.db.$executeRaw`
    UPDATE outbox_events SET status = 'pending', "lockedAt" = NULL, "lockedBy" = NULL
    WHERE status = 'processing' AND "lockedAt" < ${new Date(Date.now() - STUCK_AFTER_MS)}`;
  return deps.db.$queryRaw<Job[]>`
    UPDATE outbox_events SET status = 'processing', "lockedAt" = now(), "lockedBy" = ${workerId}, attempts = attempts + 1
    WHERE id IN (
      SELECT id FROM outbox_events WHERE status = 'pending' AND "availableAt" <= now()
      ORDER BY "availableAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id, "workspaceId", topic, payload, attempts, "maxAttempts"`;
}

const NON_RETRYABLE = new Set(['config', 'unauthorized', 'forbidden', 'bad_request', 'not_found']);

async function notifyAdmins(deps: Deps, workspaceId: string, title: string, body: string) {
  const admins = await deps.db.user.findMany({ where: { workspaceId, status: 'active', roles: { some: { role: { key: { in: ['owner', 'admin'] } } } } }, select: { id: true } });
  if (admins.length) await deps.db.notification.createMany({ data: admins.map((a) => ({ workspaceId, userId: a.id, type: 'integration.failed', title, body: body.slice(0, 500), link: '/integrations' })) });
}

export async function runJob(deps: Deps, job: Job) {
  const { db } = deps;
  const log = logger.child({ component: 'worker', jobId: job.id, topic: job.topic });
  const handler = HANDLERS[job.topic as Topic];
  const finish = (data: Prisma.OutboxEventUpdateInput) => db.outboxEvent.update({ where: { id: job.id }, data: { lockedAt: null, lockedBy: null, ...data } });
  // "once:" keys mark scheduled work that must run at most once per slot, so they are kept after completion.
  const releaseKey = (await db.outboxEvent.findUnique({ where: { id: job.id }, select: { dedupeKey: true } }))?.dedupeKey?.startsWith('once:') ? {} : { dedupeKey: null };
  try {
    if (!handler) throw new PermanentJobError(`No handler for topic ${job.topic}`);
    if (!job.workspaceId) throw new PermanentJobError('Job has no workspace');
    const result = await handler(deps, job.workspaceId, job.payload as never, job);
    await finish({ status: 'done', processedAt: new Date(), lastError: null, ...releaseKey });
    log.info({ event: 'job.done', result }, 'job done');
  } catch (err) {
    const message = (err as Error).message?.slice(0, 1000) ?? 'Unknown error';
    if (err instanceof HoldJob) {
      await finish({ status: 'held', lastError: message, attempts: { decrement: 1 } });
      log.info({ event: 'job.held', reason: message }, 'job held');
      return;
    }
    const ghl = err instanceof GhlError ? err : null;
    if (ghl?.kind === 'unauthorized' && job.workspaceId) {
      await db.integrationConnection.updateMany({ where: { workspaceId: job.workspaceId, provider: 'ghl' }, data: { status: 'invalid_credentials', statusDetail: { message: ghl.message } } });
    }
    const permanent = err instanceof PermanentJobError || (ghl && NON_RETRYABLE.has(ghl.kind));
    const exhausted = job.attempts >= job.maxAttempts;
    if (permanent || exhausted) {
      await finish({ status: permanent && !exhausted && ghl ? 'failed' : 'dead', lastError: message, processedAt: new Date(), ...releaseKey });
      const syncJobId = (job.payload as { syncJobId?: string } | null)?.syncJobId;
      if (syncJobId && job.topic.startsWith('ghl.import.')) {
        await db.syncJob.updateMany({ where: { id: syncJobId, status: { in: ['queued', 'running'] } }, data: { status: 'failed', error: message, finishedAt: new Date() } });
      }
      log.error({ event: 'job.failed', permanent, attempts: job.attempts, error: message }, 'job failed');
      if (job.workspaceId && job.topic.startsWith('ghl.')) {
        await notifyAdmins(deps, job.workspaceId, 'GoHighLevel sync needs attention', message);
        await audit(db, systemCtx(job.workspaceId, 'integration'), 'integration.job_failed', 'job', job.id, { topic: { from: null, to: job.topic } });
        await enqueue(db, 'workflow.trigger', { trigger: 'integration.failed', jobId: job.id, depth: 0 }, { workspaceId: job.workspaceId });
      }
      return;
    }
    const delay = ghl?.retryAfterMs ?? backoff(job.attempts);
    await finish({ status: 'pending', lastError: message, availableAt: new Date(Date.now() + delay) });
    log.warn({ event: 'job.retry', attempts: job.attempts, delayMs: delay, error: message }, 'job will retry');
  }
}

/** Periodic housekeeping that turns time passing into events. */
export async function runSchedules(deps: Deps, now = new Date()) {
  const { db } = deps;
  const due = await db.task.findMany({ where: { remindAt: { lte: now }, remindedAt: null, status: { in: ['open', 'in_progress'] }, assigneeId: { not: null } }, take: 500 });
  for (const t of due) {
    await db.$transaction([
      db.notification.create({ data: { workspaceId: t.workspaceId, userId: t.assigneeId!, type: 'task.reminder', title: `Reminder: ${t.title}`, link: '/tasks' } }),
      db.task.update({ where: { id: t.id }, data: { remindedAt: now } }),
    ]);
  }
  const workspaces = await db.workspace.findMany({ select: { id: true } });
  const day = now.toISOString().slice(0, 10);
  const ghlConns = await db.integrationConnection.findMany({ where: { provider: 'ghl', status: { in: ['connected', 'permission_missing'] } } });
  const ghlByWorkspace = new Map(ghlConns.map((c) => [c.workspaceId, c]));
  for (const { id } of workspaces) {
    const renewing = await db.membership.findMany({ where: { workspaceId: id, status: 'active', renewsAt: { gte: now, lt: new Date(now.getTime() + 14 * 864e5) } }, select: { id: true } });
    for (const m of renewing) await enqueue(db, 'workflow.trigger', { trigger: 'membership.renewal_due', membershipId: m.id, depth: 0 }, { workspaceId: id, dedupeKey: `once:renewal:${m.id}:${day}` });
    const conn = ghlByWorkspace.get(id);
    if (conn) {
      const settings = syncSettings(conn);
      if (settings.autoSyncEnabled) {
        const slot = Math.floor(now.getTime() / (settings.autoSyncIntervalHours * 3600_000));
        await enqueue(db, 'ghl.reconcile', {}, { workspaceId: id, dedupeKey: `once:ghl.reconcile:${id}:${slot}` });
      }
    }
  }
  await db.membership.updateMany({ where: { status: 'active', expiresAt: { lt: now } }, data: { status: 'expired' } });
  const refinery = await purgeRefinery(deps, now);
  await db.outboxEvent.deleteMany({ where: { status: 'done', processedAt: { lt: new Date(now.getTime() - 30 * 864e5) } } });
  await db.session.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date(now.getTime() - 7 * 864e5) } }, { revokedAt: { lt: new Date(now.getTime() - 7 * 864e5) } }] } });
  return { reminders: due.length, refinery };
}
