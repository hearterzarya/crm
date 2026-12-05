import { z } from 'zod';
import { LEAD_STATUS, PIPELINE_STAGE, dateRangeQuery, moveOpportunityInput, opportunityInput, opportunityUpdateInput, type PipelineStageKey } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../db.js';
import { type App, type Ctx, can, ctxOf, has } from '../http/context.js';
import { AppError, notFound, versionConflict } from '../lib/errors.js';
import { audit, changes } from '../domain/audit.js';
import { checkEligibility } from '../domain/eligibility.js';
import { enqueue } from '../domain/outbox.js';
import { checkTransition, stageStatus, type StageFacts } from '../domain/pipeline.js';
import { fullName } from '../domain/present.js';
import { visibleCustomer } from './customers.routes.js';

const idParam = z.object({ id: z.uuid() });
const LEAD_STATUSES = new Set<string>(LEAD_STATUS.values);

export async function defaultPipeline(db: Tx, workspaceId: string) {
  const p = await db.pipeline.findFirst({ where: { workspaceId, isDefault: true }, include: { stages: { orderBy: { position: 'asc' } } } });
  if (!p) throw new AppError('unavailable', 'No sales pipeline is configured');
  return p;
}

export async function stageFacts(db: Tx, workspaceId: string, opp: { customerId: string; valueMinor: number | null }): Promise<StageFacts> {
  const [phone, email, appointments, consults] = await Promise.all([
    checkEligibility(db, workspaceId, opp.customerId, { channel: 'phone' }),
    checkEligibility(db, workspaceId, opp.customerId, { channel: 'email' }),
    db.appointment.findMany({ where: { customerId: opp.customerId, status: { not: 'cancelled' } }, select: { status: true } }),
    db.callActivity.count({ where: { customerId: opp.customerId, disposition: 'consultation_completed' } }),
  ]);
  return {
    valueMinor: opp.valueMinor,
    eligible: phone.eligible || email.eligible,
    hasAppointment: appointments.length > 0,
    hasCompletedConsultation: consults > 0 || appointments.some((a) => a.status === 'completed'),
  };
}

const scopeWhere = (ctx: Ctx): Prisma.OpportunityWhereInput => (has(ctx, 'leads.view_all') ? { workspaceId: ctx.workspaceId } : { workspaceId: ctx.workspaceId, assignedToId: ctx.userId });

