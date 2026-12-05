import { z } from 'zod';
import { workflowDefinition, workflowInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf } from '../http/context.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { evaluateConditions, loadContext, runActions, type TriggerPayload } from '../domain/workflows.js';

const idParam = z.object({ id: z.uuid() });

export async function workflowRoutes(app: App) {
  const { db } = app.deps;

  app.get('/workflows', { preValidation: can('workflows.view') }, async (req) => {
    const ctx = ctxOf(req);
    const since = new Date(Date.now() - 7 * 864e5);
    const [workflows, stats] = await Promise.all([
      db.workflow.findMany({ where: { workspaceId: ctx.workspaceId }, orderBy: { createdAt: 'desc' } }),
      db.workflowExecution.groupBy({ by: ['workflowId', 'status'], where: { workspaceId: ctx.workspaceId, startedAt: { gte: since }, isTest: false }, _count: { _all: true } }),
    ]);
    return workflows.map((w) => ({ ...w, last7d: Object.fromEntries(stats.filter((s) => s.workflowId === w.id).map((s) => [s.status, s._count._all])) }));
  });

  app.post('/workflows', { preValidation: can('workflows.edit'), schema: { body: workflowInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const wf = await db.$transaction(async (tx) => {
      const w = await tx.workflow.create({ data: { workspaceId: ctx.workspaceId, name: req.body.name, trigger: req.body.trigger, createdById: ctx.userId } });
      await tx.workflowVersion.create({ data: { workflowId: w.id, version: 1, definition: req.body.definition as Prisma.InputJsonObject, createdById: ctx.userId } });
      await audit(tx, ctx, 'workflow.created', 'workflow', w.id);
      return w;
    });
    return reply.status(201).send(wf);
  });

  app.get('/workflows/:id', { preValidation: can('workflows.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const wf = await db.workflow.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { versions: { orderBy: { version: 'desc' } } } });
    if (!wf) throw notFound('Workflow');
    const executions = await db.workflowExecution.findMany({ where: { workflowId: wf.id }, orderBy: { startedAt: 'desc' }, take: 50 });
    return { ...wf, executions };
  });

  /** Saving creates a new draft version; the published version keeps running until the draft is published. */
  app.put('/workflows/:id', { preValidation: can('workflows.edit'), schema: { params: idParam, body: workflowInput } }, async (req) => {
    const ctx = ctxOf(req);
    const wf = await db.workflow.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
    if (!wf) throw notFound('Workflow');
    if (wf.trigger !== req.body.trigger && wf.status === 'active') throw new AppError('bad_request', 'Pause the workflow before changing its trigger');
    const version = (wf.versions[0]?.version ?? 0) + 1;
    await db.$transaction(async (tx) => {
      await tx.workflow.update({ where: { id: wf.id }, data: { name: req.body.name, trigger: req.body.trigger } });
      await tx.workflowVersion.create({ data: { workflowId: wf.id, version, definition: req.body.definition as Prisma.InputJsonObject, createdById: ctx.userId } });
      await audit(tx, ctx, 'workflow.version_saved', 'workflow', wf.id, { version: { from: version - 1, to: version } });
    });
    return { version };
  });

  app.post('/workflows/:id/publish', { preValidation: can('workflows.edit'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const wf = await db.workflow.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
    const latest = wf?.versions[0];
    if (!wf || !latest) throw notFound('Workflow');
    workflowDefinition.parse(latest.definition);
    await db.$transaction([
      db.workflowVersion.update({ where: { id: latest.id }, data: { publishedAt: new Date() } }),
      db.workflow.update({ where: { id: wf.id }, data: { publishedVersionId: latest.id, status: 'active' } }),
    ]);
    await audit(db, ctx, 'workflow.published', 'workflow', wf.id, { version: { from: null, to: latest.version } });
    return { ok: true, version: latest.version };
  });

  app.post('/workflows/:id/status', { preValidation: can('workflows.edit'), schema: { params: idParam, body: z.object({ status: z.enum(['active', 'paused']) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const wf = await db.workflow.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!wf) throw notFound('Workflow');
    if (req.body.status === 'active' && !wf.publishedVersionId) throw new AppError('bad_request', 'Publish the workflow first');
    await db.workflow.update({ where: { id: wf.id }, data: { status: req.body.status } });
    await audit(db, ctx, `workflow.${req.body.status === 'active' ? 'resumed' : 'paused'}`, 'workflow', wf.id);
    return { ok: true };
  });

  /** Test mode: evaluates the latest version against a real record without changing anything. */
  app.post('/workflows/:id/test', { preValidation: can('workflows.edit'), schema: { params: idParam, body: z.object({ leadId: z.uuid().optional(), customerId: z.uuid().optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const wf = await db.workflow.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
    const version = wf?.versions[0];
    if (!wf || !version) throw notFound('Workflow');
    const def = workflowDefinition.parse(version.definition);
    const payload = { trigger: wf.trigger, depth: 0, leadId: req.body.leadId, customerId: req.body.customerId } as TriggerPayload;
    const { ctx: context, leadId, customerId } = await loadContext(db, ctx.workspaceId, payload);
    const cond = evaluateConditions(def, context);
    const actions = cond.met ? await runActions(db, ctx.workspaceId, def, { leadId, customerId }, 0, true) : [];
    await db.workflowExecution.create({
      data: { workspaceId: ctx.workspaceId, workflowId: wf.id, versionId: version.id, eventKey: `test:${Date.now()}:${ctx.userId}`, status: 'test', isTest: true, context: context as Prisma.InputJsonObject, log: [...cond.log, ...actions] as Prisma.InputJsonArray, finishedAt: new Date() },
    });
    return { conditionsMet: cond.met, context, log: [...cond.log, ...actions] };
  });

  app.post('/workflow-executions/:id/retry', { preValidation: can('workflows.edit'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const ex = await db.workflowExecution.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, status: 'failed' } });
    if (!ex) throw notFound('Failed execution');
    const wf = await db.workflow.findUniqueOrThrow({ where: { id: ex.workflowId } });
    // Re-run only this workflow, against its current published version, with a fresh event key; the failure stays in history.
    const original = await db.outboxEvent.findFirst({ where: { id: ex.eventKey, workspaceId: ctx.workspaceId } });
    if (!original) throw new AppError('bad_request', 'The original trigger event is no longer available');
    await enqueue(db, 'workflow.trigger', { ...(original.payload as Prisma.InputJsonObject), onlyWorkflowId: wf.id, retryOf: ex.id }, { workspaceId: ctx.workspaceId });
    await audit(db, ctx, 'workflow.execution_retried', 'workflow', wf.id);
    return { ok: true };
  });
}
