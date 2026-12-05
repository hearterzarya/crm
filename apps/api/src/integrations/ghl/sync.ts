import { normalizeEmail, normalizePhone, timezoneForState } from '@everthere/shared';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Deps } from '../../http/context.js';
import { systemCtx } from '../../http/context.js';
import type { Tx } from '../../db.js';
import { sha256 } from '../../lib/crypto.js';
import { audit } from '../../domain/audit.js';
import { matchCustomer, optOut } from '../../domain/customers.js';
import { enqueue } from '../../domain/outbox.js';
import { moveOpportunity } from '../../modules/pipeline.routes.js';
import { primaryOf } from '../../domain/present.js';
import type { GhlClient, GhlContact, GhlTransaction } from './client.js';
import { clientFor, internalStageFor, loadConnection, syncSettings, upsertMapping, type Connection } from './service.js';

/** Thrown when a job must wait for a human (writes disabled, mapping missing). The worker parks it as "held". */
export class HoldJob extends Error {}
/** Thrown when retrying cannot help. The worker dead-letters it immediately. */
export class PermanentJobError extends Error {}

const DND_CHANNELS = ['Call', 'SMS', 'Email', 'WhatsApp', 'GMB', 'FB'] as const;

export function remoteDnd(c: GhlContact): boolean {
  return c.dnd === true || Object.values(c.dndSettings ?? {}).some((s) => s?.status === 'active' || s?.status === 'permanent');
}

/** Local customer → GHL contact body. DND is only ever turned on from here, never off. */
export function contactPayload(c: { firstName: string; lastName: string; state: string | null; timezone: string | null; doNotContact: boolean }, phone: string | null, email: string | null) {
  return {
    firstName: c.firstName,
    lastName: c.lastName || undefined,
    phone: phone ?? undefined,
    email: email ?? undefined,
    state: c.state ?? undefined,
    country: 'US',
    timezone: c.timezone ?? undefined,
    source: 'everThere CRM',
    ...(c.doNotContact ? { dnd: true, dndSettings: Object.fromEntries(DND_CHANNELS.map((ch) => [ch, { status: 'active', message: 'Opted out in everThere CRM' }])) } : {}),
  };
}

async function activeConnection(deps: Deps, workspaceId: string) {
  const conn = await loadConnection(deps.db, workspaceId);
  if (!conn?.secretEnc || !conn.locationId) throw new HoldJob('GoHighLevel is not configured');
  if (!['connected', 'permission_missing'].includes(conn.status)) throw new HoldJob(`GoHighLevel connection status is "${conn.status}". Run a connection test.`);
  return conn;
}

function assertWritesAllowed(deps: Deps, enabled: boolean, what: string) {
  if (!deps.config.GHL_WRITES_ENABLED) throw new HoldJob(`Outbound writes are disabled in this environment (GHL_WRITES_ENABLED=false); ${what} was not sent`);
  if (!enabled) throw new HoldJob(`Outbound ${what} sync is turned off in GoHighLevel settings`);
}

export async function pushContact(deps: Deps, workspaceId: string, payload: { customerId: string; dnd?: boolean }, client?: GhlClient) {
  const { db } = deps;
  const conn = await activeConnection(deps, workspaceId);
  const settings = syncSettings(conn);
  const customer = await db.customer.findFirst({ where: { id: payload.customerId, workspaceId }, include: { contactMethods: true, leads: { select: { origin: true } }, consents: { where: { status: 'granted' }, select: { id: true } } } });
  if (!customer) throw new PermanentJobError('Customer no longer exists');
  if (customer.anonymizedAt) return { skipped: 'anonymized' };
  const mapping = await db.integrationMapping.findUnique({ where: { connectionId_entityType_localId: { connectionId: conn.id, entityType: 'customer', localId: customer.id } } });
  // DND pushes are always allowed once writes are enabled: honoring an opt-out must not depend on sync toggles.
  assertWritesAllowed(deps, payload.dnd ? true : settings.outboundContacts, 'contact');
  if (!mapping && !payload.dnd) {
    const eligibleToCreate = customer.leads.some((l) => l.origin === 'customer_inquiry' || l.origin === 'callback_request') || customer.consents.length > 0;
    if (!eligibleToCreate) return { skipped: 'no customer-initiated inquiry or consent on record' };
  }
  const phone = primaryOf(customer.contactMethods, 'phone')?.value ?? null;
  const email = primaryOf(customer.contactMethods, 'email')?.value ?? null;
  const body = contactPayload(customer, phone, email);
  // Tags are pushed separately (GHL's tag endpoint is additive), but a tag change must still count as a change.
  const hash = sha256(JSON.stringify({ body, tags: customer.tags }));
  if (mapping?.payloadHash === hash) return { skipped: 'unchanged' };
  const ghl = client ?? clientFor(conn, deps.config);
  if (mapping) {
    await ghl.updateContact(mapping.remoteId, body);
    if (customer.tags.length) await ghl.addTags(mapping.remoteId, customer.tags);
    await upsertMapping(db, conn, 'customer', customer.id, mapping.remoteId, hash);
    return { updated: mapping.remoteId };
  }
  if (payload.dnd) return { skipped: 'customer not in GoHighLevel' };
  const created = await ghl.createContact({ ...body, locationId: conn.locationId });
  await upsertMapping(db, conn, 'customer', customer.id, created.contact.id, hash);
  if (customer.tags.length) await ghl.addTags(created.contact.id, customer.tags);
  await audit(db, systemCtx(workspaceId, 'integration'), 'ghl.contact_created', 'customer', customer.id, { ghlContactId: { from: null, to: created.contact.id } });
  return { created: created.contact.id };
}

