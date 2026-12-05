import { beforeAll, describe, expect, it } from 'vitest';
import { inquiry, nowIso, signedIn, startApp, type Client } from '../helpers.js';
import { makeWorkspace } from '../helpers.js';

const { app, db } = await startApp();
let ws: { id: string };
let manager: Client;
let admin: Client;

beforeAll(async () => {
  ws = await makeWorkspace(db);
  manager = (await signedIn(app, db, ws.id, 'sales_manager')).http;
  admin = (await signedIn(app, db, ws.id, 'admin')).http;
});

const range = () => `from=${encodeURIComponent(new Date(Date.now() - 864e5).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}`;

describe('opt-out and suppression', () => {
  it('cascades an opt-out to every channel and pushes DND to GoHighLevel', async () => {
    const lead = (await manager.post('/leads', inquiry({ email: 'optout1@example.com' }))).body;
    expect(await db.task.count({ where: { customerId: lead.customerId, type: 'callback', status: 'open' } })).toBe(1);

    expect((await manager.post(`/customers/${lead.customerId}/opt-out`, { note: 'Asked to stop calls' })).status).toBe(200);

    const customer = await db.customer.findUniqueOrThrow({ where: { id: lead.customerId } });
    expect(customer.doNotContact).toBe(true);
    const supp = await db.suppressionRecord.findMany({ where: { workspaceId: ws.id, liftedAt: null, OR: [{ customerId: lead.customerId }, { value: { in: ['optout1@example.com'] } }] } });
    expect(supp.map((s) => s.scope).sort()).toEqual(['customer', 'email', 'phone']);
    expect((await db.lead.findUniqueOrThrow({ where: { id: lead.leadId } })).status).toBe('do_not_contact');
    expect(await db.task.count({ where: { customerId: lead.customerId, type: 'callback', status: 'open' } })).toBe(0);
    const dnd = await db.outboxEvent.findFirst({ where: { workspaceId: ws.id, topic: 'ghl.contact.push', payload: { path: ['customerId'], equals: lead.customerId } }, orderBy: { createdAt: 'desc' } });
    expect(dnd?.payload).toMatchObject({ dnd: true });
  });

  it('keeps a returning inquiry from a suppressed number blocked', async () => {
    const first = (await manager.post('/leads', inquiry({ phone: '+12025550177' }))).body;
    await manager.post(`/customers/${first.customerId}/opt-out`, {});
    const again = (await manager.post('/leads', inquiry({ phone: '+12025550177' }))).body;
    expect(again.customerId).toBe(first.customerId);
    expect(again.eligibility.eligible).toBe(false);
    const check = await manager.post('/calls/check', { customerId: first.customerId });
    expect(check.body.eligible).toBe(false);
  });

  it('flags and reports an outbound call logged to an ineligible customer', async () => {
    const lead = (await manager.post('/leads', inquiry())).body;
    await manager.post(`/customers/${lead.customerId}/opt-out`, {});
    const call = await manager.post('/calls', { customerId: lead.customerId, direction: 'outbound', disposition: 'answered', startedAt: nowIso() });
    expect(call.status).toBe(201);
    expect(await db.auditLog.count({ where: { workspaceId: ws.id, action: 'call.logged_while_ineligible', entityId: lead.customerId } })).toBe(1);
  });

  it('only lets administrators lift a restriction, and only with a reason', async () => {
    const lead = (await manager.post('/leads', inquiry())).body;
    await manager.post(`/customers/${lead.customerId}/opt-out`, {});
    const supp = await db.suppressionRecord.findFirstOrThrow({ where: { customerId: lead.customerId, scope: 'customer', liftedAt: null } });
    expect((await manager.post(`/suppressions/${supp.id}/lift`, { reason: 'Customer called back and asked for help' })).status).toBe(403);
    expect((await admin.post(`/suppressions/${supp.id}/lift`, { reason: 'short' })).status).toBe(422);
    expect((await admin.post(`/suppressions/${supp.id}/lift`, { reason: 'Customer called back and asked for help, recorded on call' })).status).toBe(200);
  });

  it('refuses to bulk-assign leads that fail the eligibility gate', async () => {
    const ok = (await manager.post('/leads', inquiry())).body;
    const blocked = (await manager.post('/leads', inquiry())).body;
    await manager.post(`/customers/${blocked.customerId}/opt-out`, {});
    const agent = await signedIn(app, db, ws.id, 'sales_agent');
    const res = await manager.post('/leads/assign', { leadIds: [ok.leadId, blocked.leadId], assigneeId: agent.user.id });
    expect(res.body.assigned).toEqual([ok.leadId]);
    expect(res.body.skipped.map((s: { leadId: string }) => s.leadId)).toEqual([blocked.leadId]);
  });
});

