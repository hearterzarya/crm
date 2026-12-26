import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { buildApp } from '../../src/http/app.js';
import { encryptSecret } from '../../src/lib/crypto.js';
import { claimJobs, runJob } from '../../src/jobs/runner.js';
import { enqueue } from '../../src/domain/outbox.js';
import type { GhlClient } from '../../src/integrations/ghl/client.js';
import { upsertMapping } from '../../src/integrations/ghl/service.js';
import { importCallsPage, importContactsPage, importOpportunitiesPage, pushContact } from '../../src/integrations/ghl/sync.js';
import { inquiry, makeWorkspace, signedIn, startApp, type Client } from '../helpers.js';

const { app, db } = await startApp();
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
// A second app that trusts a test key, so signed deliveries can be produced without GoHighLevel's private key.
const signedApp = await buildApp({ db, config: { ...config, GHL_WEBHOOK_PUBLIC_KEYS: [pem] } });
afterAll(() => signedApp.close());

let ws: { id: string };
let admin: Client;
beforeAll(async () => {
  ws = await makeWorkspace(db);
  admin = (await signedIn(app, db, ws.id, 'admin')).http;
});

/** Runs queued jobs for this workspace until none are due. */
async function drain(deps = { db, config }) {
  for (let i = 0; i < 20; i++) {
    const jobs = await claimJobs(deps, 20);
    if (!jobs.length) return;
    for (const j of jobs) await runJob(deps, j);
  }
}

describe('GoHighLevel webhooks', () => {
  const deliver = (target: typeof app, body: object, signature?: string) => {
    const raw = Buffer.from(JSON.stringify(body));
    return target.inject({ method: 'POST', url: '/api/v1/webhooks/ghl', headers: { 'content-type': 'application/json', ...(signature !== undefined ? { 'x-ghl-signature': signature } : {}) }, payload: raw });
  };
  const signed = (body: object) => sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64');

  it('rejects unsigned and forged deliveries without storing them', async () => {
    const body = { type: 'ContactCreate', locationId: 'loc-forged', webhookId: 'wh-forged' };
    expect((await deliver(app, body)).statusCode).toBe(401);
    expect((await deliver(app, body, signed(body))).statusCode).toBe(401); // production keys do not know the test key
    expect((await deliver(signedApp, { ...body, extra: 1 }, signed(body))).statusCode).toBe(401); // body altered after signing
    expect(await db.webhookEvent.count({ where: { eventKey: 'wh-forged' } })).toBe(0);
  });

  it('stores a verified delivery once, however many times it is retried', async () => {
    const body = { type: 'ContactUpdate', locationId: 'loc-none', webhookId: 'wh-dup-1', id: 'c1' };
    const first = await deliver(signedApp, body, signed(body));
    const second = await deliver(signedApp, body, signed(body));
    expect(first.json()).toEqual({ ok: true, duplicate: false });
    expect(second.json()).toEqual({ ok: true, duplicate: true });
    const stored = await db.webhookEvent.findMany({ where: { eventKey: 'wh-dup-1' } });
    expect(stored).toHaveLength(1);
    // No workspace is connected to this location, so it is kept for review but not processed.
    expect(stored[0]!.status).toBe('ignored');
  });
});

describe('signed inquiry intake', () => {
  it('accepts a correctly signed form submission once and records web consent evidence', async () => {
    const secret = 'inquiry-secret-for-tests-0123456789';
    const source = await db.leadSource.create({
      data: { workspaceId: ws.id, name: 'Website form', kind: 'website_form', accessMethod: 'webhook', authorizationStatus: 'approved', termsReviewStatus: 'approved', ingestSecretEnc: encryptSecret(secret, config.ENCRYPTION_KEY) },
    });
    const body = Buffer.from(
      JSON.stringify({
        firstName: 'Web',
        lastName: 'Visitor',
        phone: '+12025550161',
        state: 'NY',
        service: 'wifi',
        callbackRequested: true,
        consent: { channels: ['phone'], text: 'I agree to be called back about my request.', formUrl: 'https://everthereit.com/help', capturedAt: new Date().toISOString() },
      }),
    );
    const send = (sig: string) => app.inject({ method: 'POST', url: `/api/v1/webhooks/inquiries/${source.id}`, headers: { 'content-type': 'application/json', 'x-everthere-signature': sig }, payload: body });
    const good = createHmac('sha256', secret).update(body).digest('hex');

    expect((await send('0'.repeat(64))).statusCode).toBe(401);
    const res = await send(good);
    expect(res.statusCode).toBe(201);
    const replay = await send(good);
    expect(replay.json()).toEqual({ ok: true, duplicate: true });
    expect(await db.lead.count({ where: { sourceId: source.id } })).toBe(1);
    const consent = await db.consentRecord.findFirstOrThrow({ where: { customer: { leads: { some: { id: res.json().leadId } } } } });
    expect(consent.source).toBe('web_form');
    expect(consent.evidence).toContain('https://everthereit.com/help');
  });
});

