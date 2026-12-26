import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../db.js';

export type Topic =
  | 'ghl.contact.push'
  | 'ghl.opportunity.push'
  | 'ghl.import.contacts'
  | 'ghl.import.opportunities'
  | 'ghl.import.calls'
  | 'ghl.reconcile'
  | 'ghl.payment.verify'
  | 'webhook.process'
  | 'workflow.trigger'
  | 'import.process'
  | 'scoring.recalculate'
  | 'refinery.inspect'
  | 'refinery.process'
  | 'refinery.export'
  | 'refinery.sync';

/**
 * Enqueues work in the caller's transaction, so the job exists if and only if the change committed.
 * A dedupeKey makes the enqueue idempotent while an earlier job with the same key is still pending; keys starting
 * with "once:" are kept after completion so scheduled work runs at most once per key.
 */
export function enqueue(
  tx: Tx,
  topic: Topic,
  payload: Prisma.InputJsonObject,
  opts: { workspaceId?: string | null; dedupeKey?: string; delayMs?: number; held?: boolean } = {},
) {
  const data = {
    topic,
    payload,
    workspaceId: opts.workspaceId ?? null,
    dedupeKey: opts.dedupeKey ?? null,
    status: opts.held ? 'held' : 'pending',
    availableAt: new Date(Date.now() + (opts.delayMs ?? 0)),
  };
  if (!opts.dedupeKey) return tx.outboxEvent.create({ data });
  return tx.outboxEvent.upsert({ where: { dedupeKey: opts.dedupeKey }, create: data, update: {} });
}