export async function pushOpportunity(deps: Deps, workspaceId: string, payload: { opportunityId: string }, client?: GhlClient) {
  const { db } = deps;
  const conn = await activeConnection(deps, workspaceId);
  const settings = syncSettings(conn);
  assertWritesAllowed(deps, settings.outboundOpportunities, 'opportunity');
  const opp = await db.opportunity.findFirst({ where: { id: payload.opportunityId, workspaceId } });
  if (!opp) throw new PermanentJobError('Opportunity no longer exists');
  if (!settings.pipelineId) throw new HoldJob('Choose the GoHighLevel pipeline in integration settings');
  const stageId = settings.stageMapping[opp.stageKey as keyof typeof settings.stageMapping];
  if (!stageId) throw new HoldJob(`Stage "${opp.stageKey}" is not mapped to a GoHighLevel stage`);
  const contact = await db.integrationMapping.findUnique({ where: { connectionId_entityType_localId: { connectionId: conn.id, entityType: 'customer', localId: opp.customerId } } });
  if (!contact) {
    await enqueue(db, 'ghl.contact.push', { customerId: opp.customerId }, { workspaceId, dedupeKey: `ghl.contact.push:${opp.customerId}` });
    throw new HoldJob('Waiting for the customer to be created in GoHighLevel');
  }
  const body = {
    pipelineId: settings.pipelineId,
    name: opp.name,
    pipelineStageId: stageId,
    status: opp.status,
    // GHL takes monetaryValue in currency units; we store integer cents.
    ...(opp.valueMinor != null ? { monetaryValue: opp.valueMinor / 100 } : {}),
    ...(opp.assignedToId && settings.userMapping[opp.assignedToId] ? { assignedTo: settings.userMapping[opp.assignedToId] } : {}),
  };
  const hash = sha256(JSON.stringify(body));
  const mapping = await db.integrationMapping.findUnique({ where: { connectionId_entityType_localId: { connectionId: conn.id, entityType: 'opportunity', localId: opp.id } } });
  if (mapping?.payloadHash === hash) return { skipped: 'unchanged' };
  const ghl = client ?? clientFor(conn, deps.config);
  if (mapping) {
    await ghl.updateOpportunity(mapping.remoteId, body);
    await upsertMapping(db, conn, 'opportunity', opp.id, mapping.remoteId, hash);
    return { updated: mapping.remoteId };
  }
  const created = await ghl.createOpportunity(conn.locationId!, contact.remoteId, body);
  await upsertMapping(db, conn, 'opportunity', opp.id, created.opportunity.id, hash);
  return { created: created.opportunity.id };
}

/**
 * Applies one GHL contact locally. Matching uses the stored mapping first, then exact phone/email; names are never used.
 * Imported contacts get no consent records, so they stay out of the calling queue until staff record authorization.
 */