describe('background jobs', () => {
  it('holds GoHighLevel pushes while the integration is not connected', async () => {
    const lead = (await admin.post('/leads', inquiry())).body;
    await drain();
    const job = await db.outboxEvent.findFirstOrThrow({ where: { workspaceId: ws.id, topic: 'ghl.contact.push', payload: { path: ['customerId'], equals: lead.customerId } } });
    expect(job.status).toBe('held');
    expect(job.lastError).toMatch(/not configured/);
  });

  it('marks the connection invalid and alerts admins when GoHighLevel rejects the token', async () => {
    const ws2 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws2.id, 'admin')).http;
    await db.integrationConnection.create({
      data: { workspaceId: ws2.id, provider: 'ghl', name: 'GoHighLevel', authMethod: 'private_token', locationId: 'loc-test', secretEnc: encryptSecret('pit-revoked', config.ENCRYPTION_KEY), secretLast4: 'oked', status: 'connected', settings: { pipelineId: null, outboundContacts: true } },
    });
    const lead = (await http.post('/leads', inquiry())).body;
    await db.outboxEvent.updateMany({ where: { workspaceId: ws2.id }, data: { status: 'done' } });
    await enqueue(db, 'ghl.contact.push', { customerId: lead.customerId }, { workspaceId: ws2.id });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await drain({ db, config: { ...config, GHL_WRITES_ENABLED: true } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).toHaveBeenCalled();
    expect((await db.integrationConnection.findFirstOrThrow({ where: { workspaceId: ws2.id } })).status).toBe('invalid_credentials');
    const job = await db.outboxEvent.findFirstOrThrow({ where: { workspaceId: ws2.id, topic: 'ghl.contact.push' }, orderBy: { createdAt: 'desc' } });
    expect(['failed', 'dead']).toContain(job.status);
    expect(await db.notification.count({ where: { workspaceId: ws2.id, type: 'integration.failed' } })).toBeGreaterThan(0);
  });

  it('never sends writes to GoHighLevel when writes are disabled for the environment', async () => {
    const ws3 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws3.id, 'admin')).http;
    await db.integrationConnection.create({
      data: { workspaceId: ws3.id, provider: 'ghl', name: 'GoHighLevel', authMethod: 'private_token', locationId: 'loc-test-3', secretEnc: encryptSecret('pit-x', config.ENCRYPTION_KEY), secretLast4: 'it-x', status: 'connected', settings: { pipelineId: null, outboundContacts: true } },
    });
    await http.post('/leads', inquiry());
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await drain();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const job = await db.outboxEvent.findFirstOrThrow({ where: { workspaceId: ws3.id, topic: 'ghl.contact.push' } });
    expect(job.status).toBe('held');
    expect(job.lastError).toMatch(/GHL_WRITES_ENABLED=false/);
  });

  it('pushes tags added after a contact was first linked, and skips unchanged contacts', async () => {
    const ws4 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws4.id, 'admin')).http;
    const conn = await db.integrationConnection.create({
      data: { workspaceId: ws4.id, provider: 'ghl', name: 'GoHighLevel', authMethod: 'private_token', locationId: 'loc-test-4', secretEnc: encryptSecret('pit-y', config.ENCRYPTION_KEY), secretLast4: 'it-y', status: 'connected', settings: { pipelineId: null, outboundContacts: true } },
    });
    const lead = (await http.post('/leads', inquiry())).body;
    await upsertMapping(db, conn, 'customer', lead.customerId, 'ghl-contact-4');
    const ghl = { updateContact: vi.fn(async () => ({ contact: { id: 'ghl-contact-4' } })), addTags: vi.fn(async () => ({ tags: [] })) };
    const deps = { db, config: { ...config, GHL_WRITES_ENABLED: true } };
    const push = () => pushContact(deps, ws4.id, { customerId: lead.customerId }, ghl as unknown as GhlClient);

    await push();
    expect(ghl.updateContact).toHaveBeenCalledTimes(1);
    expect(ghl.addTags).not.toHaveBeenCalled();

    await db.customer.update({ where: { id: lead.customerId }, data: { tags: ['membership'] } });
    await push();
    expect(ghl.updateContact).toHaveBeenCalledTimes(2);
    expect(ghl.addTags).toHaveBeenCalledWith('ghl-contact-4', ['membership']);

    expect(await push()).toEqual({ skipped: 'unchanged' });
    expect(ghl.updateContact).toHaveBeenCalledTimes(2);
  });

  it('imports contacts with custom field mapping, opportunities, and deduplicated call activity without granting consent', async () => {
    const wsSync = await makeWorkspace(db);
    const http = (await signedIn(app, db, wsSync.id, 'admin')).http;
    const conn = await db.integrationConnection.create({
      data: {
        workspaceId: wsSync.id,
        provider: 'ghl',
        name: 'GoHighLevel',
        authMethod: 'private_token',
        locationId: 'loc-sync-1',
        secretEnc: encryptSecret('pit-sync', config.ENCRYPTION_KEY),
        secretLast4: 'sync',
        status: 'connected',
        settings: {
          pipelineId: 'pip-1',
          stageMapping: { qualified: 'st-1' },
          userMapping: {},
          customFieldMapping: { cf_reason: 'customer.note', cf_state: 'customer.state' },
          outboundContacts: false,
          outboundOpportunities: false,
          autoSyncEnabled: true,
          autoSyncIntervalHours: 6,
          syncOpportunities: true,
          syncCalls: true,
          importBatchSize: 100,
        },
      },
    });

    const ghl = {
      searchContacts: vi.fn(async () => ({
        total: 1,
        contacts: [
          {
            id: 'ghl-c1',
            firstName: 'Sam',
            lastName: 'Sync',
            phone: '+12025550177',
            dnd: true,
            tags: ['vip'],
            customFields: [
              { id: 'cf_reason', fieldValue: 'Printer issue' },
              { id: 'cf_state', fieldValue: 'TX' },
            ],
          },
        ],
      })),
      searchOpportunities: vi.fn(async () => ({
        meta: { total: 1 },
        opportunities: [
          { id: 'ghl-opp-1', name: 'Printer Repair', monetaryValue: 149, pipelineId: 'pip-1', pipelineStageId: 'st-1', status: 'open', contactId: 'ghl-c1' },
        ],
      })),
      exportCallMessages: vi.fn(async () => ({
        total: 1,
        nextCursor: null,
        messages: [
          { id: 'ghl-call-1', direction: 'inbound', status: 'voicemail', messageType: 'TYPE_CALL', contactId: 'ghl-c1', dateAdded: '2026-12-05T10:00:00.000Z', meta: { call: { duration: 12, status: 'voicemail' } } },
        ],
      })),
    } as unknown as GhlClient;

    const cJob = await db.syncJob.create({ data: { workspaceId: wsSync.id, connectionId: conn.id, kind: 'contact_import' } });
    await importContactsPage({ db, config }, wsSync.id, { syncJobId: cJob.id }, ghl);
    const cust = await db.customer.findFirstOrThrow({ where: { workspaceId: wsSync.id } });
    expect(cust.state).toBe('TX');
    expect(cust.doNotContact).toBe(true);
    expect(cust.tags).toEqual(['vip']);
    expect(await db.consentRecord.count({ where: { customerId: cust.id, status: 'granted' } })).toBe(0);
    expect(await db.consentRecord.count({ where: { customerId: cust.id, status: 'revoked' } })).toBe(12);
    expect(await db.customerNote.count({ where: { customerId: cust.id } })).toBe(1);

    const oJob = await db.syncJob.create({ data: { workspaceId: wsSync.id, connectionId: conn.id, kind: 'opportunity_import' } });
    await importOpportunitiesPage({ db, config }, wsSync.id, { syncJobId: oJob.id }, ghl);
    const opp = await db.opportunity.findFirstOrThrow({ where: { workspaceId: wsSync.id } });
    expect(opp.stageKey).toBe('qualified');
    expect(opp.valueMinor).toBe(14900);

    const callJob1 = await db.syncJob.create({ data: { workspaceId: wsSync.id, connectionId: conn.id, kind: 'call_import' } });
    await importCallsPage({ db, config }, wsSync.id, { syncJobId: callJob1.id }, ghl);
    const callJob2 = await db.syncJob.create({ data: { workspaceId: wsSync.id, connectionId: conn.id, kind: 'call_import' } });
    await importCallsPage({ db, config }, wsSync.id, { syncJobId: callJob2.id }, ghl);
    expect(await db.callActivity.count({ where: { workspaceId: wsSync.id, source: 'ghl', externalId: 'ghl-call-1' } })).toBe(1);

    const disc = await http.post('/integrations/ghl/disconnect', {});
    expect(disc.status).toBe(200);
    const reloaded = await db.integrationConnection.findUniqueOrThrow({ where: { id: conn.id } });
    expect(reloaded.status).toBe('not_configured');
    expect(reloaded.secretEnc).toBeNull();
  });
});

