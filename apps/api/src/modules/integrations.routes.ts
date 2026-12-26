import { z } from 'zod';
import { CRM_CUSTOM_FIELD_TARGETS, ghlConnectionInput, ghlSyncSettingsInput, PIPELINE_STAGE } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf } from '../http/context.js';
import { AppError, notFound } from '../lib/errors.js';
import { encryptSecret } from '../lib/crypto.js';
import { audit } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { GhlError } from '../integrations/ghl/client.js';
import { clientFor, loadConnection, syncSettings, testConnection } from '../integrations/ghl/service.js';

const idParam = z.object({ id: z.uuid() });

function asHttpError(err: unknown): never {
  if (err instanceof GhlError) {
    throw new AppError(err.kind === 'rate_limited' ? 'rate_limited' : err.kind === 'config' ? 'unavailable' : 'integration_error', err.message, { kind: err.kind });
  }
  throw err;
}

export async function integrationRoutes(app: App) {
  const { db, config } = app.deps;

  const requireConnected = async (workspaceId: string) => {
    const conn = await loadConnection(db, workspaceId);
    if (!conn?.secretEnc || !conn.locationId) throw new AppError('unavailable', 'GoHighLevel is not configured');
    if (!['connected', 'permission_missing'].includes(conn.status)) throw new AppError('unavailable', 'Run a successful connection test first');
    return conn;
  };

  app.get('/integrations/ghl', { preValidation: can('integrations.view') }, async (req) => {
    const ctx = ctxOf(req);
    const conn = await loadConnection(db, ctx.workspaceId);
    const [jobs, mappings, webhooks, syncJobs] = await Promise.all([
      db.outboxEvent.groupBy({ by: ['status'], where: { workspaceId: ctx.workspaceId, OR: [{ topic: { startsWith: 'ghl.' } }, { topic: 'webhook.process' }] }, _count: { _all: true } }),
      conn ? db.integrationMapping.groupBy({ by: ['entityType'], where: { connectionId: conn.id }, _count: { _all: true } }) : [],
      db.webhookEvent.groupBy({ by: ['status'], where: { workspaceId: ctx.workspaceId }, _count: { _all: true } }),
      db.syncJob.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    return {
      connection: conn
        ? {
            name: conn.name,
            authMethod: conn.authMethod,
            locationId: conn.locationId,
            locationName: conn.locationName,
            locationTimezone: conn.locationTimezone,
            tokenConfigured: !!conn.secretEnc,
            tokenLast4: conn.secretLast4,
            status: conn.status,
            statusDetail: conn.statusDetail,
            lastTestedAt: conn.lastTestedAt,
            lastSuccessAt: conn.lastSuccessAt,
            lastSyncAt: conn.lastSyncAt,
            settings: syncSettings(conn),
          }
        : null,
      writesEnabled: config.GHL_WRITES_ENABLED,
      webhookUrl: `${config.APP_ORIGIN}/api/v1/webhooks/ghl`,
      jobs: Object.fromEntries(jobs.map((j) => [j.status, j._count._all])),
      mappings: Object.fromEntries(mappings.map((m) => [m.entityType, m._count._all])),
      webhooks: Object.fromEntries(webhooks.map((w) => [w.status, w._count._all])),
      syncJobs,
    };
  });

  app.put('/integrations/ghl', { preValidation: can('integrations.manage'), schema: { body: ghlConnectionInput } }, async (req) => {
    const ctx = ctxOf(req);
    const { token, locationId, name } = req.body;
    const existing = await loadConnection(db, ctx.workspaceId);
    if (!token && !existing?.secretEnc) throw new AppError('validation_failed', 'Paste the Private Integration token');
    const secret = token ? { secretEnc: encryptSecret(token, config.ENCRYPTION_KEY), secretLast4: token.slice(-4) } : {};
    const changedLocation = existing?.locationId && existing.locationId !== locationId;
    await db.integrationConnection.upsert({
      where: { workspaceId_provider: { workspaceId: ctx.workspaceId, provider: 'ghl' } },
      create: { workspaceId: ctx.workspaceId, provider: 'ghl', name, authMethod: 'private_token', locationId, status: 'pending_test', ...secret },
      update: { name, locationId, status: 'pending_test', ...secret, ...(changedLocation ? { locationName: null, companyId: null, settings: {} } : {}) },
    });
    await audit(db, ctx, token ? 'integration.credentials_updated' : 'integration.updated', 'integration', 'ghl', { locationId: { from: existing?.locationId ?? null, to: locationId }, token: token ? '[changed]' : undefined } as Prisma.InputJsonObject);
    return { ok: true };
  });

  app.delete('/integrations/ghl/token', { preValidation: can('integrations.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.integrationConnection.updateMany({ where: { workspaceId: ctx.workspaceId, provider: 'ghl' }, data: { secretEnc: null, secretLast4: null, status: 'not_configured' } });
    if (!res.count) throw notFound('Connection');
    await audit(db, ctx, 'integration.credentials_removed', 'integration', 'ghl');
    return { ok: true };
  });

  app.post('/integrations/ghl/disconnect', { preValidation: can('integrations.manage') }, async (req) => {
    const ctx = ctxOf(req);
    const conn = await loadConnection(db, ctx.workspaceId);
    if (!conn) throw notFound('Connection');
    const prev = syncSettings(conn);
    await db.$transaction(async (tx) => {
      await tx.integrationConnection.update({
        where: { id: conn.id },
        data: {
          secretEnc: null,
          secretLast4: null,
          status: 'not_configured',
          statusDetail: {},
          locationName: null,
          locationTimezone: null,
          companyId: null,
          settings: { ...prev, autoSyncEnabled: false, outboundContacts: false, outboundOpportunities: false } as Prisma.InputJsonObject,
        },
      });
      await tx.syncJob.updateMany({ where: { connectionId: conn.id, status: { in: ['queued', 'running'] } }, data: { status: 'cancelled', finishedAt: new Date(), error: 'Disconnected by administrator' } });
      await audit(tx, ctx, 'integration.disconnected', 'integration', 'ghl');
    });
    return { ok: true };
  });

  app.post('/integrations/ghl/test', { preValidation: can('integrations.manage'), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const ctx = ctxOf(req);
    const result = await testConnection(db, config, ctx.workspaceId).catch(asHttpError);
    await audit(db, ctx, 'integration.tested', 'integration', 'ghl', { status: { from: null, to: result.status } });
    if (result.status !== 'connected') {
      await enqueue(db, 'workflow.trigger', { trigger: 'integration.failed', status: result.status, depth: 0 }, { workspaceId: ctx.workspaceId });
    }
    return result;
  });

  app.get('/integrations/ghl/pipelines', { preValidation: can('integrations.manage') }, async (req) => {
    const conn = await requireConnected(ctxOf(req).workspaceId);
    return clientFor(conn, config).listPipelines(conn.locationId!).catch(asHttpError);
  });

  app.get('/integrations/ghl/users', { preValidation: can('integrations.manage') }, async (req) => {
    const conn = await requireConnected(ctxOf(req).workspaceId);
    if (!conn.companyId) throw new AppError('unavailable', 'The location did not report a company ID, so users cannot be listed');
    return clientFor(conn, config).searchUsers(conn.companyId, conn.locationId!).catch(asHttpError);
  });

  app.get('/integrations/ghl/calendars', { preValidation: can('integrations.manage') }, async (req) => {
    const conn = await requireConnected(ctxOf(req).workspaceId);
    return clientFor(conn, config).listCalendars(conn.locationId!).catch(asHttpError);
  });

  app.get('/integrations/ghl/custom-fields', { preValidation: can('integrations.manage') }, async (req) => {
    const conn = await requireConnected(ctxOf(req).workspaceId);
    const res = await clientFor(conn, config).listCustomFields(conn.locationId!).catch(asHttpError);
    return { customFields: res.customFields ?? [], crmTargets: CRM_CUSTOM_FIELD_TARGETS };
  });

  /** Mappings are validated against the live GHL pipeline so no stage ID is ever invented locally. */
  app.put('/integrations/ghl/settings', { preValidation: can('integrations.manage'), schema: { body: ghlSyncSettingsInput } }, async (req) => {
    const ctx = ctxOf(req);
    const conn = await requireConnected(ctx.workspaceId);
    const s = req.body;
    if (s.pipelineId) {
      const { pipelines } = await clientFor(conn, config).listPipelines(conn.locationId!).catch(asHttpError);
      const pipeline = pipelines.find((p) => p.id === s.pipelineId);
      if (!pipeline) throw new AppError('validation_failed', 'That pipeline does not exist in GoHighLevel');
      const unknown = Object.entries(s.stageMapping).filter(([, id]) => !pipeline.stages.some((st) => st.id === id));
      if (unknown.length) throw new AppError('validation_failed', `Unknown GoHighLevel stage for: ${unknown.map(([k]) => PIPELINE_STAGE.labels[k as keyof typeof PIPELINE_STAGE.labels]).join(', ')}`);
    } else if (Object.keys(s.stageMapping).length) {
      throw new AppError('validation_failed', 'Choose a pipeline before mapping stages');
    }
    if (Object.keys(s.customFieldMapping).length) {
      const { customFields } = await clientFor(conn, config).listCustomFields(conn.locationId!).catch(asHttpError);
      const validIds = new Set((customFields ?? []).map((f) => f.id));
      const unknownFields = Object.keys(s.customFieldMapping).filter((id) => !validIds.has(id));
      if (unknownFields.length) throw new AppError('validation_failed', 'Custom field mapping refers to an unknown GoHighLevel custom field');
    }
    const users = await db.user.findMany({ where: { id: { in: Object.keys(s.userMapping) }, workspaceId: ctx.workspaceId }, select: { id: true } });
    if (users.length !== Object.keys(s.userMapping).length) throw new AppError('validation_failed', 'User mapping refers to an unknown team member');
    const before = syncSettings(conn);
    await db.integrationConnection.update({ where: { id: conn.id }, data: { settings: { ...s, contactUrlTemplate: before.contactUrlTemplate } as Prisma.InputJsonObject } });
    await audit(db, ctx, 'integration.settings_updated', 'integration', 'ghl', {
      outboundContacts: { from: before.outboundContacts, to: s.outboundContacts },
      outboundOpportunities: { from: before.outboundOpportunities, to: s.outboundOpportunities },
      autoSyncEnabled: { from: before.autoSyncEnabled, to: s.autoSyncEnabled },
    });
    return { ok: true };
  });

  app.post('/integrations/ghl/import', { preValidation: can('integrations.manage'), schema: { body: z.object({ maxPages: z.number().int().min(1).max(1000).optional() }).optional() } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const conn = await requireConnected(ctx.workspaceId);
    const running = await db.syncJob.findFirst({ where: { connectionId: conn.id, kind: 'contact_import', status: { in: ['queued', 'running'] } } });
    if (running) throw new AppError('conflict', 'An import is already running', { jobId: running.id });
    const maxPages = req.body?.maxPages;
    const job = await db.$transaction(async (tx) => {
      const j = await tx.syncJob.create({ data: { workspaceId: ctx.workspaceId, connectionId: conn.id, kind: 'contact_import', createdById: ctx.userId } });
      await enqueue(tx, 'ghl.import.contacts', { syncJobId: j.id, ...(maxPages ? { maxPages } : {}) }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.import:${j.id}:0` });
      await audit(tx, ctx, 'integration.import_started', 'sync_job', j.id);
      return j;
    });
    return reply.status(202).send(job);
  });

  app.post(
    '/integrations/ghl/sync',
    { preValidation: can('integrations.manage'), schema: { body: z.object({ kind: z.enum(['contacts', 'opportunities', 'calls', 'all']), maxPages: z.number().int().min(1).max(1000).optional() }) } },
    async (req, reply) => {
      const ctx = ctxOf(req);
      const conn = await requireConnected(ctx.workspaceId);
      const { kind, maxPages } = req.body;
      const targets: { jobKind: 'contact_import' | 'opportunity_import' | 'call_import'; topic: 'ghl.import.contacts' | 'ghl.import.opportunities' | 'ghl.import.calls' }[] = [];
      if (kind === 'contacts' || kind === 'all') targets.push({ jobKind: 'contact_import', topic: 'ghl.import.contacts' });
      if (kind === 'opportunities' || kind === 'all') targets.push({ jobKind: 'opportunity_import', topic: 'ghl.import.opportunities' });
      if (kind === 'calls' || kind === 'all') targets.push({ jobKind: 'call_import', topic: 'ghl.import.calls' });

      const active = await db.syncJob.findMany({ where: { connectionId: conn.id, kind: { in: targets.map((t) => t.jobKind) }, status: { in: ['queued', 'running'] } } });
      if (active.length === targets.length) throw new AppError('conflict', 'Selected sync is already running', { jobId: active[0]!.id });
      const activeKinds = new Set(active.map((a) => a.kind));

      const jobs = await db.$transaction(async (tx) => {
        const created = [];
        for (const t of targets) {
          if (activeKinds.has(t.jobKind)) continue;
          const j = await tx.syncJob.create({ data: { workspaceId: ctx.workspaceId, connectionId: conn.id, kind: t.jobKind, createdById: ctx.userId } });
          await enqueue(tx, t.topic, { syncJobId: j.id, ...(maxPages ? { maxPages } : {}) }, { workspaceId: ctx.workspaceId, dedupeKey: `${t.topic}:${j.id}:0` });
          await audit(tx, ctx, 'integration.sync_started', 'sync_job', j.id, { kind: { from: null, to: t.jobKind } });
          created.push(j);
        }
        return created;
      });
      return reply.status(202).send({ jobs });
    },
  );

  app.get(
    '/integrations/ghl/sync-jobs',
    {
      preValidation: can('integrations.view'),
      schema: { querystring: z.object({ kind: z.string().max(40).optional(), status: z.string().max(20).optional(), page: z.coerce.number().int().min(1).default(1) }) },
    },
    async (req) => {
      const ctx = ctxOf(req);
      const where: Prisma.SyncJobWhereInput = {
        workspaceId: ctx.workspaceId,
        ...(req.query.kind ? { kind: req.query.kind } : {}),
        ...(req.query.status ? { status: req.query.status } : {}),
      };
      const [items, total] = await Promise.all([
        db.syncJob.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (req.query.page - 1) * 25, take: 25 }),
        db.syncJob.count({ where }),
      ]);
      return { items, total, page: req.query.page, pageSize: 25 };
    },
  );

  app.post('/integrations/sync-jobs/:id/cancel', { preValidation: can('integrations.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.syncJob.updateMany({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: { in: ['queued', 'running'] } }, data: { status: 'cancelled', finishedAt: new Date() } });
    if (!res.count) throw notFound('Running job');
    return { ok: true };
  });

  // ── Job queue inspection (failed / held / dead-lettered work) ──
  app.get('/jobs', { preValidation: can('integrations.view'), schema: { querystring: z.object({ status: z.enum(['pending', 'processing', 'held', 'failed', 'dead', 'done']).optional(), page: z.coerce.number().int().min(1).default(1) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const where: Prisma.OutboxEventWhereInput = { workspaceId: ctx.workspaceId, ...(req.query.status ? { status: req.query.status } : { status: { not: 'done' } }) };
    const [items, total] = await Promise.all([
      db.outboxEvent.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (req.query.page - 1) * 50, take: 50, select: { id: true, topic: true, status: true, attempts: true, maxAttempts: true, lastError: true, availableAt: true, createdAt: true, processedAt: true } }),
      db.outboxEvent.count({ where }),
    ]);
    return { items, total, page: req.query.page, pageSize: 50 };
  });

  app.post('/jobs/:id/retry', { preValidation: can('integrations.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const res = await db.outboxEvent.updateMany({
      where: { id: req.params.id, workspaceId: ctx.workspaceId, status: { in: ['failed', 'dead', 'held'] } },
      data: { status: 'pending', attempts: 0, availableAt: new Date(), lastError: null, lockedAt: null, lockedBy: null },
    });
    if (!res.count) throw notFound('Retryable job');
    await audit(db, ctx, 'job.retried', 'job', req.params.id);
    return { ok: true };
  });

  app.get('/integrations/ghl/webhooks', { preValidation: can('integrations.view') }, async (req) => {
    const ctx = ctxOf(req);
    return db.webhookEvent.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { receivedAt: 'desc' }, take: 100, select: { id: true, eventType: true, status: true, attempts: true, error: true, receivedAt: true, processedAt: true } });
  });

  app.post('/integrations/ghl/webhooks/:id/reprocess', { preValidation: can('integrations.manage'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const ev = await db.webhookEvent.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!ev) throw notFound('Webhook event');
    await db.$transaction(async (tx) => {
      await tx.webhookEvent.update({ where: { id: ev.id }, data: { status: 'pending', error: null } });
      await enqueue(tx, 'webhook.process', { webhookEventId: ev.id }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'webhook.reprocessed', 'webhook_event', ev.id);
    });
    return { ok: true };
  });
}
