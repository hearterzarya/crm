import { z } from 'zod';
import { loginInput, passwordPolicy } from '@everthere/shared';
import type { Db } from '../db.js';
import type { App } from '../http/context.js';
import { ctxOf } from '../http/context.js';
import { SESSION_COOKIE, createSession } from '../http/session.js';
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { generateTotpSecret, otpauthUri, verifyTotp } from '../lib/totp.js';
import { audit } from '../domain/audit.js';
import { getBusinessSettings } from '../domain/settings.js';

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Verified against when the email is unknown, so response time does not reveal which accounts exist.
const DUMMY_HASH = hashPassword('not-a-real-password-1');

/** Accepts a TOTP code at most once: the matched time step must be newer than the last one used. */
async function consumeTotp(db: Db, userId: string, secretEnc: string, encryptionKey: string, code: string): Promise<boolean> {
  const step = verifyTotp(decryptSecret(secretEnc, encryptionKey), code);
  if (step === null) return false;
  const res = await db.user.updateMany({ where: { id: userId, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] }, data: { mfaLastStep: step } });
  return res.count === 1;
}

export async function publicAuthRoutes(app: App) {
  const { db, config } = app.deps;

  app.post(
    '/auth/login',
    { schema: { body: loginInput }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { email, password, totp } = req.body;
      const user = await db.user.findUnique({ where: { email: email.toLowerCase() } });
      const invalid = new AppError('unauthenticated', 'Email or password is incorrect');
      if (!user) {
        await verifyPassword(password, await DUMMY_HASH);
        throw invalid;
      }
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        throw new AppError('forbidden', `Too many failed attempts. Try again after ${user.lockedUntil.toISOString()}.`);
      }
      const ctx = { workspaceId: user.workspaceId, userId: user.id, actorType: 'user' as const, permissions: new Set<never>(), ip: req.ip, requestId: req.id };
      if (user.status !== 'active' || !(await verifyPassword(password, user.passwordHash))) {
        const failed = user.failedLogins + 1;
        await db.user.update({
          where: { id: user.id },
          data: { failedLogins: failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null },
        });
        await audit(db, ctx, 'auth.login_failed', 'user', user.id);
        throw invalid;
      }
      const mfaEnabled = !!user.mfaEnabledAt && !!user.mfaSecretEnc;
      if (mfaEnabled) {
        if (!totp) throw new AppError('mfa_required', 'Enter the 6-digit code from your authenticator app', { mfa: 'code_required' });
        if (!(await consumeTotp(db, user.id, user.mfaSecretEnc!, config.ENCRYPTION_KEY, totp))) {
          await audit(db, ctx, 'auth.mfa_failed', 'user', user.id);
          throw new AppError('unauthenticated', 'That code is not valid. Check your authenticator app and try again.');
        }
      }
      await db.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
      await createSession(app.deps, req, reply, user.id, mfaEnabled);
      await audit(db, ctx, 'auth.login', 'user', user.id);
      return { ok: true };
    },
  );
}

export async function authRoutes(app: App) {
  const { db, config } = app.deps;

  app.get('/auth/me', async (req) => {
    const auth = req.auth!;
    const [settings, demo] = await Promise.all([
      getBusinessSettings(db, auth.workspaceId),
      db.systemSetting.findUnique({ where: { workspaceId_key: { workspaceId: auth.workspaceId, key: 'demo_data' } } }),
    ]);
    return {
      id: auth.userId,
      name: auth.name,
      email: auth.email,
      roles: auth.roles,
      permissions: [...auth.permissions],
      mfa: {
        enabled: auth.mfaEnabled,
        verified: auth.mfaVerified,
        required: auth.privileged && config.MFA_REQUIRED_FOR_PRIVILEGED,
      },
      workspace: { id: auth.workspaceId, businessName: settings.businessName, timezone: settings.timezone },
      environment: config.APP_ENV,
      // Synthetic seed data is always labelled in the UI, never shown as real.
      demoData: demo?.value === true,
    };
  });

  app.post('/auth/logout', async (req, reply) => {
    await db.session.update({ where: { id: req.auth!.sessionId }, data: { revokedAt: new Date() } });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post('/auth/mfa/setup', async (req) => {
    const auth = req.auth!;
    if (auth.mfaEnabled) throw new AppError('conflict', 'Two-factor authentication is already enabled');
    const secret = generateTotpSecret();
    await db.user.update({ where: { id: auth.userId }, data: { mfaSecretEnc: encryptSecret(secret, config.ENCRYPTION_KEY) } });
    return { secret, uri: otpauthUri(secret, auth.email) };
  });

  app.post('/auth/mfa/enable', { schema: { body: z.object({ code: z.string() }) } }, async (req) => {
    const auth = req.auth!;
    const user = await db.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (user.mfaEnabledAt) throw new AppError('conflict', 'Two-factor authentication is already enabled');
    if (!user.mfaSecretEnc) throw new AppError('bad_request', 'Start setup first');
    if (!(await consumeTotp(db, user.id, user.mfaSecretEnc, config.ENCRYPTION_KEY, req.body.code))) {
      throw new AppError('validation_failed', 'That code is not valid. Check the time on your phone and try again.');
    }
    await db.$transaction([
      db.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date() } }),
      db.session.update({ where: { id: auth.sessionId }, data: { mfaVerified: true } }),
      db.session.updateMany({ where: { userId: user.id, id: { not: auth.sessionId }, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await audit(db, ctxOf(req), 'auth.mfa_enabled', 'user', user.id);
    return { ok: true };
  });

  /** For sessions created before enrollment finished, or after a step-up prompt. */
  app.post('/auth/mfa/verify', { schema: { body: z.object({ code: z.string() }) }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const auth = req.auth!;
    const user = await db.user.findUniqueOrThrow({ where: { id: auth.userId } });
    if (!user.mfaEnabledAt || !user.mfaSecretEnc) throw new AppError('bad_request', 'Two-factor authentication is not enabled');
    if (!(await consumeTotp(db, user.id, user.mfaSecretEnc, config.ENCRYPTION_KEY, req.body.code))) {
      throw new AppError('validation_failed', 'That code is not valid');
    }
    await db.session.update({ where: { id: auth.sessionId }, data: { mfaVerified: true } });
    return { ok: true };
  });

  app.post(
    '/auth/password',
    { schema: { body: z.object({ current: z.string().min(1), next: passwordPolicy }) }, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req) => {
      const auth = req.auth!;
      const user = await db.user.findUniqueOrThrow({ where: { id: auth.userId } });
      if (!(await verifyPassword(req.body.current, user.passwordHash))) throw new AppError('validation_failed', 'Current password is incorrect');
      await db.$transaction([
        db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(req.body.next), passwordChangedAt: new Date() } }),
        db.session.updateMany({ where: { userId: user.id, id: { not: auth.sessionId }, revokedAt: null }, data: { revokedAt: new Date() } }),
      ]);
      await audit(db, ctxOf(req), 'auth.password_changed', 'user', user.id);
      return { ok: true };
    },
  );
}