describe('automation', () => {
  it('rolls back every action of a run when one action fails, so a retry cannot duplicate work', async () => {
    const ws5 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws5.id, 'admin')).http;
    const wf = await http.post('/workflows', {
      name: 'Task then broken tag',
      trigger: 'lead.created',
      definition: { conditions: [], actions: [{ type: 'create_task', params: { title: 'Workflow follow-up' } }, { type: 'add_tag', params: { tag: '' } }] },
    });
    expect(wf.status).toBe(201);
    expect((await http.post(`/workflows/${wf.body.id}/publish`, {})).status).toBe(200);

    await http.post('/leads', inquiry());
    await drain();

    const run = await db.workflowExecution.findFirstOrThrow({ where: { workflowId: wf.body.id, isTest: false } });
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/Missing tag/);
    expect(await db.task.count({ where: { workspaceId: ws5.id, title: 'Workflow follow-up' } })).toBe(0);
  });
});

describe('imports', () => {
  const upload = (cookie: string, name: string, content: string) => {
    const boundary = 'testboundary42';
    const payload = [`--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${name}"`, 'Content-Type: text/csv', '', content, `--${boundary}--`, ''].join('\r\n');
    return app.inject({ method: 'POST', url: '/api/v1/imports', headers: { cookie, origin: config.APP_ORIGIN, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  };

  it('dry-runs, needs confirmation, then imports only valid, non-duplicate rows as unverified leads', async () => {
    const ws4 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws4.id, 'admin')).http;
    await http.post('/leads', inquiry({ phone: '+12025550190' }));

    const csv = ['First,Last,Phone,Email,State', 'Ann,One,(202) 555-0191,,NY', 'Bob,Two,not-a-phone,,NY', 'Cat,Three,202-555-0190,,NY'].join('\n');
    const uploaded = await upload(http.cookie, 'contacts.csv', csv);
    expect(uploaded.statusCode).toBe(201);
    const jobId = uploaded.json().id as string;

    const mapping = { firstName: 'First', lastName: 'Last', phone: 'Phone', email: 'Email', state: 'State' };
    expect((await http.put(`/imports/${jobId}/mapping`, { mapping, provenance: 'short', consentBasis: 'none' })).status).toBe(422);
    const totals = await http.put(`/imports/${jobId}/mapping`, { mapping, provenance: 'Exported from our own support inbox; these customers asked for help', consentBasis: 'none' });
    expect(totals.status).toBe(200);
    expect(totals.body).toMatchObject({ rows: 3, valid: 1, invalid: 1, duplicates: 1 });
    expect(await db.lead.count({ where: { workspaceId: ws4.id, origin: 'import' } })).toBe(0);

    expect((await http.post(`/imports/${jobId}/confirm`)).status).toBe(200);
    await drain();
    const imported = await db.lead.findMany({ where: { workspaceId: ws4.id, origin: 'import' } });
    expect(imported).toHaveLength(1);
    expect(imported[0]!.status).toBe('pending_verification');
    // Without documented consent, imported people are not contactable.
    expect(await db.consentRecord.count({ where: { customerId: imported[0]!.customerId } })).toBe(0);

    const issues = await http.get(`/imports/${jobId}/errors.csv`);
    expect(issues.status).toBe(200);
    expect(issues.raw).not.toContain('not-a-phone');
  });

  it('refuses imports from users without the import permission', async () => {
    const ws5 = await makeWorkspace(db);
    const http = (await signedIn(app, db, ws5.id, 'sales_manager')).http;
    expect((await upload(http.cookie, 'x.csv', 'First\nA')).statusCode).toBe(403);
  });
});
