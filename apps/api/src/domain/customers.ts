import { normalizeEmail, normalizePhone, timezoneForState, type InquiryInput } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../db.js';
import type { Ctx } from '../http/context.js';
import { AppError } from '../lib/errors.js';
import { audit } from './audit.js';
import { checkEligibility } from './eligibility.js';
import { enqueue } from './outbox.js';
import { rescoreLead } from './scoring.js';

export type ContactValues = { phone: string | null; email: string | null };

export function normalizeContact(input: { phone?: string; email?: string }): ContactValues {
  const phone = input.phone ? normalizePhone(input.phone) : null;
  const email = input.email ? normalizeEmail(input.email) : null;
  if (input.phone && !phone) throw new AppError('validation_failed', 'Phone number is not valid', { fields: [{ path: 'phone', message: 'Enter a valid US phone number' }] });
  if (input.email && !email) throw new AppError('validation_failed', 'Email address is not valid', { fields: [{ path: 'email', message: 'Enter a valid email address' }] });
  return { phone, email };
}

export type DuplicateMatch =
  | { kind: 'none' }
  | { kind: 'single'; customerId: string }
  | { kind: 'conflict'; candidateIds: string[]; reason: string };

/** Matches only on exact normalized contact values, never on names. Different customers on phone vs email is a conflict for a human. */
export async function matchCustomer(db: Tx, workspaceId: string, values: ContactValues): Promise<DuplicateMatch> {
  const ors: Prisma.CustomerContactMethodWhereInput[] = [];
  if (values.phone) ors.push({ type: 'phone', value: values.phone });
  if (values.email) ors.push({ type: 'email', value: values.email });
  if (!ors.length) return { kind: 'none' };
  const hits = await db.customerContactMethod.findMany({
    where: { workspaceId, OR: ors, customer: { anonymizedAt: null } },
    select: { customerId: true, type: true },
  });
  const ids = [...new Set(hits.map((h) => h.customerId))];
  if (ids.length === 0) return { kind: 'none' };
  if (ids.length === 1) return { kind: 'single', customerId: ids[0]! };
  return { kind: 'conflict', candidateIds: ids, reason: 'Phone and email belong to different customer records' };
}

async function addContactMethods(db: Tx, workspaceId: string, customerId: string, values: ContactValues) {
  const existing = await db.customerContactMethod.findMany({ where: { customerId }, select: { type: true, value: true } });
  for (const [type, value] of [['phone', values.phone], ['email', values.email]] as const) {
    if (!value || existing.some((m) => m.type === type && m.value === value)) continue;
    await db.customerContactMethod.create({
      data: { workspaceId, customerId, type, value, isPrimary: !existing.some((m) => m.type === type) },
    });
  }
}

/**
 * Records a customer inquiry: finds or creates the customer, stores consent evidence, creates the lead,
 * scores it and — only if the customer is eligible — opens a callback task and emits automation events.
 * Must run inside a transaction.
 */