/** Moves an opportunity after server-side validation; shared by the board, workflows and GHL inbound sync. */
export async function moveOpportunity(
  tx: Tx,
  ctx: Ctx,
  opp: { id: string; customerId: string; leadId: string | null; stageKey: string; valueMinor: number | null; version: number },
  to: PipelineStageKey,
  opts: { lostReason?: string; note?: string; source: 'user' | 'ghl' | 'workflow'; skipRequirements?: boolean },
) {
  const facts = await stageFacts(tx, ctx.workspaceId, opp);
  const check = checkTransition(opp.stageKey as PipelineStageKey, to, facts, { lostReason: opts.lostReason, canReopen: opts.source !== 'user' || has(ctx, 'pipeline.reopen') });
  // Inbound GHL changes reflect what already happened in the system of record; record them, but surface unmet requirements.
  if (!check.allowed && !opts.skipRequirements) throw new AppError('transition_blocked', check.reasons[0] ?? 'Move not allowed', { reasons: check.reasons });
  const status = stageStatus(to);
  const res = await tx.opportunity.updateMany({
    where: { id: opp.id, version: opp.version },
    data: {
      stageKey: to,
      status,
      stageEnteredAt: new Date(),
      closedAt: status === 'open' ? null : new Date(),
      lostReason: to === 'closed_lost' ? opts.lostReason : null,
      version: { increment: 1 },
    },
  });
  if (res.count === 0) throw versionConflict();
  await tx.opportunityStageHistory.create({ data: { opportunityId: opp.id, fromStage: opp.stageKey, toStage: to, actorId: ctx.userId, source: opts.source, note: opts.note ?? (check.allowed ? null : `Unmet: ${check.reasons.join('; ')}`) } });
  if (opp.leadId && LEAD_STATUSES.has(to)) {
    await tx.lead.update({ where: { id: opp.leadId }, data: { status: to as never, closedAt: status === 'open' ? null : new Date(), lostReason: to === 'closed_lost' ? opts.lostReason : undefined, version: { increment: 1 } } });
    await enqueue(tx, 'workflow.trigger', { trigger: 'lead.status_changed', leadId: opp.leadId, from: opp.stageKey, to, depth: 0 }, { workspaceId: ctx.workspaceId });
  }
  if (opts.source !== 'ghl') await enqueue(tx, 'ghl.opportunity.push', { opportunityId: opp.id }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.opportunity.push:${opp.id}` });
  await audit(tx, ctx, 'opportunity.moved', 'opportunity', opp.id, { stageKey: { from: opp.stageKey, to } });
  return check;
}

export async function pipelineRoutes(app: App) {
  const { db } = app.deps;

  app.get('/pipelines', { preValidation: can('pipeline.view') }, async (req) => {
    const ctx = ctxOf(req);
    return db.pipeline.findMany({ where: { workspaceId: ctx.workspaceId }, include: { stages: { orderBy: { position: 'asc' } } } });
  });

  app.get(
    '/opportunities',
    { preValidation: can('pipeline.view'), schema: { querystring: z.object({ assignee: z.union([z.literal('me'), z.uuid()]).optional(), q: z.string().max(80).optional(), status: z.enum(['open', 'won', 'lost', 'all']).default('all') }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const pipeline = await defaultPipeline(db, ctx.workspaceId);
      const where: Prisma.OpportunityWhereInput = { ...scopeWhere(ctx), pipelineId: pipeline.id };
      if (req.query.assignee) where.assignedToId = req.query.assignee === 'me' ? ctx.userId : req.query.assignee;
      if (req.query.status !== 'all') where.status = req.query.status;
      if (req.query.q) where.OR = [{ name: { contains: req.query.q, mode: 'insensitive' } }, { customer: { lastName: { contains: req.query.q, mode: 'insensitive' } } }];
      const opps = await db.opportunity.findMany({
        where,
        orderBy: { stageEnteredAt: 'asc' },
        take: 1000,
        include: {
          customer: { select: { id: true, firstName: true, lastName: true, doNotContact: true } },
          payments: { select: { status: true, amountMinor: true, verificationSource: true } },
        },
      });
      const users = await db.user.findMany({ where: { id: { in: opps.map((o) => o.assignedToId).filter(Boolean) as string[] } }, select: { id: true, name: true } });
      return {
        pipeline,
        items: opps.map((o) => {
          const paid = o.payments.filter((p) => ['paid', 'partially_refunded'].includes(p.status)).reduce((s, p) => s + p.amountMinor, 0);
          return {
            id: o.id,
            name: o.name,
            stageKey: o.stageKey,
            status: o.status,
            valueMinor: o.valueMinor,
            customer: { id: o.customer.id, name: fullName(o.customer), doNotContact: o.customer.doNotContact },
            assignedTo: users.find((u) => u.id === o.assignedToId) ?? null,
            stageEnteredAt: o.stageEnteredAt,
            createdAt: o.createdAt,
            version: o.version,
            leadId: o.leadId,
            paymentStatus: paid > 0 ? (o.valueMinor && paid >= o.valueMinor ? 'paid' : 'partial') : o.payments.some((p) => p.status === 'pending') ? 'pending' : 'none',
            paidMinor: paid,
          };
        }),
      };
    },
  );

  app.post('/opportunities', { preValidation: can('pipeline.edit'), schema: { body: opportunityInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    await visibleCustomer(db, ctx, req.body.customerId);
    const pipeline = await defaultPipeline(db, ctx.workspaceId);
    if (req.body.stageKey !== 'new_inquiry') {
      const facts = await stageFacts(db, ctx.workspaceId, { customerId: req.body.customerId, valueMinor: req.body.valueMinor ?? null });
      const check = checkTransition('new_inquiry', req.body.stageKey, facts, { canReopen: false });
      if (!check.allowed) throw new AppError('transition_blocked', check.reasons[0]!, { reasons: check.reasons });
    }
    const opp = await db.$transaction(async (tx) => {
      const o = await tx.opportunity.create({
        data: {
          workspaceId: ctx.workspaceId,
          customerId: req.body.customerId,
          leadId: req.body.leadId ?? null,
          pipelineId: pipeline.id,
          stageKey: req.body.stageKey,
          status: stageStatus(req.body.stageKey),
          name: req.body.name,
          valueMinor: req.body.valueMinor ?? null,
          assignedToId: req.body.assignedToId ?? ctx.userId,
        },
      });
      await tx.opportunityStageHistory.create({ data: { opportunityId: o.id, toStage: o.stageKey, actorId: ctx.userId } });
      await enqueue(tx, 'ghl.opportunity.push', { opportunityId: o.id }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.opportunity.push:${o.id}` });
      await audit(tx, ctx, 'opportunity.created', 'opportunity', o.id);
      return o;
    });
    return reply.status(201).send(opp);
  });

  app.get('/opportunities/:id', { preValidation: can('pipeline.view'), schema: { params: idParam } }, async (req) => {
    const ctx = ctxOf(req);
    const o = await db.opportunity.findFirst({
      where: { id: req.params.id, ...scopeWhere(ctx) },
      include: { history: { orderBy: { changedAt: 'desc' } }, payments: true, customer: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (!o) throw notFound('Opportunity');
    return { ...o, requirements: await stageFacts(db, ctx.workspaceId, o) };
  });

  app.patch('/opportunities/:id', { preValidation: can('pipeline.edit'), schema: { params: idParam, body: opportunityUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.opportunity.findFirst({ where: { id: req.params.id, ...scopeWhere(ctx) } });
    if (!before) throw notFound('Opportunity');
    const { version, ...patch } = req.body;
    if (patch.assignedToId !== undefined && !has(ctx, 'leads.assign')) throw new AppError('forbidden', 'Only managers can reassign opportunities');
    const res = await db.opportunity.updateMany({ where: { id: before.id, version }, data: { ...patch, version: { increment: 1 } } });
    if (!res.count) throw versionConflict();
    await db.$transaction(async (tx) => {
      await enqueue(tx, 'ghl.opportunity.push', { opportunityId: before.id }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.opportunity.push:${before.id}` });
      await audit(tx, ctx, 'opportunity.updated', 'opportunity', before.id, changes(before, patch));
    });
    return db.opportunity.findUniqueOrThrow({ where: { id: before.id } });
  });

  app.post('/opportunities/:id/move', { preValidation: can('pipeline.edit'), schema: { params: idParam, body: moveOpportunityInput } }, async (req) => {
    const ctx = ctxOf(req);
    const opp = await db.opportunity.findFirst({ where: { id: req.params.id, ...scopeWhere(ctx) } });
    if (!opp) throw notFound('Opportunity');
    if (opp.version !== req.body.version) throw versionConflict();
    await db.$transaction((tx) => moveOpportunity(tx, ctx, opp, req.body.stageKey, { lostReason: req.body.lostReason, note: req.body.note, source: 'user' }));
    return db.opportunity.findUniqueOrThrow({ where: { id: opp.id } });
  });

  /** Stage conversion: of opportunities created in the window, how many ever reached each stage. */
  app.get('/pipelines/analytics', { preValidation: can('pipeline.view'), schema: { querystring: dateRangeQuery } }, async (req) => {
    const ctx = ctxOf(req);
    const from = new Date(req.query.from);
    const to = new Date(req.query.to);
    const reached = await db.$queryRaw<{ stage: string; n: bigint }[]>`
      SELECT h."toStage" AS stage, COUNT(DISTINCT h."opportunityId") AS n
      FROM opportunity_stage_history h JOIN opportunities o ON o.id = h."opportunityId"
      WHERE o."workspaceId" = ${ctx.workspaceId}::uuid AND o."createdAt" >= ${from} AND o."createdAt" < ${to}
      GROUP BY h."toStage"`;
    const lost = await db.opportunity.groupBy({
      by: ['lostReason'],
      where: { workspaceId: ctx.workspaceId, status: 'lost', closedAt: { gte: from, lt: to } },
      _count: { _all: true },
    });
    const counts = Object.fromEntries(reached.map((r) => [r.stage, Number(r.n)]));
    const cohort = await db.opportunity.count({ where: { workspaceId: ctx.workspaceId, createdAt: { gte: from, lt: to } } });
    return {
      cohort,
      stages: PIPELINE_STAGE.values.map((key) => ({ key, reached: counts[key] ?? 0, rate: cohort ? (counts[key] ?? 0) / cohort : null })),
      lostReasons: lost.map((l) => ({ reason: l.lostReason ?? 'Not recorded', count: l._count._all })).sort((a, b) => b.count - a.count),
    };
  });
}
