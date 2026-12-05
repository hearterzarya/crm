import { beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/config.js';
import { freshIp, inquiry, login, makeUser, makeWorkspace, PASSWORD, signedIn, startApp, totpNow } from '../helpers.js';

const { app, db } = await startApp();
const post = (url: string, body: unknown, headers: Record<string, string> = {}, remoteAddress = freshIp()) =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, remoteAddress, headers: { origin: config.APP_ORIGIN, 'content-type': 'application/json', ...headers }, payload: JSON.stringify(body) });

describe('authentication', () => {
  let wsId: string;
  beforeAll(async () => {
    wsId = (await makeWorkspace(db)).id;
  });

  it('gives the same answer for an unknown email and a wrong password', async () => {
    const user = await makeUser(db, wsId, 'sales_agent');
    const unknown = await post('/auth/login', { email: 'nobody@example.com', password: PASSWORD });
    const wrong = await post('/auth/login', { email: user.email, password: 'wrong-password-123' });
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(wrong.json().error.message);
  });

  it('locks the account after five failures, even for the right password', async () => {
    const user = await makeUser(db, wsId, 'sales_agent');
    for (let i = 0; i < 5; i++) await post('/auth/login', { email: user.email, password: 'wrong-password-123' });
    const res = await post('/auth/login', { email: user.email, password: PASSWORD });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toMatch(/Too many failed attempts/);
  });

  it('rate-limits login attempts per client address', async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await post('/auth/login', { email: 'nobody@example.com', password: 'x' }, {}, ip)).statusCode);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('sets an HTTP-only, SameSite session cookie that never carries the stored token hash', async () => {
    const user = await makeUser(db, wsId, 'sales_agent');
    const res = await post('/auth/login', { email: user.email, password: PASSWORD });
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const token = cookie.split(';')[0]!.split('=')[1]!;
    const stored = await db.session.findFirst({ where: { userId: user.id } });
    expect(stored?.tokenHash).not.toBe(token);
  });

  it('requires the authenticator code once MFA is enabled', async () => {
    const user = await makeUser(db, wsId, 'admin', { mfa: true });
    const res = await post('/auth/login', { email: user.email, password: PASSWORD });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('mfa_required');
    expect((await post('/auth/login', { email: user.email, password: PASSWORD, totp: '000000' })).statusCode).toBe(401);
    const code = totpNow(user.totpSecret!);
    expect((await post('/auth/login', { email: user.email, password: PASSWORD, totp: code })).statusCode).toBe(200);
    // The same code cannot be replayed while it is still within its validity window.
    expect((await post('/auth/login', { email: user.email, password: PASSWORD, totp: code })).statusCode).toBe(401);
  });

  it('keeps a privileged user without MFA out of business data until they enroll', async () => {
    const user = await makeUser(db, wsId, 'owner');
    const http = await login(app, user);
    expect((await http.get('/auth/me')).status).toBe(200);
    const blocked = await http.get('/leads');
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('mfa_required');
  });

  it('rejects requests after logout', async () => {
    const { http } = await signedIn(app, db, wsId, 'sales_agent');
    expect((await http.post('/auth/logout')).status).toBe(200);
    expect((await http.get('/auth/me')).status).toBe(401);
  });

  it('rejects state changes from another origin', async () => {
    const { http } = await signedIn(app, db, wsId, 'sales_manager');
    const me = await http.get('/auth/me');
    expect(me.status).toBe(200);
    const res = await app.inject({ method: 'POST', url: '/api/v1/leads', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, payload: '{}' });
    expect(res.statusCode).toBe(403);
  });
});

describe('authorization and tenant isolation', () => {
  it('enforces role permissions on the server', async () => {
    const ws = await makeWorkspace(db);
    const viewer = await signedIn(app, db, ws.id, 'read_only');
    expect((await viewer.http.post('/leads', inquiry())).status).toBe(403);
    expect((await viewer.http.get('/customers')).status).toBe(403);
    expect((await viewer.http.get('/users')).status).toBe(403);
    const marketing = await signedIn(app, db, ws.id, 'marketing_manager');
    expect((await marketing.http.get('/audit-logs')).status).toBe(403);
    expect((await marketing.http.put('/settings/business', {})).status).toBe(403);
  });

  it('shows agents only the leads assigned to them', async () => {
    const ws = await makeWorkspace(db);
    const manager = await signedIn(app, db, ws.id, 'sales_manager');
    const agent = await signedIn(app, db, ws.id, 'sales_agent');
    const mine = (await manager.http.post('/leads', inquiry())).body;
    const other = (await manager.http.post('/leads', inquiry())).body;
    expect((await manager.http.post('/leads/assign', { leadIds: [mine.leadId], assigneeId: agent.user.id })).body.assigned).toEqual([mine.leadId]);
    const list = await agent.http.get('/leads');
    expect(list.body.items.map((l: { id: string }) => l.id)).toEqual([mine.leadId]);
    expect((await agent.http.get(`/leads/${other.leadId}`)).status).toBe(404);
  });

  it('never returns another workspace’s records', async () => {
    const a = await makeWorkspace(db);
    const b = await makeWorkspace(db);
    const inA = await signedIn(app, db, a.id, 'sales_manager');
    const inB = await signedIn(app, db, b.id, 'sales_manager');
    const created = (await inA.http.post('/leads', inquiry())).body;
    expect((await inB.http.get(`/leads/${created.leadId}`)).status).toBe(404);
    expect((await inB.http.get(`/customers/${created.customerId}`)).status).toBe(404);
    expect((await inB.http.post(`/customers/${created.customerId}/notes`, { body: 'x' })).status).toBe(404);
    expect((await inB.http.get('/leads')).body.total).toBe(0);
    // Assigning a lead to a user from another workspace is refused.
    const res = await inA.http.post('/leads/assign', { leadIds: [created.leadId], assigneeId: inB.user.id });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('masks contact details for roles without PII access', async () => {
    const ws = await makeWorkspace(db);
    const admin = await signedIn(app, db, ws.id, 'admin');
    const created = (await admin.http.post('/leads', inquiry({ phone: '+12025550142' }))).body;
    const roles = (await admin.http.get('/roles')).body.roles as { id: string; key: string; permissions: string[] }[];
    const support = roles.find((r) => r.key === 'support_agent')!;
    const res = await admin.http.put(`/roles/${support.id}/permissions`, { permissions: support.permissions.filter((p) => p !== 'customers.view_pii') });
    expect(res.status).toBe(200);
    const agent = await signedIn(app, db, ws.id, 'support_agent');
    const c = await agent.http.get(`/customers/${created.customerId}`);
    expect(c.status).toBe(200);
    expect(JSON.stringify(c.body)).not.toContain('2025550142');
    expect(c.body.contactMethods[0].value).toBe('•••-•••-0142');
  });

  it('never exposes password hashes, MFA secrets or session tokens', async () => {
    const ws = await makeWorkspace(db);
    const admin = await signedIn(app, db, ws.id, 'admin');
    const body = JSON.stringify((await admin.http.get('/users')).body) + JSON.stringify((await admin.http.get('/auth/me')).body);
    for (const field of ['passwordHash', 'mfaSecretEnc', 'tokenHash', 'scrypt']) expect(body).not.toContain(field);
  });
});
