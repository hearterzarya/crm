import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Permission } from '@everthere/shared';
import type { Deps } from './context.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';

export const SESSION_COOKIE = 'et_session';

export async function createSession(deps: Deps, req: FastifyRequest, reply: FastifyReply, userId: string, mfaVerified: boolean) {
  const token = randomToken();
  const { config, db } = deps;
  await db.session.create({
    data: {
      userId,
      tokenHash: sha256(token),
      mfaVerified,
      ip: req.ip,
      userAgent: req.headers['user-agent']?.slice(0, 300) ?? null,
      expiresAt: new Date(Date.now() + config.SESSION_ABSOLUTE_HOURS * 3600_000),
    },
  });
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.APP_ENV === 'production' || config.APP_ENV === 'staging',
    sameSite: 'lax',
    path: '/',
    maxAge: config.SESSION_ABSOLUTE_HOURS * 3600,
  });
}

/** onRequest hook for protected routes: resolves the session, enforces idle/absolute expiry and privileged MFA. */
export function authenticate(deps: Deps) {
  return async (req: FastifyRequest) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) throw new AppError('unauthenticated', 'Sign in to continue');
    const session = await deps.db.session.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: { include: { roles: { include: { role: { include: { permissions: true } } } } } } },
    });
    const now = Date.now();
    const idleLimit = deps.config.SESSION_IDLE_MINUTES * 60_000;
    if (!session || session.revokedAt || session.expiresAt.getTime() < now || now - session.lastSeenAt.getTime() > idleLimit || session.user.status !== 'active') {
      throw new AppError('unauthenticated', 'Your session has expired. Sign in again.');
    }
    if (now - session.lastSeenAt.getTime() > 60_000) {
      await deps.db.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    const roles = session.user.roles.map((r) => r.role);
    const privileged = roles.some((r) => r.privileged);
    const mfaEnabled = !!session.user.mfaEnabledAt;
    req.auth = {
      userId: session.user.id,
      workspaceId: session.user.workspaceId,
      name: session.user.name,
      email: session.user.email,
      sessionId: session.id,
      roles: roles.map((r) => r.key),
      permissions: new Set(roles.flatMap((r) => r.permissions.map((p) => p.permissionKey as Permission))),
      privileged,
      mfaEnabled,
      mfaVerified: session.mfaVerified,
    };
    // Privileged users must enroll in and pass MFA before anything but the auth endpoints is reachable.
    const mfaGateOpen = !privileged || !deps.config.MFA_REQUIRED_FOR_PRIVILEGED || (mfaEnabled && session.mfaVerified);
    if (!mfaGateOpen && !req.url.startsWith('/api/v1/auth/')) {
      throw new AppError('mfa_required', mfaEnabled ? 'Verify your authenticator code to continue' : 'Set up two-factor authentication to continue');
    }
  };
}
