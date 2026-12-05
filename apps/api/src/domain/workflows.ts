import { LEAD_STATUS, withinLocalWindow, workflowDefinition, type WorkflowTrigger } from '@everthere/shared';
import type { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import type { Deps } from '../http/context.js';
import { systemCtx } from '../http/context.js';
import type { Tx } from '../db.js';
import { audit } from './audit.js';
import { checkEligibility } from './eligibility.js';
import { enqueue } from './outbox.js';
import { getBusinessSettings } from './settings.js';

/**
 * Automation runs only internal actions (assignment, tasks, statuses, tags, notifications, GHL data sync).
 * It never sends customer messages or places calls. Loops are bounded by event depth and per-workflow hourly limits.
 */

export const MAX_DEPTH = 3;
type Definition = z.infer<typeof workflowDefinition>;
export type TriggerPayload = { trigger: WorkflowTrigger; depth: number; leadId?: string | null; customerId?: string; appointmentId?: string; paymentId?: string; ticketId?: string; membershipId?: string; [k: string]: unknown };
type Context = Record<string, string | boolean | null>;
type LogEntry = { step: string; ok: boolean; detail: string };

export async function loadContext(db: Tx, workspaceId: string, p: TriggerPayload): Promise<{ ctx: Context; leadId: string | null; customerId: string | null }> {
  const lead = p.leadId ? await db.lead.findFirst({ where: { id: p.leadId, workspaceId } }) : null;
  const appointment = p.appointmentId ? await db.appointment.findFirst({ where: { id: p.appointmentId, workspaceId } }) : null;
  const payment = p.paymentId ? await db.payment.findFirst({ where: { id: p.paymentId, workspaceId } }) : null;
  const ticket = p.ticketId ? await db.supportTicket.findFirst({ where: { id: p.ticketId, workspaceId } }) : null;
  const membership = p.membershipId ? await db.membership.findFirst({ where: { id: p.membershipId, workspaceId } }) : null;
  const customerId = lead?.customerId ?? appointment?.customerId ?? payment?.customerId ?? ticket?.customerId ?? membership?.customerId ?? p.customerId ?? null;
  const settings = await getBusinessSettings(db, workspaceId);
  const eligible = customerId ? (await checkEligibility(db, workspaceId, customerId, { channel: 'phone', service: lead?.requestedService })).eligible : null;
  return {
    leadId: lead?.id ?? appointment?.leadId ?? null,
    customerId,
    ctx: {
      'lead.status': lead?.status ?? null,
      'lead.origin': lead?.origin ?? null,
      'lead.requestedService': lead?.requestedService ?? null,
      'lead.sourceId': lead?.sourceId ?? null,
      'lead.assignedToId': lead?.assignedToId ?? null,
      'lead.callbackRequested': lead?.callbackRequested ?? null,
      'eligibility.phone': eligible,
      'appointment.status': appointment?.status ?? null,
      'payment.status': payment?.status ?? null,
      'membership.status': membership?.status ?? null,
      'context.businessHours': withinLocalWindow(new Date(), settings.timezone, settings.callingHours),
    },
  };
}

export function evaluateConditions(def: Definition, ctx: Context): { met: boolean; log: LogEntry[] } {
  const log = def.conditions.map((c) => {
    const actual = ctx[c.field] ?? null;
    let ok: boolean;
    switch (c.op) {
      case 'eq':
        ok = String(actual) === String(c.value);
        break;
      case 'neq':
        ok = String(actual) !== String(c.value);
        break;
      case 'in':
        ok = Array.isArray(c.value) && c.value.includes(String(actual));
        break;
      case 'is_set':
        ok = actual !== null && actual !== false;
        break;
      case 'is_not_set':
        ok = actual === null || actual === false;
        break;
    }
    return { step: `condition ${c.field} ${c.op} ${JSON.stringify(c.value ?? '')}`, ok, detail: `actual: ${JSON.stringify(actual)}` };
  });
  return { met: log.every((l) => l.ok), log };
}

async function pickAgent(db: Tx, workspaceId: string, param: unknown): Promise<string | null> {
  if (typeof param === 'string' && param !== 'round_robin') {
    const u = await db.user.findFirst({ where: { id: param, workspaceId, status: 'active' } });
    return u?.id ?? null;
  }
  // Round robin = the active sales agent with the fewest open leads.
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM users u
    JOIN user_roles ur ON ur."userId" = u.id JOIN roles r ON r.id = ur."roleId" AND r.key = 'sales_agent'
    WHERE u."workspaceId" = ${workspaceId}::uuid AND u.status = 'active'
    ORDER BY (SELECT COUNT(*) FROM leads l WHERE l."assignedToId" = u.id AND l.status NOT IN ('closed_won','closed_lost','duplicate','ineligible','do_not_contact')), u."createdAt"
    LIMIT 1`;
  return rows[0]?.id ?? null;
}

/** Executes actions. With dryRun, nothing is written: the log describes what would happen. */
export async function runActions(tx: Tx, workspaceId: string, def: Definition, ref: { leadId: string | null; customerId: string | null }, depth: number, dryRun: boolean): Promise<LogEntry[]> {
  const log: LogEntry[] = [];
  const ctx = systemCtx(workspaceId);
  const lead = ref.leadId ? await tx.lead.findUnique({ where: { id: ref.leadId } }) : null;
  const p = (a: Definition['actions'][number], k: string) => a.params[k] ?? null;

  for (const action of def.actions) {
    const step = action.type;
    const fail = (detail: string) => log.push({ step, ok: false, detail });
    switch (action.type) {
      case 'assign_agent': {
        if (!lead) { fail('No lead in context'); break; }
        const agentId = await pickAgent(tx, workspaceId, p(action, 'agentId') ?? 'round_robin');
        if (!agentId) { fail('No eligible agent found'); break; }
        const e = await checkEligibility(tx, workspaceId, lead.customerId, { channel: 'phone', service: lead.requestedService });
        if (!e.eligible) { fail(`Lead not eligible for contact: ${e.checks.filter((c) => !c.ok).map((c) => c.message).join('; ')}`); break; }
        if (!dryRun) {
          await tx.lead.update({ where: { id: lead.id }, data: { assignedToId: agentId, version: { increment: 1 } } });
          await tx.task.updateMany({ where: { leadId: lead.id, type: 'callback', status: 'open', assigneeId: null }, data: { assigneeId: agentId } });
          await tx.notification.create({ data: { workspaceId, userId: agentId, type: 'lead.assigned', title: 'New lead assigned to you (automation)', link: `/leads?open=${lead.id}` } });
          if (depth + 1 <= MAX_DEPTH) await enqueue(tx, 'workflow.trigger', { trigger: 'lead.assigned', leadId: lead.id, depth: depth + 1 }, { workspaceId });
        }
        log.push({ step, ok: true, detail: `Assign to ${agentId}` });
        break;
      }
      case 'create_task': {
        const hours = Number(p(action, 'dueInHours') ?? 24);
        const type = String(p(action, 'taskType') ?? 'follow_up');
        if (type === 'callback' && ref.customerId) {
          const e = await checkEligibility(tx, workspaceId, ref.customerId, { channel: 'phone' });
          if (!e.eligible) { fail('Customer not eligible for a callback'); break; }
        }
        if (!dryRun) {
          await tx.task.create({
            data: { workspaceId, title: String(p(action, 'title') ?? 'Follow up'), type, priority: String(p(action, 'priority') ?? 'normal'), dueAt: new Date(Date.now() + hours * 3600_000), assigneeId: lead?.assignedToId ?? null, customerId: ref.customerId, leadId: ref.leadId },
          });
        }
        log.push({ step, ok: true, detail: `Task due in ${hours}h` });
        break;
      }
      case 'update_lead_status': {
        const status = String(p(action, 'status'));
        if (!lead) { fail('No lead in context'); break; }
        if (!(LEAD_STATUS.values as readonly string[]).includes(status) || status === 'do_not_contact') { fail(`Status "${status}" cannot be set by automation`); break; }
        if (lead.status === 'do_not_contact') { fail('Lead is under a Do Not Contact restriction'); break; }
        if (!dryRun && lead.status !== status) {
          await tx.lead.update({ where: { id: lead.id }, data: { status: status as never, version: { increment: 1 } } });
          if (depth + 1 <= MAX_DEPTH) await enqueue(tx, 'workflow.trigger', { trigger: 'lead.status_changed', leadId: lead.id, from: lead.status, to: status, depth: depth + 1 }, { workspaceId });
        }
        log.push({ step, ok: true, detail: `${lead.status} → ${status}` });
        break;
      }
      case 'add_tag': {
        const tag = String(p(action, 'tag') ?? '').trim().slice(0, 60);
        if (!tag || !ref.customerId) { fail('Missing tag or customer'); break; }
        if (!dryRun) {
          const c = await tx.customer.findUniqueOrThrow({ where: { id: ref.customerId } });
          if (!c.tags.includes(tag)) await tx.customer.update({ where: { id: c.id }, data: { tags: { push: tag } } });
        }
        log.push({ step, ok: true, detail: `Tag "${tag}"` });
        break;
      }
      case 'create_opportunity': {
        if (!lead) { fail('No lead in context'); break; }
        const open = await tx.opportunity.findFirst({ where: { leadId: lead.id, status: 'open' } });
        if (open) { log.push({ step, ok: true, detail: 'Lead already has an open opportunity' }); break; }
        if (!dryRun) {
          const pipeline = await tx.pipeline.findFirstOrThrow({ where: { workspaceId, isDefault: true } });
          const o = await tx.opportunity.create({ data: { workspaceId, customerId: lead.customerId, leadId: lead.id, pipelineId: pipeline.id, stageKey: 'new_inquiry', name: String(p(action, 'name') ?? 'Support plan'), assignedToId: lead.assignedToId } });
          await tx.opportunityStageHistory.create({ data: { opportunityId: o.id, toStage: 'new_inquiry', source: 'workflow' } });
        }
        log.push({ step, ok: true, detail: 'Opportunity created' });
        break;
      }
      case 'notify': {
        const target = String(p(action, 'to') ?? 'lead_owner');
        const users =
          target === 'lead_owner'
            ? lead?.assignedToId ? [lead.assignedToId] : []
            : target === 'managers'
              ? (await tx.user.findMany({ where: { workspaceId, status: 'active', roles: { some: { role: { key: { in: ['sales_manager', 'admin', 'owner'] } } } } }, select: { id: true } })).map((u) => u.id)
              : [target];
        if (!users.length) { fail('Nobody to notify'); break; }
        if (!dryRun) {
          await tx.notification.createMany({ data: users.map((userId) => ({ workspaceId, userId, type: 'workflow', title: String(p(action, 'title') ?? 'Automation update'), body: String(p(action, 'body') ?? ''), link: ref.leadId ? `/leads?open=${ref.leadId}` : ref.customerId ? `/customers/${ref.customerId}` : null })) });
        }
        log.push({ step, ok: true, detail: `Notify ${users.length} user(s)` });
        break;
      }
      case 'record_activity': {
        if (!dryRun) await audit(tx, ctx, 'workflow.activity', ref.leadId ? 'lead' : 'customer', ref.leadId ?? ref.customerId, { note: { from: null, to: String(p(action, 'note') ?? '') } });
        log.push({ step, ok: true, detail: 'Activity recorded' });
        break;
      }
      case 'sync_to_ghl': {
        if (!ref.customerId) { fail('No customer in context'); break; }
        if (!dryRun) await enqueue(tx, 'ghl.contact.push', { customerId: ref.customerId }, { workspaceId, dedupeKey: `ghl.contact.push:${ref.customerId}` });
        log.push({ step, ok: true, detail: 'Sync queued' });
        break;
      }
    }
  }
  return log;
}

/** Thrown inside the execution transaction to roll back every action when one of them fails. */
class ActionsFailed extends Error {
  constructor(readonly log: LogEntry[]) {
    super(
      log
        .filter((l) => !l.ok)
        .map((l) => `${l.step}: ${l.detail}`)
        .join('; ')
        .slice(0, 500),
    );
  }
}

/** Outbox handler for workflow.trigger. `eventKey` (the outbox row ID) makes each execution idempotent. */
export async function handleTrigger(deps: Deps, workspaceId: string, payload: TriggerPayload, eventKey: string) {
  const { db } = deps;
  const settings = await getBusinessSettings(db, workspaceId);
  if (settings.automationPaused) return { skipped: 'automation paused' };
  if (payload.depth > MAX_DEPTH) return { skipped: 'loop protection' };
  const only = typeof payload.onlyWorkflowId === 'string' ? { id: payload.onlyWorkflowId } : {};
  const workflows = await db.workflow.findMany({ where: { workspaceId, trigger: payload.trigger, status: 'active', publishedVersionId: { not: null }, ...only } });
  const results: { workflowId: string; status: string }[] = [];
  for (const wf of workflows) {
    const version = await db.workflowVersion.findUniqueOrThrow({ where: { id: wf.publishedVersionId! } });
    const existing = await db.workflowExecution.findUnique({ where: { versionId_eventKey: { versionId: version.id, eventKey } } });
    if (existing) continue;
    const recent = await db.workflowExecution.count({ where: { workflowId: wf.id, isTest: false, startedAt: { gte: new Date(Date.now() - 3600_000) } } });
    const def = workflowDefinition.parse(version.definition);
    const { ctx, leadId, customerId } = await loadContext(db, workspaceId, payload);
    const base = { workspaceId, workflowId: wf.id, versionId: version.id, eventKey, depth: payload.depth, context: ctx as Prisma.InputJsonObject };
    if (recent >= wf.maxRunsPerHour) {
      await db.workflowExecution.create({ data: { ...base, status: 'skipped', error: `Hourly limit of ${wf.maxRunsPerHour} runs reached`, finishedAt: new Date() } });
      results.push({ workflowId: wf.id, status: 'skipped' });
      continue;
    }
    const cond = evaluateConditions(def, ctx);
    if (!cond.met) {
      await db.workflowExecution.create({ data: { ...base, status: 'skipped', log: cond.log as Prisma.InputJsonArray, finishedAt: new Date() } });
      results.push({ workflowId: wf.id, status: 'skipped' });
      continue;
    }
    try {
      await db.$transaction(async (tx) => {
        const actions = await runActions(tx, workspaceId, def, { leadId, customerId }, payload.depth, false);
        // All or nothing: if any action fails, roll back the ones before it so a retry cannot duplicate them.
        if (!actions.every((a) => a.ok)) throw new ActionsFailed([...cond.log, ...actions]);
        await tx.workflowExecution.create({ data: { ...base, status: 'succeeded', log: [...cond.log, ...actions] as Prisma.InputJsonArray, finishedAt: new Date() } });
      });
      results.push({ workflowId: wf.id, status: 'succeeded' });
    } catch (err) {
      const log = err instanceof ActionsFailed ? err.log : cond.log;
      const error = err instanceof ActionsFailed ? err.message : (err as Error).message.slice(0, 500);
      await db.workflowExecution.create({ data: { ...base, status: 'failed', error, log: log as Prisma.InputJsonArray, finishedAt: new Date() } });
      results.push({ workflowId: wf.id, status: 'failed' });
    }
  }
  return { results };
}