export async function createInquiry(db: Tx, ctx: Ctx, input: InquiryInput) {
  const values = normalizeContact(input);
  const match = await matchCustomer(db, ctx.workspaceId, values);
  const timezone = input.timezone ?? timezoneForState(input.state) ?? null;

  let customerId: string;
  let needsReview = false;
  if (match.kind === 'single') {
    customerId = match.customerId;
    await addContactMethods(db, ctx.workspaceId, customerId, values);
  } else {
    const created = await db.customer.create({
      data: {
        workspaceId: ctx.workspaceId,
        firstName: input.firstName,
        lastName: input.lastName,
        state: input.state ?? null,
        timezone,
        preferredChannel: input.preferredChannel,
      },
    });
    customerId = created.id;
    await addContactMethods(db, ctx.workspaceId, customerId, values);
    if (match.kind === 'conflict') {
      needsReview = true;
      await db.syncConflict.create({
        data: {
          workspaceId: ctx.workspaceId,
          entityType: 'customer',
          candidateIds: [...match.candidateIds, customerId],
          reason: match.reason,
          payload: { newCustomerId: customerId, origin: input.origin },
        },
      });
    }
  }

  for (const c of input.consents) {
    await db.consentRecord.create({
      data: { workspaceId: ctx.workspaceId, customerId, ...c, capturedAt: new Date(c.capturedAt), capturedById: ctx.userId },
    });
  }

  const eligibility = await checkEligibility(db, ctx.workspaceId, customerId, { channel: input.preferredChannel, service: input.requestedService });
  const blockedByDnc = eligibility.checks.some((c) => (c.code === 'suppression' || c.code === 'do_not_contact') && !c.ok);
  const status = blockedByDnc
    ? 'do_not_contact'
    : needsReview || !eligibility.eligible
      ? 'pending_verification'
      : input.callbackRequested
        ? 'callback_requested'
        : 'new_inquiry';

  const lead = await db.lead.create({
    data: {
      workspaceId: ctx.workspaceId,
      customerId,
      origin: input.origin,
      status,
      sourceId: input.sourceId ?? null,
      campaignId: input.campaignId ?? null,
      requestedService: input.requestedService,
      deviceCategory: input.deviceCategory ?? null,
      problemDescription: input.problemDescription,
      serviceInterest: input.serviceInterest ?? null,
      callbackRequested: input.callbackRequested,
      preferredCallbackAt: input.preferredCallbackAt ? new Date(input.preferredCallbackAt) : null,
      nextActionAt: input.preferredCallbackAt ? new Date(input.preferredCallbackAt) : null,
      lastInteractionAt: new Date(),
    },
  });
  await rescoreLead(db, ctx.workspaceId, lead.id, 'initial');

  if (status === 'callback_requested') {
    await db.task.create({
      data: {
        workspaceId: ctx.workspaceId,
        title: `Call back ${input.firstName}`,
        type: 'callback',
        priority: 'high',
        dueAt: input.preferredCallbackAt ? new Date(input.preferredCallbackAt) : new Date(),
        customerId,
        leadId: lead.id,
        createdById: ctx.userId,
      },
    });
  }
  if (eligibility.eligible && !needsReview) {
    await enqueue(db, 'workflow.trigger', { trigger: 'lead.created', leadId: lead.id, depth: 0 }, { workspaceId: ctx.workspaceId });
    if (input.callbackRequested) await enqueue(db, 'workflow.trigger', { trigger: 'lead.callback_requested', leadId: lead.id, depth: 0 }, { workspaceId: ctx.workspaceId });
    await enqueue(db, 'ghl.contact.push', { customerId }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.contact.push:${customerId}` });
  }
  await audit(db, ctx, 'lead.created', 'lead', lead.id, { origin: input.origin, status, matched: match.kind });
  return { leadId: lead.id, customerId, status, duplicate: match.kind, eligibility };
}

/**
 * Honors an opt-out immediately: suppression, consent revocation, Do Not Contact on the customer and all open leads,
 * cancellation of pending callback tasks, and a DND push to GoHighLevel.
 */
export async function optOut(db: Tx, ctx: Ctx, customerId: string, reason: string, note: string, source: string) {
  const customer = await db.customer.findFirst({ where: { id: customerId, workspaceId: ctx.workspaceId }, include: { contactMethods: true } });
  if (!customer) throw new AppError('not_found', 'Customer not found');
  const already = await db.suppressionRecord.findFirst({ where: { customerId, scope: 'customer', liftedAt: null } });
  if (!already) {
    await db.suppressionRecord.create({
      data: { workspaceId: ctx.workspaceId, scope: 'customer', customerId, reason, source, note, createdById: ctx.userId },
    });
  }
  for (const m of customer.contactMethods) {
    const exists = await db.suppressionRecord.findFirst({ where: { workspaceId: ctx.workspaceId, scope: m.type, value: m.value, liftedAt: null } });
    if (!exists) {
      await db.suppressionRecord.create({
        data: { workspaceId: ctx.workspaceId, scope: m.type, value: m.value, customerId, reason, source, note, createdById: ctx.userId },
      });
    }
  }
  const now = new Date();
  for (const channel of ['phone', 'sms', 'email'] as const) {
    for (const purpose of ['callback', 'support', 'appointment_reminders', 'marketing']) {
      await db.consentRecord.create({
        data: { workspaceId: ctx.workspaceId, customerId, channel, purpose, status: 'revoked', source: source === 'ghl_sync' ? 'ghl' : 'manual', evidence: `Opt-out: ${reason}${note ? ` — ${note}` : ''}`, capturedAt: now, capturedById: ctx.userId },
      });
    }
  }
  await db.customer.update({ where: { id: customerId }, data: { doNotContact: true, version: { increment: 1 } } });
  await db.lead.updateMany({
    where: { customerId, status: { notIn: ['closed_won', 'closed_lost', 'duplicate'] } },
    data: { status: 'do_not_contact', nextActionAt: null, version: { increment: 1 } },
  });
  await db.task.updateMany({ where: { customerId, type: 'callback', status: { in: ['open', 'in_progress'] } }, data: { status: 'cancelled' } });
  if (source !== 'ghl_sync') {
    await enqueue(db, 'ghl.contact.push', { customerId, dnd: true }, { workspaceId: ctx.workspaceId, dedupeKey: `ghl.contact.dnd:${customerId}` });
  }
  await enqueue(db, 'workflow.trigger', { trigger: 'customer.opted_out', customerId, depth: 0 }, { workspaceId: ctx.workspaceId });
  await audit(db, ctx, 'customer.opted_out', 'customer', customerId, { reason, source });
}
