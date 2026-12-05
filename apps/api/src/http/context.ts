import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, RawReplyDefaultExpression, RawRequestDefaultExpression, RawServerDefault } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Permission } from '@everthere/shared';
import type { Db } from '../db.js';
import type { Config } from '../config.js';
import { forbidden } from '../lib/errors.js';

export type AuthState = {
  userId: string;
  workspaceId: string;
  name: string;
  email: string;
  sessionId: string;
  roles: string[];
  permissions: Set<Permission>;
  privileged: boolean;
  mfaEnabled: boolean;
  mfaVerified: boolean;
};

/** Everything a service needs to act on behalf of someone: tenant scope, actor and request trace. */
export type Ctx = {
  workspaceId: string;
  userId: string | null;
  actorType: 'user' | 'system' | 'integration';
  permissions: Set<Permission>;
  ip?: string;
  requestId?: string;
};

export type Deps = { db: Db; config: Config };

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthState | null;
  }
  interface FastifyInstance {
    deps: Deps;
  }
}

export type App = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, ZodTypeProvider>;

export function ctxOf(req: FastifyRequest): Ctx {
  const auth = req.auth;
  if (!auth) throw new Error('ctxOf called on an unauthenticated route');
  return { workspaceId: auth.workspaceId, userId: auth.userId, actorType: 'user', permissions: auth.permissions, ip: req.ip, requestId: req.id };
}

export const systemCtx = (workspaceId: string, actorType: 'system' | 'integration' = 'system'): Ctx => ({
  workspaceId,
  userId: null,
  actorType,
  permissions: new Set(),
});

export const has = (ctx: Pick<Ctx, 'permissions'>, p: Permission) => ctx.permissions.has(p);

/** preValidation hook: passes when the user holds any of the listed permissions. Runs before input validation, so unauthorized callers learn nothing about the schema. */
export function can(...perms: Permission[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    if (!req.auth || !perms.some((p) => req.auth!.permissions.has(p))) throw forbidden();
  };
}
