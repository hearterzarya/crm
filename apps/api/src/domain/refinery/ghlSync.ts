import { REFINERY_SERVICES, type RefineryService, SCORE_BANDS, scoreBand } from '@everthere/shared';
import { z } from 'zod';
import type { Deps } from '../../http/context.js';
import { systemCtx } from '../../http/context.js';
import { logger } from '../../lib/logger.js';
import { type GhlClient, GhlError } from '../../integrations/ghl/client.js';
import { clientFor, syncSettings } from '../../integrations/ghl/service.js';
import { activeConnection, assertWritesAllowed, HoldJob, PermanentJobError } from '../../integrations/ghl/sync.js';
import { audit } from '../audit.js';
import { permittedChannels } from './exports.js';

/**
 * Pushes an administrator-approved set of selected leads to GoHighLevel as new contacts.
 *
 * - Nothing is sent unless an administrator approved this specific sync and attested that no GHL automation
 *   will call or message the contacts on creation or tagging (the API cannot show workflow triggers).
 * - Only channels the person authorized are sent; every other channel gets GHL's per-channel DND.
 * - Existing GHL contacts (linked in the CRM, or found by GHL's duplicate lookup) are recorded and left untouched.
 * - Suppression is re-checked immediately before each contact is sent.
 * - No call, message or campaign is started by this code.
 */

export const REFINERY_GHL_FIELDS = {
  score: 'Refinery score',
  band: 'Score band',
  service: 'Requested service',
  inquiryDate: 'Inquiry date',
  leadSource: 'Lead source',
  consentSource: 'Consent source',
} as const;
export type RefineryGhlField = keyof typeof REFINERY_GHL_FIELDS;

export const refinerySyncInput = z.object({
  tag: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9][a-z0-9 _-]*$/i, 'Letters, numbers, spaces, dashes and underscores only')
    .default('everthere-refined-lead'),
  fieldMap: z.record(z.string().min(1).max(100), z.enum(Object.keys(REFINERY_GHL_FIELDS) as [RefineryGhlField, ...RefineryGhlField[]])).default({}),
  workflowsReviewed: z.literal(true, 'Confirm that you reviewed the GoHighLevel workflows'),
  noAutomatedOutreach: z.literal(true, 'Confirm that no workflow will call or message these contacts automatically'),
  note: z.string().trim().min(10, 'Describe what you checked').max(1000),
});
export type RefinerySyncInput = z.infer<typeof refinerySyncInput>;

const BATCH = 25;

type Rec = Awaited<ReturnType<Deps['db']['refineryRecord']['findMany']>>[number];

function fieldValue(r: Rec, f: RefineryGhlField): string | null {
  switch (f) {
    case 'score':
      return String(r.score);
    case 'band':
      return SCORE_BANDS[scoreBand(r.score)];
    case 'service':
      return r.serviceCategory ? REFINERY_SERVICES[r.serviceCategory as RefineryService] : null;
    case 'inquiryDate':
      return r.sourceDate?.toISOString().slice(0, 10) ?? null;
    case 'leadSource':
      return r.leadSource;
    case 'consentSource':
      return r.consentSource;
  }
}

/** The create-contact body for one lead. Unauthorized channel values are not sent at all. */
export function refineryContactBody(r: Rec, locationId: string, tag: string, fieldMap: Record<string, RefineryGhlField>) {
  const channels = permittedChannels(r);
  const customFields = Object.entries(fieldMap)
    .map(([id, f]) => ({ id, fieldValue: fieldValue(r, f) }))
    .filter((c): c is { id: string; fieldValue: string } => c.fieldValue !== null);
  const dnd = (on: boolean) => (on ? { status: 'active', message: 'Not authorized for this channel in everThere Lead Refinery' } : { status: 'inactive' });
  return {
    locationId,
    firstName: r.firstName ?? undefined,
    lastName: r.lastName ?? undefined,
    phone: channels.includes('phone') ? (r.phone ?? undefined) : undefined,
    email: channels.includes('email') ? (r.email ?? undefined) : undefined,
    city: r.city ?? undefined,
    state: r.state ?? undefined,
    postalCode: r.zip ?? undefined,
    country: 'US',
    source: 'everThere Lead Refinery',
    tags: [tag],
    ...(customFields.length ? { customFields } : {}),
    // Text messages need their own consent; calls and email only where authorized.
    dndSettings: { Call: dnd(!channels.includes('phone')), SMS: dnd(true), WhatsApp: dnd(true), Email: dnd(!channels.includes('email')) },
  };
}

async function liveSuppression(deps: Deps, workspaceId: string, r: Rec): Promise<string | null> {
  const values = [r.phone, r.email].filter((v): v is string => !!v);
  const hit = await deps.db.suppressionRecord.findFirst({
    where: { workspaceId, liftedAt: null, OR: [{ value: { in: values } }, ...(r.crmCustomerId ? [{ customerId: r.crmCustomerId }] : [])] },
    select: { scope: true },
  });
  if (hit) return `${hit.scope} is suppressed`;
  if (r.crmCustomerId) {
    const c = await deps.db.customer.findFirst({ where: { id: r.crmCustomerId, workspaceId }, select: { doNotContact: true, anonymizedAt: true } });
    if (c?.doNotContact || c?.anonymizedAt) return 'existing customer is Do Not Contact';
  }
  return null;
}

