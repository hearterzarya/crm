import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client.js';
import type { App, Deps } from '../../http/context.js';
import { sha256 } from '../../lib/crypto.js';
import { enqueue } from '../../domain/outbox.js';
import { applyRemoteContact, applyRemoteOpportunity, PermanentJobError } from './sync.js';
import { loadConnection } from './service.js';

/**
 * GHL signs webhooks with Ed25519 over the raw request body, base64 signature in X-GHL-Signature
 * (Webhook Integration Guide). We verify the exact bytes received — never a re-serialized body.
 * Several keys are accepted so the published key rotation (2026-12-21) does not drop events.
 */
export function verifyGhlSignature(raw: Buffer, signature: string | undefined, keys: KeyObject[]): boolean {
  if (!signature || !/^[A-Za-z0-9+/=]{40,200}$/.test(signature)) return false;
  const sig = Buffer.from(signature, 'base64');
  return keys.some((key) => {
    try {
      return verify(null, raw, key, sig);
    } catch {
      return false;
    }
  });
}

export async function ghlWebhookRoutes(app: App) {
  const keys = app.deps.config.GHL_WEBHOOK_PUBLIC_KEYS.map((pem) => createPublicKey(pem));
  const { db } = app.deps;

  // Keep the raw bytes for signature verification; this parser is scoped to this plugin only.
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/webhooks/ghl', { config: { rateLimit: { max: 1200, timeWindow: '1 minute' } } }, async (req, reply) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !verifyGhlSignature(raw, req.headers['x-ghl-signature'] as string | undefined, keys)) {
      req.log.warn({ event: 'ghl.webhook.rejected' }, 'webhook signature verification failed');
      return reply.status(401).send({ error: { code: 'unauthenticated', message: 'Invalid signature' } });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.status(400).send({ error: { code: 'bad_request', message: 'Body is not JSON' } });
    }
    const eventType = String(payload.type ?? 'unknown');
    const locationId = typeof payload.locationId === 'string' ? payload.locationId : null;
    // Replay / duplicate protection: GHL retries deliveries; the webhook ID (or body hash) is unique per event.
    const eventKey = typeof payload.webhookId === 'string' ? payload.webhookId : sha256(raw);
    const conn = locationId ? await db.integrationConnection.findFirst({ where: { provider: 'ghl', locationId } }) : null;

    const inserted = await db.$transaction(async (tx) => {
      const existing = await tx.webhookEvent.findUnique({ where: { provider_eventKey: { provider: 'ghl', eventKey } } });
      if (existing) return false;
      const ev = await tx.webhookEvent.create({
        data: { provider: 'ghl', eventKey, eventType, locationId, workspaceId: conn?.workspaceId ?? null, payload: payload as Prisma.InputJsonObject, status: conn ? 'pending' : 'ignored', error: conn ? null : 'No workspace is connected to this location' },
      });
      if (conn) await enqueue(tx, 'webhook.process', { webhookEventId: ev.id }, { workspaceId: conn.workspaceId });
      return true;
    });
    // Acknowledge only after the event is durably stored (or was already stored).
    return reply.status(200).send({ ok: true, duplicate: !inserted });
  });
}

const CONTACT_EVENTS = new Set(['ContactCreate', 'ContactUpdate', 'ContactDndUpdate', 'ContactTagUpdate']);
const OPPORTUNITY_EVENTS = new Set(['OpportunityCreate', 'OpportunityUpdate', 'OpportunityStageUpdate', 'OpportunityStatusUpdate', 'OpportunityMonetaryValueUpdate']);
const PAYMENT_EVENTS = new Set(['InvoicePaid', 'InvoicePartiallyPaid', 'OrderCreate', 'OrderStatusUpdate']);

/** Background handler for a stored webhook event. Idempotent: re-running it converges to the same state. */
export async function processWebhookEvent(deps: Deps, workspaceId: string, payload: { webhookEventId: string }) {
  const { db } = deps;
  const ev = await db.webhookEvent.findUnique({ where: { id: payload.webhookEventId } });
  if (!ev || ev.workspaceId !== workspaceId) throw new PermanentJobError('Webhook event not found');
  if (ev.status === 'processed' || ev.status === 'ignored') return { skipped: ev.status };
  const body = ev.payload as Record<string, unknown>;
  let outcome = 'ignored';
  let note: string | null = null;

  if (CONTACT_EVENTS.has(ev.eventType)) {
    const conn = await loadConnection(db, workspaceId);
    if (!conn) throw new PermanentJobError('Connection removed');
    const contact = { ...(body as object), id: String(body.id ?? body.contactId ?? '') } as Parameters<typeof applyRemoteContact>[2];
    if (!contact.id) throw new PermanentJobError('Contact event without an ID');
    outcome = await db.$transaction((tx) => applyRemoteContact(tx, conn, contact));
  } else if (OPPORTUNITY_EVENTS.has(ev.eventType)) {
    outcome = await applyRemoteOpportunity(deps, workspaceId, { id: String(body.id ?? ''), pipelineStageId: body.pipelineStageId as string | undefined, status: body.status as string | undefined });
  } else if (PAYMENT_EVENTS.has(ev.eventType)) {
    const contactId = (body.contactId ?? (body.contactDetails as { id?: string } | undefined)?.id) as string | undefined;
    if (contactId) {
      await enqueue(db, 'ghl.payment.verify', { ghlContactId: contactId }, { workspaceId, dedupeKey: `ghl.payment.verify:${contactId}` });
      outcome = 'verification_queued';
    } else note = 'Payment event without a contact ID; nothing to verify';
  } else {
    note = `Event type ${ev.eventType} is not handled`;
  }
  await db.webhookEvent.update({ where: { id: ev.id }, data: { status: outcome === 'ignored' ? 'ignored' : 'processed', processedAt: new Date(), attempts: { increment: 1 }, error: note } });
  return { outcome };
}
