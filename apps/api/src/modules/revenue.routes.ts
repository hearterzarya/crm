import { z } from 'zod';
import { MEMBERSHIP_STATUS, PAYMENT_STATUS, listQuery, membershipInput, membershipUpdateInput, paymentInput, refundInput, servicePlanInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, can, ctxOf } from '../http/context.js';
import { AppError, notFound } from '../lib/errors.js';
import { pageArgs } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { enqueue } from '../domain/outbox.js';
import { fullName } from '../domain/present.js';

const idParam = z.object({ id: z.uuid() });

/** Refund state is derived from the refund rows, never typed in. */
export function refundStatus(amountMinor: number, refunds: { amountMinor: number; kind: string }[]) {
  const refunded = refunds.reduce((s, r) => s + r.amountMinor, 0);
  if (refunds.some((r) => r.kind === 'chargeback')) return 'disputed';
  if (refunded >= amountMinor) return 'refunded';
  return refunded > 0 ? 'partially_refunded' : null;
}

export async function revenueRoutes(app: App) {
  const { db } = app.deps;

  // ───────── Service plans (approved pricing) ─────────
  app.get('/service-plans', { preValidation: can('payments.view', 'memberships.view') }, async (req) => {
    return db.servicePlan.findMany({ where: { workspaceId: ctxOf(req).workspaceId }, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
  });

  app.post('/service-plans', { preValidation: can('memberships.edit'), schema: { body: servicePlanInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    if (req.body.kind === 'membership' && req.body.billingInterval === 'one_time') throw new AppError('validation_failed', 'A membership needs a monthly or annual billing interval');
    const plan = await db.servicePlan.create({ data: { ...req.body, workspaceId: ctx.workspaceId, approvedById: ctx.userId } });
    await audit(db, ctx, 'service_plan.created', 'service_plan', plan.id, { priceMinor: { from: null, to: plan.priceMinor } });
    return reply.status(201).send(plan);
  });

  app.patch('/service-plans/:id', { preValidation: can('memberships.edit'), schema: { params: idParam, body: servicePlanInput.partial() } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.servicePlan.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!before) throw notFound('Service plan');
    const plan = await db.servicePlan.update({ where: { id: before.id }, data: { ...req.body, approvedById: ctx.userId } });
    await audit(db, ctx, 'service_plan.updated', 'service_plan', plan.id, changes(before, req.body));
    return plan;
  });

  // ───────── Payments ─────────
  app.get(
    '/payments',
    { preValidation: can('payments.view'), schema: { querystring: listQuery.extend({ status: z.enum(PAYMENT_STATUS.values).optional(), customerId: z.uuid().optional(), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }) } },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.PaymentWhereInput = { workspaceId: ctx.workspaceId };
      if (q.status) where.status = q.status;
      if (q.customerId) where.customerId = q.customerId;
      if (q.from || q.to) where.createdAt = { gte: q.from ? new Date(q.from) : undefined, lt: q.to ? new Date(q.to) : undefined };
      const [items, total] = await Promise.all([
        db.payment.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q), include: { refunds: true, customer: { select: { id: true, firstName: true, lastName: true } } } }),
        db.payment.count({ where }),
      ]);
      return { items: items.map((p) => ({ ...p, customerName: fullName(p.customer) })), total, page: q.page, pageSize: q.pageSize };
    },
  );

  /** Records a payment that has been verified against the processor or GHL. Unverified claims are not accepted. */
  app.post('/payments', { preValidation: can('payments.edit'), schema: { body: paymentInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const b = req.body;
    const customer = await db.customer.findFirst({ where: { id: b.customerId, workspaceId: ctx.workspaceId } });
    if (!customer) throw notFound('Customer');
    if (b.opportunityId && !(await db.opportunity.findFirst({ where: { id: b.opportunityId, customerId: b.customerId } }))) throw notFound('Opportunity');
    if (b.status === 'paid' && !b.paidAt) throw new AppError('validation_failed', 'A paid payment needs the payment date');
    const payment = await db.$transaction(async (tx) => {
      const p = await tx.payment.create({
        data: { ...b, workspaceId: ctx.workspaceId, paidAt: b.paidAt ? new Date(b.paidAt) : null, verifiedById: ctx.userId },
      });
      if (p.status === 'paid') await enqueue(tx, 'workflow.trigger', { trigger: 'payment.verified', paymentId: p.id, depth: 0 }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'payment.recorded', 'payment', p.id, { amountMinor: { from: null, to: p.amountMinor }, status: { from: null, to: p.status }, verificationSource: { from: null, to: p.verificationSource } });
      return p;
    });
    return reply.status(201).send(payment);
  });

  app.post('/payments/:id/status', { preValidation: can('payments.edit'), schema: { params: idParam, body: z.object({ status: z.enum(['pending', 'authorized', 'paid', 'failed']), paidAt: z.iso.datetime({ offset: true }).optional(), note: z.string().min(5).max(1000) }) } }, async (req) => {
    const ctx = ctxOf(req);
    const p = await db.payment.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { refunds: true } });
    if (!p) throw notFound('Payment');
    if (p.refunds.length) throw new AppError('bad_request', 'A payment with refunds or disputes cannot change status');
    if (req.body.status === 'paid' && !req.body.paidAt && !p.paidAt) throw new AppError('validation_failed', 'Give the payment date');
    await db.$transaction(async (tx) => {
      await tx.payment.update({ where: { id: p.id }, data: { status: req.body.status, paidAt: req.body.paidAt ? new Date(req.body.paidAt) : undefined, verificationNote: `${p.verificationNote}\n${new Date().toISOString()}: ${req.body.note}`.trim(), verifiedById: ctx.userId } });
      if (req.body.status === 'paid' && p.status !== 'paid') await enqueue(tx, 'workflow.trigger', { trigger: 'payment.verified', paymentId: p.id, depth: 0 }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'payment.status_changed', 'payment', p.id, { status: { from: p.status, to: req.body.status } });
    });
    return { ok: true };
  });

  app.post('/payments/:id/refunds', { preValidation: can('payments.edit'), schema: { params: idParam, body: refundInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const refund = await db.$transaction(async (tx) => {
      const p = await tx.payment.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId }, include: { refunds: true } });
      if (!p) throw notFound('Payment');
      if (!['paid', 'partially_refunded', 'disputed'].includes(p.status)) throw new AppError('bad_request', 'Only collected payments can be refunded or disputed');
      const already = p.refunds.reduce((s, r) => s + r.amountMinor, 0);
      if (already + req.body.amountMinor > p.amountMinor) throw new AppError('validation_failed', 'Refunds cannot exceed the amount collected');
      const r = await tx.refund.create({ data: { ...req.body, workspaceId: ctx.workspaceId, paymentId: p.id, occurredAt: new Date(req.body.occurredAt), createdById: ctx.userId } });
      const status = refundStatus(p.amountMinor, [...p.refunds, r]) ?? p.status;
      await tx.payment.update({ where: { id: p.id }, data: { status } });
      await audit(tx, ctx, `payment.${req.body.kind}`, 'payment', p.id, { amountMinor: { from: null, to: r.amountMinor }, status: { from: p.status, to: status } });
      return r;
    });
    return reply.status(201).send(refund);
  });

  // ───────── Memberships ─────────
  app.get('/memberships', { preValidation: can('memberships.view'), schema: { querystring: listQuery.extend({ status: z.enum(MEMBERSHIP_STATUS.values).optional(), renewing: z.enum(['30d']).optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const q = req.query;
    const where: Prisma.MembershipWhereInput = { workspaceId: ctx.workspaceId };
    if (q.status) where.status = q.status;
    if (q.renewing) where.renewsAt = { gte: new Date(), lt: new Date(Date.now() + 30 * 864e5) };
    const [items, total] = await Promise.all([
      db.membership.findMany({ where, orderBy: { renewsAt: { sort: 'asc', nulls: 'last' } }, ...pageArgs(q), include: { plan: true, customer: { select: { id: true, firstName: true, lastName: true } } } }),
      db.membership.count({ where }),
    ]);
    return { items: items.map((m) => ({ ...m, customerName: fullName(m.customer) })), total, page: q.page, pageSize: q.pageSize };
  });

  app.post('/memberships', { preValidation: can('memberships.edit'), schema: { body: membershipInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const b = req.body;
    const [customer, plan] = await Promise.all([
      db.customer.findFirst({ where: { id: b.customerId, workspaceId: ctx.workspaceId } }),
      db.servicePlan.findFirst({ where: { id: b.planId, workspaceId: ctx.workspaceId, kind: 'membership' } }),
    ]);
    if (!customer) throw notFound('Customer');
    if (!plan) throw notFound('Membership plan');
    const m = await db.membership.create({
      data: { ...b, workspaceId: ctx.workspaceId, startsAt: new Date(b.startsAt), renewsAt: b.renewsAt ? new Date(b.renewsAt) : null, expiresAt: b.expiresAt ? new Date(b.expiresAt) : null },
    });
    await audit(db, ctx, 'membership.created', 'membership', m.id);
    return reply.status(201).send(m);
  });

  app.patch('/memberships/:id', { preValidation: can('memberships.edit'), schema: { params: idParam, body: membershipUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.membership.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId } });
    if (!before) throw notFound('Membership');
    const b = req.body;
    const m = await db.membership.update({
      where: { id: before.id },
      data: {
        ...b,
        renewsAt: b.renewsAt === undefined ? undefined : b.renewsAt && new Date(b.renewsAt),
        expiresAt: b.expiresAt === undefined ? undefined : b.expiresAt && new Date(b.expiresAt),
        cancelledAt: b.status === 'cancelled' && before.status !== 'cancelled' ? new Date() : undefined,
      },
    });
    await audit(db, ctx, 'membership.updated', 'membership', m.id, changes(before, b));
    return m;
  });
}
