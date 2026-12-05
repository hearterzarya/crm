import { z } from 'zod';
import { CALL_DISPOSITION, TASK_STATUS, TASK_TYPE, appointmentInput, appointmentUpdateInput, callLogInput, dateRangeQuery, listQuery, taskInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import { type App, type Ctx, can, ctxOf, has } from '../http/context.js';
import { AppError, notFound, versionConflict } from '../lib/errors.js';
import { pageArgs } from '../lib/pagination.js';
import { audit, changes } from '../domain/audit.js';
import { optOut } from '../domain/customers.js';
import { checkEligibility } from '../domain/eligibility.js';
import { enqueue } from '../domain/outbox.js';
import { rescoreLead } from '../domain/scoring.js';
import { fullName } from '../domain/present.js';
import { visibleCustomer } from './customers.routes.js';
import type { Tx } from '../db.js';

const idParam = z.object({ id: z.uuid() });
const ANSWERED = new Set(['answered', 'callback_requested', 'consultation_completed', 'not_interested', 'appointment_booked', 'sale_completed']);
const PRE_CONTACT = new Set(['new_inquiry', 'pending_verification', 'qualified', 'callback_requested', 'follow_up_requested']);

async function notifyManagers(db: Tx, workspaceId: string, title: string, body: string, link: string) {
  const managers = await db.user.findMany({
    where: { workspaceId, status: 'active', roles: { some: { role: { permissions: { some: { permissionKey: 'leads.assign' } } } } } },
    select: { id: true },
  });
  if (managers.length) await db.notification.createMany({ data: managers.map((m) => ({ workspaceId, userId: m.id, type: 'compliance', title, body, link })) });
}

async function ghlContactLink(db: Tx, ctx: Ctx, customerId: string) {
  const conn = await db.integrationConnection.findUnique({ where: { workspaceId_provider: { workspaceId: ctx.workspaceId, provider: 'ghl' } } });
  if (!conn?.locationId) return null;
  const mapping = await db.integrationMapping.findFirst({ where: { connectionId: conn.id, entityType: 'customer', localId: customerId } });
  if (!mapping) return null;
  const template = (conn.settings as { contactUrlTemplate?: string }).contactUrlTemplate ?? 'https://app.gohighlevel.com/v2/location/{locationId}/contacts/detail/{contactId}';
  return template.replace('{locationId}', conn.locationId).replace('{contactId}', mapping.remoteId);
}

export async function operationsRoutes(app: App) {
  const { db } = app.deps;

  // ───────── Calls ─────────
  app.get(
    '/calls',
    {
      preValidation: can('calls.view'),
      schema: { querystring: listQuery.extend({ from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(), agentId: z.uuid().optional(), disposition: z.enum(CALL_DISPOSITION.values).optional() }) },
    },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.CallActivityWhereInput = { workspaceId: ctx.workspaceId };
      if (!has(ctx, 'leads.view_all')) where.agentId = ctx.userId;
      else if (q.agentId) where.agentId = q.agentId;
      if (q.disposition) where.disposition = q.disposition;
      if (q.from || q.to) where.startedAt = { gte: q.from ? new Date(q.from) : undefined, lt: q.to ? new Date(q.to) : undefined };
      const [items, total] = await Promise.all([
        db.callActivity.findMany({ where, orderBy: { startedAt: 'desc' }, ...pageArgs(q), include: { customer: { select: { id: true, firstName: true, lastName: true } } } }),
        db.callActivity.count({ where }),
      ]);
      const agents = await db.user.findMany({ where: { id: { in: items.map((i) => i.agentId).filter(Boolean) as string[] } }, select: { id: true, name: true } });
      return { items: items.map((c) => ({ ...c, customerName: fullName(c.customer), agent: agents.find((a) => a.id === c.agentId) ?? null })), total, page: q.page, pageSize: q.pageSize };
    },
  );

  /** The callback queue: open callback tasks with a live eligibility verdict for calling right now. */
  app.get('/calls/queue', { preValidation: can('calls.log') }, async (req) => {
    const ctx = ctxOf(req);
    const where: Prisma.TaskWhereInput = { workspaceId: ctx.workspaceId, type: 'callback', status: { in: ['open', 'in_progress'] } };
    if (!has(ctx, 'leads.view_all')) where.assigneeId = ctx.userId;
    const tasks = await db.task.findMany({ where, orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }], take: 200, include: { customer: true } });
    const now = new Date();
    const users = await db.user.findMany({ where: { id: { in: tasks.map((t) => t.assigneeId).filter(Boolean) as string[] } }, select: { id: true, name: true } });
    return Promise.all(
      tasks.map(async (t) => {
        const eligibility = t.customerId ? await checkEligibility(db, ctx.workspaceId, t.customerId, { channel: 'phone', at: now }) : null;
        return {
          taskId: t.id,
          title: t.title,
          dueAt: t.dueAt,
          priority: t.priority,
          leadId: t.leadId,
          assignee: users.find((u) => u.id === t.assigneeId) ?? null,
          customer: t.customer ? { id: t.customer.id, name: fullName(t.customer), timezone: t.customer.timezone, state: t.customer.state } : null,
          canCallNow: eligibility?.eligible ?? false,
          blockers: eligibility?.checks.filter((c) => !c.ok).map((c) => c.message) ?? ['No customer linked'],
        };
      }),
    );
  });

  /** Pre-call gate used by the "Call" action. GoHighLevel places the call; we only hand off when every check passes. */
  app.post('/calls/check', { preValidation: can('calls.log'), schema: { body: z.object({ customerId: z.uuid(), leadId: z.uuid().optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const customer = await visibleCustomer(db, ctx, req.body.customerId);
    const lead = req.body.leadId ? await db.lead.findFirst({ where: { id: req.body.leadId, customerId: customer.id } }) : null;
    const eligibility = await checkEligibility(db, ctx.workspaceId, customer.id, { channel: 'phone', at: new Date(), service: lead?.requestedService });
    const link = eligibility.eligible ? await ghlContactLink(db, ctx, customer.id) : null;
    const phone = eligibility.eligible && has(ctx, 'customers.view_pii') ? (await db.customerContactMethod.findFirst({ where: { customerId: customer.id, type: 'phone' }, orderBy: { isPrimary: 'desc' } }))?.value : null;
    await audit(db, ctx, eligibility.eligible ? 'call.check_passed' : 'call.check_blocked', 'customer', customer.id);
    return { ...eligibility, ghlContactUrl: link, phone: phone ?? null };
  });

  app.post('/calls', { preValidation: can('calls.log'), schema: { body: callLogInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const body = req.body;
    await visibleCustomer(db, ctx, body.customerId);
    const startedAt = new Date(body.startedAt);
    if (startedAt.getTime() > Date.now() + 5 * 60_000) throw new AppError('validation_failed', 'A call cannot start in the future');
    const call = await db.$transaction(async (tx) => {
      const lead = body.leadId ? await tx.lead.findFirst({ where: { id: body.leadId, customerId: body.customerId } }) : null;
      if (body.leadId && !lead) throw notFound('Lead');
      if (body.direction === 'outbound') {
        const e = await checkEligibility(tx, ctx.workspaceId, body.customerId, { channel: 'phone', at: startedAt });
        if (!e.eligible) {
          // The call happened; record it truthfully, but flag it for compliance review.
          await audit(tx, ctx, 'call.logged_while_ineligible', 'customer', body.customerId, { reasons: { from: null, to: e.checks.filter((c) => !c.ok).map((c) => c.code) } });
          await notifyManagers(tx, ctx.workspaceId, 'Outbound call logged without eligibility', e.checks.filter((c) => !c.ok).map((c) => c.message).join('; '), `/customers/${body.customerId}`);
        }
      }
      const created = await tx.callActivity.create({
        data: { workspaceId: ctx.workspaceId, customerId: body.customerId, leadId: body.leadId ?? null, agentId: ctx.userId, direction: body.direction, disposition: body.disposition, startedAt, durationSec: body.durationSec ?? null, notes: body.notes },
      });
      if (lead) {
        const status = ANSWERED.has(body.disposition) && PRE_CONTACT.has(lead.status) ? 'contacted' : undefined;
        await tx.lead.update({ where: { id: lead.id }, data: { lastInteractionAt: startedAt, status, version: { increment: 1 } } });
        await tx.task.updateMany({ where: { leadId: lead.id, type: 'callback', status: { in: ['open', 'in_progress'] }, assigneeId: ctx.userId }, data: { status: 'done', completedAt: new Date(), completedById: ctx.userId } });
      }
      if (body.disposition === 'callback_requested' && body.callbackAt) {
        await tx.task.create({
          data: { workspaceId: ctx.workspaceId, title: 'Requested callback', type: 'callback', priority: 'high', dueAt: new Date(body.callbackAt), assigneeId: ctx.userId, customerId: body.customerId, leadId: body.leadId ?? null, createdById: ctx.userId },
        });
        if (lead) await tx.lead.update({ where: { id: lead.id }, data: { callbackRequested: true, preferredCallbackAt: new Date(body.callbackAt), nextActionAt: new Date(body.callbackAt) } });
      }
      if (body.disposition === 'do_not_contact') await optOut(tx, ctx, body.customerId, 'dnc_request', 'Requested during call', 'customer_request');
      if (body.disposition === 'invalid_number') {
        const phones = await tx.customerContactMethod.findMany({ where: { customerId: body.customerId, type: 'phone', isPrimary: true } });
        for (const p of phones) {
          await tx.suppressionRecord.create({ data: { workspaceId: ctx.workspaceId, scope: 'phone', value: p.value, customerId: body.customerId, reason: 'invalid_contact', source: 'agent', createdById: ctx.userId } });
        }
      }
      if (lead) await rescoreLead(tx, ctx.workspaceId, lead.id, 'call_logged');
      await audit(tx, ctx, 'call.logged', 'call', created.id, { disposition: { from: null, to: body.disposition } });
      return created;
    });
    return reply.status(201).send(call);
  });

  // ───────── Appointments ─────────
  app.get('/appointments', { preValidation: can('appointments.view'), schema: { querystring: dateRangeQuery.extend({ agentId: z.uuid().optional() }) } }, async (req) => {
    const ctx = ctxOf(req);
    const where: Prisma.AppointmentWhereInput = { workspaceId: ctx.workspaceId, startsAt: { lt: new Date(req.query.to) }, endsAt: { gt: new Date(req.query.from) } };
    if (!has(ctx, 'leads.view_all') && !has(ctx, 'tickets.edit')) where.agentId = ctx.userId!;
    else if (req.query.agentId) where.agentId = req.query.agentId;
    const items = await db.appointment.findMany({ where, orderBy: { startsAt: 'asc' }, take: 1000, include: { customer: { select: { id: true, firstName: true, lastName: true } } } });
    const agents = await db.user.findMany({ where: { id: { in: [...new Set(items.map((i) => i.agentId))] } }, select: { id: true, name: true } });
    return items.map((a) => ({ ...a, customerName: fullName(a.customer), agent: agents.find((g) => g.id === a.agentId) ?? null }));
  });

  app.post('/appointments', { preValidation: can('appointments.edit'), schema: { body: appointmentInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const b = req.body;
    await visibleCustomer(db, ctx, b.customerId);
    const agent = await db.user.findFirst({ where: { id: b.agentId, workspaceId: ctx.workspaceId, status: 'active' } });
    if (!agent) throw notFound('Agent');
    const startsAt = new Date(b.startsAt);
    if (startsAt.getTime() < Date.now() - 60_000) throw new AppError('validation_failed', 'Choose a time in the future');
    const endsAt = new Date(startsAt.getTime() + b.durationMinutes * 60_000);
    const appt = await db.$transaction(async (tx) => {
      const clash = await tx.appointment.findFirst({ where: { customerId: b.customerId, status: { in: ['scheduled', 'confirmed'] }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt } } });
      if (clash) throw new AppError('conflict', 'This customer already has an appointment at that time');
      const a = await tx.appointment.create({
        data: { workspaceId: ctx.workspaceId, customerId: b.customerId, leadId: b.leadId ?? null, agentId: b.agentId, title: b.title, startsAt, endsAt, timezone: b.timezone, notes: b.notes, createdById: ctx.userId },
      });
      if (b.leadId) {
        await tx.lead.updateMany({ where: { id: b.leadId, customerId: b.customerId, status: { in: [...PRE_CONTACT, 'contacted'] as never } }, data: { status: 'appointment_scheduled', nextActionAt: startsAt } });
        await rescoreLead(tx, ctx.workspaceId, b.leadId, 'appointment_booked');
      }
      await enqueue(tx, 'workflow.trigger', { trigger: 'appointment.scheduled', appointmentId: a.id, leadId: b.leadId ?? null, depth: 0 }, { workspaceId: ctx.workspaceId });
      await audit(tx, ctx, 'appointment.created', 'appointment', a.id, { startsAt: { from: null, to: startsAt.toISOString() }, timezone: { from: null, to: b.timezone } });
      return a;
    });
    return reply.status(201).send(appt);
  });

  app.patch('/appointments/:id', { preValidation: can('appointments.edit'), schema: { params: idParam, body: appointmentUpdateInput } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.appointment.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, ...(has(ctx, 'leads.view_all') ? {} : { agentId: ctx.userId! }) } });
    if (!before) throw notFound('Appointment');
    const { version, durationMinutes, startsAt: s, ...rest } = req.body;
    const startsAt = s ? new Date(s) : before.startsAt;
    const endsAt = new Date(startsAt.getTime() + (durationMinutes ?? (before.endsAt.getTime() - before.startsAt.getTime()) / 60_000) * 60_000);
    return db.$transaction(async (tx) => {
      const res = await tx.appointment.updateMany({ where: { id: before.id, version }, data: { ...rest, startsAt, endsAt, version: { increment: 1 } } });
      if (!res.count) throw versionConflict();
      if (rest.status === 'completed' && before.status !== 'completed') {
        await enqueue(tx, 'workflow.trigger', { trigger: 'appointment.completed', appointmentId: before.id, leadId: before.leadId, depth: 0 }, { workspaceId: ctx.workspaceId });
        if (before.leadId) await tx.lead.updateMany({ where: { id: before.leadId, status: 'appointment_scheduled' }, data: { status: 'consultation_completed' } });
      }
      if (before.leadId) await rescoreLead(tx, ctx.workspaceId, before.leadId, 'appointment_changed');
      await audit(tx, ctx, 'appointment.updated', 'appointment', before.id, changes(before, { ...rest, startsAt, endsAt }));
      return tx.appointment.findUniqueOrThrow({ where: { id: before.id } });
    });
  });

  // ───────── Tasks ─────────
  app.get(
    '/tasks',
    {
      preValidation: can('tasks.view'),
      schema: { querystring: listQuery.extend({ status: z.enum([...TASK_STATUS.values, 'active']).default('active'), type: z.enum(TASK_TYPE.values).optional(), assignee: z.union([z.literal('me'), z.literal('unassigned'), z.uuid()]).optional(), due: z.enum(['overdue', 'today', 'upcoming']).optional(), customerId: z.uuid().optional() }) },
    },
    async (req) => {
      const ctx = ctxOf(req);
      const q = req.query;
      const where: Prisma.TaskWhereInput = { workspaceId: ctx.workspaceId, status: q.status === 'active' ? { in: ['open', 'in_progress'] } : q.status };
      if (!has(ctx, 'leads.view_all')) where.assigneeId = ctx.userId;
      else if (q.assignee === 'me') where.assigneeId = ctx.userId;
      else if (q.assignee === 'unassigned') where.assigneeId = null;
      else if (q.assignee) where.assigneeId = q.assignee;
      if (q.type) where.type = q.type;
      if (q.customerId) where.customerId = q.customerId;
      const now = new Date();
      const endOfDay = new Date(now.getTime() + 24 * 3600_000);
      if (q.due === 'overdue') where.dueAt = { lt: now };
      if (q.due === 'today') where.dueAt = { gte: now, lt: endOfDay };
      if (q.due === 'upcoming') where.dueAt = { gte: endOfDay };
      const [items, total] = await Promise.all([
        db.task.findMany({ where, orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }], ...pageArgs(q), include: { customer: { select: { id: true, firstName: true, lastName: true } } } }),
        db.task.count({ where }),
      ]);
      const users = await db.user.findMany({ where: { id: { in: items.map((t) => t.assigneeId).filter(Boolean) as string[] } }, select: { id: true, name: true } });
      return { items: items.map((t) => ({ ...t, customerName: t.customer ? fullName(t.customer) : null, assignee: users.find((u) => u.id === t.assigneeId) ?? null })), total, page: q.page, pageSize: q.pageSize };
    },
  );

  app.post('/tasks', { preValidation: can('tasks.edit'), schema: { body: taskInput } }, async (req, reply) => {
    const ctx = ctxOf(req);
    const b = req.body;
    if (b.customerId) await visibleCustomer(db, ctx, b.customerId);
    if (b.assigneeId && b.assigneeId !== ctx.userId && !has(ctx, 'leads.assign')) throw new AppError('forbidden', 'Only managers can assign tasks to others');
    if (b.type === 'callback') {
      if (!b.customerId) throw new AppError('validation_failed', 'A callback task needs a customer');
      const e = await checkEligibility(db, ctx.workspaceId, b.customerId, { channel: 'phone' });
      if (!e.eligible) throw new AppError('not_eligible', 'This customer cannot be scheduled for a callback', { checks: e.checks });
    }
    const task = await db.task.create({
      data: { ...b, workspaceId: ctx.workspaceId, dueAt: b.dueAt ? new Date(b.dueAt) : null, remindAt: b.remindAt ? new Date(b.remindAt) : null, assigneeId: b.assigneeId ?? ctx.userId, createdById: ctx.userId },
    });
    if (task.assigneeId && task.assigneeId !== ctx.userId) {
      await db.notification.create({ data: { workspaceId: ctx.workspaceId, userId: task.assigneeId, type: 'task.assigned', title: `Task assigned: ${task.title}`, link: '/tasks' } });
    }
    await audit(db, ctx, 'task.created', 'task', task.id);
    return reply.status(201).send(task);
  });

  app.patch('/tasks/:id', { preValidation: can('tasks.edit'), schema: { params: idParam, body: taskInput.partial() } }, async (req) => {
    const ctx = ctxOf(req);
    const before = await db.task.findFirst({ where: { id: req.params.id, workspaceId: ctx.workspaceId, ...(has(ctx, 'leads.view_all') ? {} : { assigneeId: ctx.userId }) } });
    if (!before) throw notFound('Task');
    const b = req.body;
    if (b.assigneeId !== undefined && b.assigneeId !== before.assigneeId && !has(ctx, 'leads.assign')) throw new AppError('forbidden', 'Only managers can reassign tasks');
    const done = b.status === 'done' && before.status !== 'done';
    const task = await db.task.update({
      where: { id: before.id },
      data: {
        ...b,
        dueAt: b.dueAt === undefined ? undefined : b.dueAt && new Date(b.dueAt),
        remindAt: b.remindAt === undefined ? undefined : b.remindAt && new Date(b.remindAt),
        remindedAt: b.remindAt !== undefined ? null : undefined,
        completedAt: done ? new Date() : b.status && b.status !== 'done' ? null : undefined,
        completedById: done ? ctx.userId : b.status && b.status !== 'done' ? null : undefined,
      },
    });
    await audit(db, ctx, 'task.updated', 'task', task.id, changes(before, b));
    return task;
  });

  // Exposed for the appointment form: agents and their existing bookings.
  app.get('/agents', { preValidation: can('appointments.view', 'leads.assign', 'tasks.edit', 'tickets.edit') }, async (req) => {
    const ctx = ctxOf(req);
    const users = await db.user.findMany({ where: { workspaceId: ctx.workspaceId, status: 'active' }, select: { id: true, name: true, roles: { select: { role: { select: { key: true } } } } }, orderBy: { name: 'asc' } });
    return users.map((u) => ({ id: u.id, name: u.name, roles: u.roles.map((r) => r.role.key) }));
  });

}
