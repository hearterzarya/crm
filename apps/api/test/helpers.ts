import { randomUUID } from 'node:crypto';
import { afterAll } from 'vitest';
import { config } from '../src/config.js';
import { createPrisma, type Db } from '../src/db.js';
import { buildApp } from '../src/http/app.js';
import type { App } from '../src/http/context.js';
import { encryptSecret, hashPassword } from '../src/lib/crypto.js';
import { base32Decode, generateTotpSecret, hotp } from '../src/lib/totp.js';
import { bootstrap } from '../prisma/seed.js';

export const PASSWORD = 'correct-horse-battery-9';
const passwordHash = hashPassword(PASSWORD);

/** One app + Prisma client per test file, closed automatically. */
export async function startApp(): Promise<{ app: App; db: Db }> {
  const db = createPrisma(config.DATABASE_URL);
  const app = await buildApp({ db, config });
  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });
  return { app, db };
}

export async function makeWorkspace(db: Db) {
  const slug = `t-${randomUUID().slice(0, 8)}`;
  return bootstrap(db, { workspaceName: `Test ${slug}`, slug, ownerEmail: `owner-${slug}@example.com`, ownerPassword: PASSWORD });
}

export type TestUser = { id: string; email: string; totpSecret: string | null };

export async function makeUser(db: Db, workspaceId: string, role: string, opts: { mfa?: boolean } = {}): Promise<TestUser> {
  const email = `${role}-${randomUUID().slice(0, 8)}@example.com`;
  const roleRow = await db.role.findUniqueOrThrow({ where: { workspaceId_key: { workspaceId, key: role } } });
  const totpSecret = opts.mfa ? generateTotpSecret() : null;
  const user = await db.user.create({
    data: {
      workspaceId,
      email,
      name: `Test ${role}`,
      passwordHash: await passwordHash,
      ...(totpSecret ? { mfaSecretEnc: encryptSecret(totpSecret, config.ENCRYPTION_KEY), mfaEnabledAt: new Date() } : {}),
      roles: { create: { roleId: roleRow.id } },
    },
  });
  return { id: user.id, email, totpSecret };
}

export const totpNow = (secret: string) => hotp(base32Decode(secret), Math.floor(Date.now() / 30_000));

/** A logged-in HTTP client bound to one session cookie. */
export type Client = ReturnType<typeof clientFor>;
export function clientFor(app: App, cookie: string) {
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { cookie, origin: config.APP_ORIGIN, ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });
    return { status: res.statusCode, body: res.body ? safeJson(res.body) : null, raw: res.body, headers: res.headers };
  };
  return {
    cookie,
    get: (url: string) => send('GET', url),
    post: (url: string, body: unknown = {}) => send('POST', url, body),
    put: (url: string, body: unknown) => send('PUT', url, body),
    patch: (url: string, body: unknown) => send('PATCH', url, body),
    del: (url: string) => send('DELETE', url),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: test responses are asserted field by field; typing each body adds nothing.
function safeJson(body: string): any {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

/** A distinct client address per call, so per-IP login rate limits do not couple unrelated tests. */
let ipSeq = 0;
export const freshIp = () => `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;

export async function login(app: App, user: TestUser) {
  const res = await app.inject({
    method: 'POST',
    remoteAddress: freshIp(),
    url: '/api/v1/auth/login',
    headers: { origin: config.APP_ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify({ email: user.email, password: PASSWORD, ...(user.totpSecret ? { totp: totpNow(user.totpSecret) } : {}) }),
  });
  if (res.statusCode !== 200) throw new Error(`login failed for ${user.email}: ${res.statusCode} ${res.body}`);
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return clientFor(app, cookie);
}

export async function signedIn(app: App, db: Db, workspaceId: string, role: string) {
  const privileged = role === 'owner' || role === 'admin';
  const user = await makeUser(db, workspaceId, role, { mfa: privileged });
  return { user, http: await login(app, user) };
}

export const nowIso = () => new Date().toISOString();

let seq = 0;
/** A minimal callback inquiry with documented phone consent, as a customer would submit it. */
export function inquiry(overrides: Record<string, unknown> = {}) {
  const n = seq++ % 100;
  return {
    firstName: 'Test',
    lastName: `Customer${n}`,
    phone: `+1202555${String(100 + n).padStart(4, '0')}`,
    state: 'NY',
    requestedService: 'slow_computer',
    callbackRequested: true,
    origin: 'callback_request',
    consents: [{ channel: 'phone', purpose: 'callback', status: 'granted', source: 'inbound_call', evidence: 'Customer asked for a callback on an inbound call', capturedAt: nowIso() }],
    ...overrides,
  };
}