export async function runRefinerySync(deps: Deps, workspaceId: string, payload: { syncId: string }, job: { id: string }, client?: GhlClient) {
  const { db } = deps;
  const sync = await db.refinerySync.findFirst({ where: { id: payload.syncId, workspaceId } });
  if (!sync) throw new PermanentJobError('Sync not found');
  if (sync.status === 'completed') return { skipped: 'completed' };
  try {
    const conn = await activeConnection(deps, workspaceId);
    assertWritesAllowed(deps, syncSettings(conn).outboundContacts, 'refinery contact');
    const ghl = client ?? clientFor(conn, deps.config);
    await db.refinerySync.update({ where: { id: sync.id }, data: { status: 'running', error: null } });
    const fieldMap = sync.fieldMap as Record<string, RefineryGhlField>;
    for (;;) {
      const batch = await db.refineryRecord.findMany({ where: { jobId: sync.jobId, ghlSyncId: sync.id, ghlStatus: 'pending' }, orderBy: { rank: 'asc' }, take: BATCH });
      if (!batch.length) break;
      for (const r of batch) {
        const set = (data: { ghlStatus: string; ghlContactId?: string | null; ghlError?: string | null }) => db.refineryRecord.update({ where: { jobId_rowNumber: { jobId: r.jobId, rowNumber: r.rowNumber } }, data });
        if (!r.selected || r.outcome !== 'qualified') {
          await set({ ghlStatus: 'skipped', ghlError: 'No longer selected' });
          continue;
        }
        const suppressed = await liveSuppression(deps, workspaceId, r);
        if (suppressed) {
          await set({ ghlStatus: 'skipped', ghlError: suppressed });
          continue;
        }
        const channels = permittedChannels(r);
        if (!channels.length) {
          await set({ ghlStatus: 'skipped', ghlError: 'No authorized channel' });
          continue;
        }
        const linked = r.crmCustomerId ? await db.integrationMapping.findUnique({ where: { connectionId_entityType_localId: { connectionId: conn.id, entityType: 'customer', localId: r.crmCustomerId } } }) : null;
        if (linked) {
          await set({ ghlStatus: 'exists', ghlContactId: linked.remoteId, ghlError: null });
          continue;
        }
        try {
          const dup = await ghl.findDuplicateContact(conn.locationId!, { number: r.phone, email: r.email });
          if (dup?.id) {
            await set({ ghlStatus: 'exists', ghlContactId: dup.id, ghlError: null });
            continue;
          }
          const created = await ghl.createContact(refineryContactBody(r, conn.locationId!, sync.tag, fieldMap));
          await set({ ghlStatus: 'created', ghlContactId: created.contact.id, ghlError: null });
        } catch (err) {
          // Rate limits and outages stop the batch and retry later; anything else fails this record only.
          if (err instanceof GhlError && ['rate_limited', 'timeout', 'network', 'server', 'unauthorized'].includes(err.kind)) throw err;
          await set({ ghlStatus: 'failed', ghlError: err instanceof GhlError ? `GoHighLevel rejected the contact (${err.kind})` : 'Unexpected error' });
        }
      }
      await refreshCounts(deps, sync.id);
      await db.outboxEvent.updateMany({ where: { id: job.id, status: 'processing' }, data: { lockedAt: new Date() } });
    }
    const counts = await refreshCounts(deps, sync.id);
    await db.refinerySync.update({ where: { id: sync.id }, data: { status: 'completed', finishedAt: new Date() } });
    await audit(db, systemCtx(workspaceId, 'integration'), 'refinery.ghl_sync_completed', 'refinery_sync', sync.id, { created: { from: null, to: counts.created }, existing: { from: null, to: counts.existing }, failed: { from: null, to: counts.failed } });
    logger.info({ component: 'refinery', event: 'refinery.sync.done', syncId: sync.id, ...counts }, 'sync done');
    return counts;
  } catch (err) {
    if (err instanceof HoldJob) await db.refinerySync.update({ where: { id: sync.id }, data: { status: 'held', error: err.message } });
    else if (err instanceof PermanentJobError) await db.refinerySync.update({ where: { id: sync.id }, data: { status: 'failed', error: err.message } });
    else await db.refinerySync.update({ where: { id: sync.id }, data: { error: err instanceof GhlError ? `Paused: GoHighLevel ${err.kind}; will retry` : 'Paused after an error; will retry' } });
    throw err;
  }
}

async function refreshCounts(deps: Deps, syncId: string) {
  const rows = await deps.db.refineryRecord.groupBy({ by: ['ghlStatus'], where: { ghlSyncId: syncId }, _count: { _all: true } });
  const n = (s: string) => rows.find((r) => r.ghlStatus === s)?._count._all ?? 0;
  const counts = { created: n('created'), existing: n('exists'), failed: n('failed'), skipped: n('skipped') };
  await deps.db.refinerySync.update({ where: { id: syncId }, data: counts });
  return counts;
}
