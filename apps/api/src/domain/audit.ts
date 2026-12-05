import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../db.js';
import type { Ctx } from '../http/context.js';

const SENSITIVE = new Set(['value', 'phone', 'email', 'evidence', 'secretEnc', 'passwordHash', 'mfaSecretEnc', 'token']);

/** Field-level change set, with personal values masked. Only fields present in `after` are compared. */
export function changes(before: Record<string, unknown> | null, after: Record<string, unknown>): Prisma.InputJsonObject {
  const out: Record<string, Prisma.InputJsonValue | null> = {};
  for (const [key, next] of Object.entries(after)) {
    const prev = before?.[key];
    if (next === undefined || JSON.stringify(prev) === JSON.stringify(next)) continue;
    out[key] = SENSITIVE.has(key) ? '[changed]' : ({ from: (prev ?? null) as Prisma.InputJsonValue, to: (next ?? null) as Prisma.InputJsonValue } as Prisma.InputJsonValue);
  }
  return out;
}

export function audit(tx: Tx, ctx: Ctx, action: string, entityType: string, entityId: string | null, delta?: Prisma.InputJsonObject) {
  return tx.auditLog.create({
    data: {
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      actorType: ctx.actorType,
      action,
      entityType,
      entityId,
      changes: delta,
      ip: ctx.ip,
      requestId: ctx.requestId,
    },
  });
}