export async function applyRemoteContact(tx: Tx, conn: Connection, c: GhlContact): Promise<'created' | 'updated' | 'linked' | 'conflict' | 'skipped'> {
  const ctx = systemCtx(conn.workspaceId, 'integration');
  const phone = c.phone ? normalizePhone(c.phone) : null;
  const email = c.email ? normalizeEmail(c.email) : null;
  const mapping = await tx.integrationMapping.findUnique({ where: { connectionId_entityType_remoteId: { connectionId: conn.id, entityType: 'customer', remoteId: c.id } } });
  let customerId = mapping?.localId ?? null;
  let outcome: 'created' | 'updated' | 'linked' = 'updated';

  if (!customerId) {
    const match = await matchCustomer(tx, conn.workspaceId, { phone, email });
    if (match.kind === 'conflict') {
      await tx.syncConflict.create({ data: { workspaceId: conn.workspaceId, connectionId: conn.id, entityType: 'customer', remoteId: c.id, candidateIds: match.candidateIds, reason: match.reason, payload: { firstName: c.firstName ?? '', lastName: c.lastName ?? '' } } });
      // A DND in GHL still applies to every candidate: suppression wins over uncertainty.
      if (remoteDnd(c)) for (const id of match.candidateIds) await optOut(tx, ctx, id, 'ghl_dnd', `GoHighLevel contact ${c.id}`, 'ghl_sync');
      return 'conflict';
    }
    if (match.kind === 'single') {
      customerId = match.customerId;
      outcome = 'linked';
    } else {
      if (!phone && !email) return 'skipped';
      const created = await tx.customer.create({
        data: { workspaceId: conn.workspaceId, firstName: c.firstName?.trim() || 'Unknown', lastName: c.lastName?.trim() ?? '', state: c.state?.slice(0, 2).toUpperCase() || null, timezone: c.timezone || timezoneForState(c.state) },
      });
      customerId = created.id;
      outcome = 'created';
    }
    await upsertMapping(tx, conn, 'customer', customerId, c.id);
  }
  const existing = await tx.customerContactMethod.findMany({ where: { customerId } });
  for (const [type, value] of [['phone', phone], ['email', email]] as const) {
    if (value && !existing.some((m) => m.type === type && m.value === value)) {
      const owner = await tx.customerContactMethod.findFirst({ where: { workspaceId: conn.workspaceId, type, value } });
      if (!owner) await tx.customerContactMethod.create({ data: { workspaceId: conn.workspaceId, customerId, type, value, isPrimary: !existing.some((m) => m.type === type) } });
    }
  }
  if (outcome !== 'created' && (c.firstName || c.lastName)) {
    await tx.customer.update({ where: { id: customerId }, data: { firstName: c.firstName?.trim() || undefined, lastName: c.lastName?.trim() ?? undefined } });
  }
  if (remoteDnd(c)) {
    const suppressed = await tx.customer.findUnique({ where: { id: customerId }, select: { doNotContact: true } });
    if (!suppressed?.doNotContact) await optOut(tx, ctx, customerId, 'ghl_dnd', `DND set in GoHighLevel contact ${c.id}`, 'ghl_sync');
  }
  return outcome;
}

type ImportCheckpoint = { searchAfter?: unknown[]; page?: number; processed?: number };
type ImportStats = Record<'created' | 'updated' | 'linked' | 'conflict' | 'skipped' | 'failed', number>;

/** One page of the paginated contact import. Persists the checkpoint after each page and re-enqueues itself. */
export async function importContactsPage(deps: Deps, workspaceId: string, payload: { syncJobId: string }, client?: GhlClient) {
  const { db } = deps;
  const job = await db.syncJob.findFirst({ where: { id: payload.syncJobId, workspaceId } });
  if (!job || job.status === 'cancelled' || job.status === 'succeeded') return { skipped: 'job not active' };
  const conn = await activeConnection(deps, workspaceId);
  const settings = syncSettings(conn);
  const ghl = client ?? clientFor(conn, deps.config);
  const cp = job.checkpoint as ImportCheckpoint;
  const stats = { created: 0, updated: 0, linked: 0, conflict: 0, skipped: 0, failed: 0, ...(job.stats as Partial<ImportStats>) };
  await db.syncJob.update({ where: { id: job.id }, data: { status: 'running', startedAt: job.startedAt ?? new Date() } });

  const page = await ghl.searchContacts(conn.locationId!, settings.importBatchSize, { searchAfter: cp.searchAfter, page: cp.page });
  for (const contact of page.contacts) {
    try {
      const outcome = await db.$transaction((tx) => applyRemoteContact(tx, conn, contact));
      stats[outcome]++;
    } catch {
      stats.failed++;
    }
  }
  const last = page.contacts.at(-1);
  const done = page.contacts.length < settings.importBatchSize;
  const checkpoint: ImportCheckpoint = last?.searchAfter
    ? { searchAfter: last.searchAfter, processed: (cp.processed ?? 0) + page.contacts.length }
    : { page: (cp.page ?? 1) + 1, processed: (cp.processed ?? 0) + page.contacts.length };
  await db.$transaction(async (tx) => {
    await tx.syncJob.update({
      where: { id: job.id },
      data: { checkpoint: checkpoint as Prisma.InputJsonObject, stats: { ...stats, total: page.total ?? null } as Prisma.InputJsonObject, ...(done ? { status: 'succeeded', finishedAt: new Date() } : {}) },
    });
    if (done) await tx.integrationConnection.update({ where: { id: conn.id }, data: { lastSyncAt: new Date() } });
    else await enqueue(tx, 'ghl.import.contacts', { syncJobId: job.id }, { workspaceId, dedupeKey: `ghl.import:${job.id}:${checkpoint.processed}` });
  });
  return { processed: page.contacts.length, done };
}