describe('append-only records', () => {
  it('rejects edits to the audit log and consent history at the database level', async () => {
    const lead = (await manager.post('/leads', inquiry())).body;
    await expect(db.$executeRaw`UPDATE audit_logs SET action = 'tampered' WHERE "workspaceId" = ${ws.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`DELETE FROM audit_logs WHERE "workspaceId" = ${ws.id}::uuid`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE consent_records SET status = 'granted' WHERE "customerId" = ${lead.customerId}::uuid`).rejects.toThrow();
  });
});

describe('payments and revenue', () => {
  it('counts only verified collected money, net of refunds', async () => {
    const ws2 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws2.id, 'admin')).http;
    const lead = (await http.post('/leads', inquiry())).body;
    const pay = (extra: Record<string, unknown>) => ({ customerId: lead.customerId, serviceName: 'Tune-up', amountMinor: 10_000, processor: 'manual', externalTransactionId: `T-${Math.random()}`, verificationSource: 'manual_verified', verificationNote: 'Checked processor dashboard', paidAt: nowIso(), ...extra });

    expect((await http.post('/payments', { ...pay({ status: 'paid' }), verificationNote: '' })).status).toBe(422);
    const paid = await http.post('/payments', pay({ status: 'paid' }));
    expect(paid.status).toBe(201);
    expect((await http.post('/payments', pay({ status: 'pending', paidAt: null }))).status).toBe(201);
    // The same processor transaction cannot be recorded twice.
    expect((await http.post('/payments', pay({ status: 'paid', externalTransactionId: paid.body.externalTransactionId }))).status).toBe(409);
    expect((await http.post(`/payments/${paid.body.id}/refunds`, { amountMinor: 2_500, kind: 'refund', reason: 'Partial refund', occurredAt: nowIso() })).status).toBe(201);
    expect((await http.post(`/payments/${paid.body.id}/refunds`, { amountMinor: 8_000, kind: 'refund', reason: 'Too much', occurredAt: nowIso() })).status).toBe(422);

    const dash = await http.get(`/dashboard?${range()}`);
    expect(dash.status).toBe(200);
    expect(dash.body.metrics.verifiedRevenue).toEqual({ grossMinor: 10_000, netMinor: 7_500 });
    expect(dash.body.metrics.refunds).toEqual({ refundMinor: 2_500, chargebackMinor: 0 });
    expect((await db.payment.findUniqueOrThrow({ where: { id: paid.body.id } })).status).toBe('partially_refunded');
  });

  it('never creates a payment when a deal is closed as won', async () => {
    const lead = (await manager.post('/leads', inquiry())).body;
    const opp = (await manager.post('/opportunities', { customerId: lead.customerId, leadId: lead.leadId, name: 'Setup', valueMinor: 9_900 })).body;
    await manager.post('/calls', { customerId: lead.customerId, direction: 'outbound', disposition: 'consultation_completed', startedAt: nowIso() });
    const won = await manager.post(`/opportunities/${opp.id}/move`, { stageKey: 'closed_won', version: opp.version });
    expect(won.status).toBe(200);
    expect(await db.payment.count({ where: { customerId: lead.customerId } })).toBe(0);
  });

  it('hides revenue from roles without revenue access', async () => {
    const agent = await signedIn(app, db, ws.id, 'sales_agent');
    const dash = await agent.http.get(`/dashboard?${range()}`);
    expect(dash.status).toBe(200);
    expect(dash.body.metrics.verifiedRevenue).toBeNull();
    expect((await agent.http.get('/payments')).status).toBe(403);
  });
});

describe('scheduling', () => {
  it('refuses double-booking an agent', async () => {
    const lead = (await manager.post('/leads', inquiry())).body;
    const lead2 = (await manager.post('/leads', inquiry())).body;
    const agent = await signedIn(app, db, ws.id, 'sales_agent');
    const start = new Date(Date.now() + 5 * 864e5);
    start.setUTCHours(16, 0, 0, 0);
    const body = { customerId: lead.customerId, agentId: agent.user.id, title: 'Consult', startsAt: start.toISOString(), durationMinutes: 60, timezone: 'America/New_York' };
    expect((await manager.post('/appointments', body)).status).toBe(201);
    const clash = await manager.post('/appointments', { ...body, customerId: lead2.customerId, startsAt: new Date(start.getTime() + 15 * 60_000).toISOString() });
    expect(clash.status).toBe(409);
    const after = await manager.post('/appointments', { ...body, customerId: lead2.customerId, startsAt: new Date(start.getTime() + 60 * 60_000).toISOString() });
    expect(after.status).toBe(201);
  });
});