export async function applyRemoteOpportunity(deps: Deps, workspaceId: string, remote: { id: string; pipelineStageId?: string; status?: string }) {
  const { db } = deps;
  const conn = await loadConnection(db, workspaceId);
  if (!conn) return 'ignored';
  const mapping = await db.integrationMapping.findUnique({ where: { connectionId_entityType_remoteId: { connectionId: conn.id, entityType: 'opportunity', remoteId: remote.id } } });
  if (!mapping) return 'ignored';
  const opp = await db.opportunity.findUnique({ where: { id: mapping.localId } });
  if (!opp) return 'ignored';
  const settings = syncSettings(conn);
  const target =
    remote.status === 'won' ? 'closed_won' : remote.status === 'lost' || remote.status === 'abandoned' ? 'closed_lost' : remote.pipelineStageId ? internalStageFor(settings, remote.pipelineStageId) : null;
  if (!target || target === opp.stageKey) return 'unchanged';
  await db.$transaction((tx) => moveOpportunity(tx, systemCtx(workspaceId, 'integration'), opp, target, { source: 'ghl', skipRequirements: true, lostReason: target === 'closed_lost' ? 'Closed in GoHighLevel' : undefined }));
  return 'moved';
}

const PAID_STATES = new Set(['succeeded', 'success', 'paid', 'completed']);

/** Webhooks only tell us to look; a payment is recorded only from GHL's own transaction API response. */
export async function verifyPayments(deps: Deps, workspaceId: string, payload: { ghlContactId: string }, client?: GhlClient) {
  const { db } = deps;
  const conn = await activeConnection(deps, workspaceId);
  const mapping = await db.integrationMapping.findUnique({ where: { connectionId_entityType_remoteId: { connectionId: conn.id, entityType: 'customer', remoteId: payload.ghlContactId } } });
  if (!mapping) return { skipped: 'contact not linked to a customer' };
  const ghl = client ?? clientFor(conn, deps.config);
  const res = await ghl.listTransactions(conn.locationId!, { contactId: payload.ghlContactId, limit: 50 });
  let recorded = 0;
  for (const t of res.data ?? []) {
    const id = t._id ?? t.id;
    if (!id || !PAID_STATES.has(String(t.status).toLowerCase()) || typeof t.amount !== 'number') continue;
    const exists = await db.payment.findUnique({ where: { workspaceId_processor_externalTransactionId: { workspaceId, processor: 'ghl', externalTransactionId: id } } });
    if (exists) continue;
    await db.$transaction(async (tx) => {
      const p = await tx.payment.create({
        data: {
          workspaceId,
          customerId: mapping.localId,
          serviceName: (t as GhlTransaction).entitySourceName ?? 'GoHighLevel payment',
          currency: (t.currency ?? 'USD').toUpperCase(),
          amountMinor: Math.round(t.amount! * 100),
          status: 'paid',
          paidAt: t.createdAt ? new Date(t.createdAt) : new Date(),
          processor: 'ghl',
          externalTransactionId: id,
          verificationSource: 'ghl_api',
          verificationNote: 'Confirmed via GET /payments/transactions',
        },
      });
      await enqueue(tx, 'workflow.trigger', { trigger: 'payment.verified', paymentId: p.id, depth: 0 }, { workspaceId });
      await audit(tx, systemCtx(workspaceId, 'integration'), 'payment.verified', 'payment', p.id, { amountMinor: { from: null, to: p.amountMinor } });
    });
    recorded++;
  }
  return { recorded };
}
