import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { encryptSecret } from '../../src/lib/crypto.js';
import { claimJobs, runJob } from '../../src/jobs/runner.js';
import { enqueue } from '../../src/domain/outbox.js';
import { inquiry, makeWorkspace, signedIn, startApp, type Client } from '../helpers.js';
import { writeSyntheticCsv } from '../refinery-synthetic.js';

const { app, db } = await startApp();

let ws: { id: string };
let admin: Client;
let agent: Client;
let cookie: string;

async function drain(deps = { db, config }) {
  for (let i = 0; i < 50; i++) {
    const jobs = await claimJobs(deps, 20);
    if (!jobs.length) {
      // Deferred work (a re-run queued behind another) becomes due a few seconds later.
      const later = await db.outboxEvent.findFirst({ where: { status: 'pending', topic: { startsWith: 'refinery.' } }, orderBy: { availableAt: 'asc' } });
      if (!later) return;
      await db.outboxEvent.update({ where: { id: later.id }, data: { availableAt: new Date() } });
      continue;
    }
    for (const j of jobs) await runJob(deps, j);
  }
}

function upload(name: string, content: string | Buffer, as = cookie) {
  const boundary = 'refineryboundary7';
  const head = Buffer.from([`--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${name}"`, 'Content-Type: application/octet-stream', '', ''].join('\r\n'));
  const payload = Buffer.concat([head, Buffer.isBuffer(content) ? content : Buffer.from(content), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return app.inject({ method: 'POST', url: '/api/v1/refinery/uploads', headers: { cookie: as, origin: config.APP_ORIGIN, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
}

const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 864e5).toISOString().slice(0, 10);
const HEADERS = ['Record ID', 'First Name', 'Last Name', 'Company', 'Record Type', 'Phone', 'Email', 'Country', 'State', 'City', 'ZIP', 'Service Needed', 'Inquiry Status', 'Lead Source', 'Inquiry Date', 'Contact Permission', 'Consent Date', 'Consent Source', 'DNC', 'Age'];
const good = (id: string, phone: string, over: Partial<Record<(typeof HEADERS)[number], string>> = {}) => {
  const base: Record<string, string> = {
    'Record ID': id,
    'First Name': `Name${id}`,
    'Last Name': 'Example',
    Company: '',
    'Record Type': 'Individual',
    Phone: `(813) 555-${phone}`,
    Email: `${id.toLowerCase()}@example.com`,
    Country: 'USA',
    State: 'FL',
    City: 'Tampa',
    ZIP: '33602',
    'Service Needed': 'Printer offline',
    'Inquiry Status': 'Callback requested',
    'Lead Source': 'Website form',
    'Inquiry Date': day(10),
    'Contact Permission': 'phone, email',
    'Consent Date': `${day(10)}T15:00:00Z`,
    'Consent Source': 'Website form',
    DNC: 'N',
    Age: '81',
  };
  return HEADERS.map((h) => ({ ...base, ...over })[h] ?? '');
};
const csvLine = (cells: string[]) => cells.map((c) => (/[",\n]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c)).join(',');

const ROWS = [
  good('R1', '0101'), // qualified, 100
  good('R2', '0102', { Company: 'Example Services LLC', 'Record Type': 'Business' }),
  good('R3', '0103', { Company: 'Hope Community Foundation', 'Record Type': 'Nonprofit' }),
  good('R4', '0104', { 'Record Type': '', 'Inquiry Status': 'Inquiry submitted' }), // unknown → reviewed as consumer, 85
  good('R5', '0101', { Email: 'r5@example.com' }), // same phone as R1
  good('R6', '0106', { DNC: 'Y' }),
  good('R7', '0107', { State: 'GA', City: 'Atlanta' }),
  good('R8', '0108', { 'Service Needed': 'Lawn mowing quote' }),
  good('R9', '0109', { 'Inquiry Status': '', 'Lead Source': 'Purchased list', 'Contact Permission': 'phone', 'Consent Source': 'Purchased list' }), // 25 points
  good('R10', '0110', { Phone: '12345', Email: 'nope' }),
  good('R11', '0111', { 'Contact Permission': 'yes', 'Inquiry Status': 'Inquiry submitted' }), // 75 once approved
  good('R12', '0112', { 'First Name': '=cmd|calc', 'Service Needed': '=HYPERLINK("http://evil.example") printer offline', 'Inquiry Status': 'Inquiry submitted', 'Inquiry Date': day(300), 'Contact Permission': 'email' }), // 70
  good('R13', '0113'), // on the CRM suppression list
  good('R14', '0114'), // existing CRM customer
];
const CSV = `${[csvLine(HEADERS), ...ROWS.map(csvLine)].join('\n')}\n`;
const EXPECTED: Record<string, string> = {
  R1: 'qualified',
  R2: 'business',
  R3: 'organization',
  R4: 'unknown_type',
  R5: 'duplicate',
  R6: 'suppressed',
  R7: 'out_of_area',
  R8: 'no_service_evidence',
  R9: 'needs_authorization',
  R10: 'invalid_contact',
  R11: 'needs_authorization',
  R12: 'qualified',
  R13: 'suppressed',
  R14: 'qualified',
};

beforeAll(async () => {
  ws = await makeWorkspace(db);
  const a = await signedIn(app, db, ws.id, 'admin');
  admin = a.http;
  cookie = admin.cookie;
  agent = (await signedIn(app, db, ws.id, 'sales_agent')).http;
  await db.suppressionRecord.create({ data: { workspaceId: ws.id, scope: 'phone', value: '+18135550113', reason: 'opt_out', source: 'test' } });
  await admin.post('/leads', inquiry({ phone: '+18135550114', state: 'FL' }));
});

afterEach(() => vi.unstubAllGlobals());

async function readXlsx(exportId: string) {
  const res = await app.inject({ method: 'GET', url: `/api/v1/refinery/exports/${exportId}/download`, headers: { cookie } });
  expect(res.statusCode).toBe(200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
  let text = '';
  wb.eachSheet((w) => w.eachRow((r) => (text += JSON.stringify(r.values))));
  return { wb, text, disposition: String(res.headers['content-disposition']) };
}
const readyExports = async (jobId: string) => Object.fromEntries((await db.refineryExport.findMany({ where: { jobId, status: 'ready' } })).map((e) => [e.kind, e]));
const outcomes = async (jobId: string) => {
  const recs = await db.refineryRecord.findMany({ where: { jobId }, orderBy: { rowNumber: 'asc' } });
  return Object.fromEntries(recs.map((r) => [r.externalId, r.outcome]));
};

describe('Smart Lead Refinery', () => {
  let uploadId: string;
  let jobId: string;

  it('is only available to roles with refinery permissions', async () => {
    expect((await agent.get('/refinery/jobs')).status).toBe(403);
    expect((await upload('x.csv', CSV, agent.cookie)).statusCode).toBe(403);
  });

  it('rejects files that are not what their extension says', async () => {
    expect((await upload('fake.xlsx', CSV)).statusCode).toBe(422);
    expect((await upload('notes.txt', CSV)).statusCode).toBe(422);
    expect((await upload('bin.csv', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).statusCode).toBe(422);
  });

  it('stores the upload encrypted, inspects it and does not keep sensitive columns', async () => {
    const res = await upload('leads.csv', CSV);
    expect(res.statusCode).toBe(201);
    uploadId = res.json().id;
    expect(res.json()).not.toHaveProperty('storageKey');
    expect(res.json()).not.toHaveProperty('fileKeyEnc');
    const stored = await db.refineryUpload.findUniqueOrThrow({ where: { id: uploadId } });
    const raw = readFileSync(join(config.REFINERY_STORAGE_DIR, stored.storageKey));
    expect(raw.includes(Buffer.from('r1@example.com'))).toBe(false); // ciphertext only
    await drain();
    const u = (await admin.get(`/refinery/uploads/${uploadId}`)).body;
    expect(u.status).toBe('ready');
    const sheet = u.sheets[0];
    expect(sheet).toMatchObject({ name: 'CSV', rowCount: ROWS.length, ignored: ['Age'] });
    expect(sheet.suggestions.map((s: { header: string }) => s.header)).not.toContain('Age');
    // Every other column is recognized from its header and content, and applied without asking.
    expect(Object.keys(sheet.autoMapping)).toHaveLength(HEADERS.length - 1);
    expect(sheet.profile.find((c: { header: string }) => c.header === 'Age')).toMatchObject({ sensitive: true, field: null });
    // The preview is masked: no full phone numbers or emails.
    const preview = JSON.stringify(sheet.preview);
    expect(preview).not.toContain('555-0101');
    expect(preview).not.toContain('r1@example.com');
    expect(preview).not.toContain('81');
  });

  it('recognizes a re-upload of the same file', async () => {
    const again = await upload('leads-copy.csv', CSV);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: uploadId, duplicate: true });
  });

  it('refuses to map a sensitive column', async () => {
    const u = (await admin.get(`/refinery/uploads/${uploadId}`)).body;
    const bad = await admin.post('/refinery/jobs', { uploadId, mapping: { CSV: { ...u.sheets[0].autoMapping, recordId: 'Age' } } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toMatch(/sensitive personal data/);
  });

  it('gives every record exactly one outcome and never pads the selection', async () => {
    // One click: no mapping, no sheets, no declaration. Only the lead limit differs from the defaults here.
    const res = await admin.post('/refinery/jobs', { uploadId, rules: { limit: 4 } });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ provenance: null, attestedAt: null });
    jobId = res.body.id;
    await drain();
    const job = (await admin.get(`/refinery/jobs/${jobId}`)).body;
    expect(job.status).toBe('completed');
    expect(await outcomes(jobId)).toEqual(EXPECTED);
    const f = job.funnel;
    expect(Object.values(f.outcomes as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(ROWS.length);
    expect(f).toMatchObject({ total: ROWS.length, qualified: 3, selected: 3, requested: 4, shortfall: 1 });
    expect(f.stats).toMatchObject({ duplicatePhone: 1, crmMatched: 1, suppressedInCrm: 1 });
    const sel = (await admin.get(`/refinery/jobs/${jobId}/records?view=selected`)).body;
    expect(sel.items.map((r: { externalId: string }) => r.externalId)).toEqual(['R1', 'R14', 'R12']);
    expect(sel.items[0]).toMatchObject({ rank: 1, score: 100, band: 'high_intent', channels: ['phone', 'email'] });
    expect(sel.items[2]).toMatchObject({ score: 70, channels: ['email'] });
    // The result files were produced automatically; qualified leads wait for the declaration.
    expect(Object.keys(await readyExports(jobId)).sort()).toEqual(['quality', 'refined', 'review', 'summary']);
  });

  it('writes the refined database, and reports without personal data', async () => {
    const files = await readyExports(jobId);
    const refined = await readXlsx(files.refined!.id);
    expect(refined.disposition).toMatch(/Refined_Database_\d{4}-\d{2}-\d{2}\.xlsx/);
    const sheet = refined.wb.worksheets[0]!;
    // Every record except exact duplicates and empty ones (none here): flagged duplicates stay, marked.
    expect(sheet.actualRowCount - 1).toBe(ROWS.length);
    expect(files.refined!.rowCount).toBe(ROWS.length);
    expect(refined.text).toContain('r1@example.com');
    expect(sheet.getRow(1).values).not.toContain('Age'); // a sensitive column is never carried over
    for (const kind of ['summary', 'review', 'quality'] as const) {
      const r = await readXlsx(files[kind]!.id);
      expect(r.text, kind).not.toContain('@example.com');
      // The whole number, not a bare 555: timings and timestamps can contain that.
      expect(r.text, kind).not.toMatch(/(813\D{0,2}|\b)555-?01\d\d|Name\d|R\d+@/);
    }
    const summary = await readXlsx(files.summary!.id);
    expect(summary.wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Engine A - refinement', 'Qualification funnel', 'Missing evidence', 'Column analysis', 'Statistics (overlapping)', 'Scoring model', 'Timings (ms)']);
  });

  it('keeps qualified leads out of exports and GoHighLevel until the administrator declares the source', async () => {
    expect((await admin.post(`/refinery/jobs/${jobId}/exports`, { kind: 'qualified' })).status).toBe(409);
    expect((await admin.post(`/refinery/jobs/${jobId}/ghl/sync`, { tag: 't', workflowsReviewed: true, noAutomatedOutreach: true, note: 'Checked every workflow trigger' })).status).toBe(409);
    expect((await admin.post(`/refinery/jobs/${jobId}/declaration`, { provenance: 'Our own form', attested: true })).status).toBe(422);
    expect((await admin.post(`/refinery/jobs/${jobId}/declaration`, { provenance: 'Inbound website inquiries collected by our own contact form', attested: false })).status).toBe(422);
    expect((await agent.post(`/refinery/jobs/${jobId}/declaration`, { provenance: 'Inbound website inquiries collected by our own contact form', attested: true })).status).toBe(403);
    const ok = await admin.post(`/refinery/jobs/${jobId}/declaration`, { provenance: 'Inbound website inquiries collected by our own contact form', attested: true });
    expect(ok.status).toBe(200);
    expect((await admin.post(`/refinery/jobs/${jobId}/declaration`, { provenance: 'Inbound website inquiries collected by our own contact form', attested: true })).status).toBe(409);
    await drain();
    expect((await readyExports(jobId)).qualified).toMatchObject({ rowCount: 3, containsPii: true });
    expect(await db.auditLog.count({ where: { workspaceId: ws.id, action: 'refinery.source_declared', entityId: jobId } })).toBe(1);
  });

  it('lists every view with its default order and with each sortable column', async () => {
    const totals: Record<string, number> = {};
    for (const view of ['selected', 'qualified', 'review_class', 'review_auth', 'excluded', 'all']) {
      const res = await admin.get(`/refinery/jobs/${jobId}/records?view=${view}`);
      expect(res.status, view).toBe(200);
      totals[view] = res.body.total;
      for (const sort of ['rank', 'score', 'sourceDate', 'rowNumber', 'state', 'city']) {
        for (const dir of ['asc', 'desc']) expect((await admin.get(`/refinery/jobs/${jobId}/records?view=${view}&sort=${sort}&dir=${dir}`)).status, `${view} ${sort} ${dir}`).toBe(200);
      }
    }
    expect(totals.all).toBe(ROWS.length);
    expect(totals.review_auth).toBeGreaterThan(0);
  });

  it('explains a record: every check and every score factor', async () => {
    const r5 = await db.refineryRecord.findFirstOrThrow({ where: { jobId, externalId: 'R5' } });
    const ex = (await admin.get(`/refinery/jobs/${jobId}/records/${r5.rowNumber}`)).body;
    expect(ex.outcomeLabel).toBe('Duplicate of an earlier record');
    expect(ex.checks.find((c: { key: string }) => c.key === 'duplicate')).toMatchObject({ ok: false, detail: 'Same phone as row 1' });
    expect(ex.factors).toHaveLength(5);
    expect(ex.scoringVersion).toBe(1);
  });

  it('exports qualified leads with formula injection neutralized, and summaries without personal data', async () => {
    const q = await admin.post(`/refinery/jobs/${jobId}/exports`, { kind: 'qualified', format: 'csv' });
    const s = await admin.post(`/refinery/jobs/${jobId}/exports`, { kind: 'summary', format: 'xlsx' });
    expect(q.status).toBe(201);
    await drain();
    const dl = await app.inject({ method: 'GET', url: `/api/v1/refinery/exports/${q.body.id}/download`, headers: { cookie } });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['cache-control']).toBe('no-store');
    const text = dl.body;
    expect(text.split('\r\n').filter(Boolean)).toHaveLength(1 + 3);
    // The export is exactly the selected set, in rank order (Source record ID is the last column).
    const exported = text.split('\r\n').filter(Boolean).slice(1).map((l) => l.split(',').at(-1));
    const selected = (await admin.get(`/refinery/jobs/${jobId}/records?view=selected`)).body.items.map((r: { externalId: string }) => r.externalId);
    expect(exported).toEqual(selected);
    expect(exported).toEqual(['R1', 'R14', 'R12']);
    // Free text keeps its content but cannot run as a formula; names are cleaned to letters before they get here.
    expect(text).toContain(`"'=HYPERLINK(""http://evil.example"") printer offline"`);
    expect(text).not.toMatch(/(^|,)=cmd/m);
    expect(text).not.toContain('r6@example.com');
    expect((await readXlsx(s.body.id)).text).not.toContain('@example.com');
    // The agent can neither request nor download exports.
    expect((await agent.post(`/refinery/jobs/${jobId}/exports`, { kind: 'summary' })).status).toBe(403);
    expect((await agent.get(`/refinery/exports/${q.body.id}/download`)).status).toBe(403);
    const audits = await db.auditLog.count({ where: { workspaceId: ws.id, action: 'refinery.export_downloaded', entityId: { in: [q.body.id, s.body.id] } } });
    expect(audits).toBe(2);
  });

  it('applies reviews: record type and authorization, never overriding Do Not Contact', async () => {
    const row = async (id: string) => (await db.refineryRecord.findFirstOrThrow({ where: { jobId, externalId: id } })).rowNumber;
    const cls = await admin.post(`/refinery/jobs/${jobId}/review/classification`, { rows: [await row('R4'), await row('R1')], decision: 'consumer' });
    expect(cls.body.updated).toBe(1); // R1 was not unknown, so it is untouched
    const basis = 'Verified the signed web form and call recording for this inquiry';
    expect((await admin.post(`/refinery/jobs/${jobId}/review/authorization`, { rows: [await row('R11')], decision: 'approved', channels: ['phone'], basis })).body.updated).toBe(1);
    expect((await admin.post(`/refinery/jobs/${jobId}/review/authorization`, { rows: [await row('R9')], decision: 'approved', channels: ['phone'], basis })).body.updated).toBe(1);
    expect((await admin.post(`/refinery/jobs/${jobId}/review/authorization`, { rows: [await row('R6'), await row('R13')], decision: 'approved', channels: ['phone'], basis })).body.updated).toBe(0);
    await drain();
    const after = await outcomes(jobId);
    expect(after).toMatchObject({ R4: 'qualified', R11: 'qualified', R9: 'below_threshold', R6: 'suppressed', R13: 'suppressed' });
    const job = (await admin.get(`/refinery/jobs/${jobId}`)).body;
    expect(job.funnel).toMatchObject({ qualified: 5, selected: 4, shortfall: 0 });
    const sel = (await admin.get(`/refinery/jobs/${jobId}/records?view=selected`)).body.items;
    expect(sel.map((r: { externalId: string }) => r.externalId)).toEqual(['R1', 'R14', 'R4', 'R11']);
    expect(sel[3].channels).toEqual(['phone']);
  });

  describe('GoHighLevel sync', () => {
    const base = config.GHL_API_BASE_URL.replace(/\/$/, '');
    const sent: { method: string; url: string; body: unknown }[] = [];
    const ghlFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.startsWith(`${base}/workflows/`)) return json({ workflows: [{ id: 'wf1', name: 'New lead nurture', status: 'published' }] });
      if (url.includes('/customFields')) return json({ customFields: [{ id: 'cf-score', name: 'Lead score' }] });
      if (url.startsWith(`${base}/contacts/search/duplicate`)) return json({ contact: url.includes('%2B18135550114') ? { id: 'ghl-existing-14' } : null });
      if (method === 'POST' && url === `${base}/contacts/`) return json({ contact: { id: `ghl-new-${sent.length}` } });
      return new Response(JSON.stringify({ message: 'unexpected' }), { status: 404 });
    });

    beforeAll(async () => {
      await db.integrationConnection.create({
        data: { workspaceId: ws.id, provider: 'ghl', name: 'GoHighLevel', authMethod: 'private_token', locationId: 'loc-refinery', secretEnc: encryptSecret('pit-test', config.ENCRYPTION_KEY), secretLast4: 'test', status: 'connected', settings: { pipelineId: null, outboundContacts: true } },
      });
    });

    it('previews the push and requires explicit attestations', async () => {
      vi.stubGlobal('fetch', ghlFetch);
      const p = (await admin.get(`/refinery/jobs/${jobId}/ghl/preview`)).body;
      expect(p).toMatchObject({ declared: true, selected: 4, toSend: 4, workflows: [{ id: 'wf1', name: 'New lead nurture', status: 'published' }] });
      expect(p.sample.phone).toBe('•••-•••-0101'); // masked like everywhere else in the CRM
      expect(p.sample.dndSettings.SMS.status).toBe('active');
      expect((await admin.post(`/refinery/jobs/${jobId}/ghl/sync`, { note: 'Checked every workflow trigger' })).status).toBe(422);
    });

    it('holds the push when writes are disabled, then creates only new, authorized contacts', async () => {
      vi.stubGlobal('fetch', ghlFetch);
      const sync = await admin.post(`/refinery/jobs/${jobId}/ghl/sync`, { tag: 'everthere-refined-lead', fieldMap: { 'cf-score': 'score' }, workflowsReviewed: true, noAutomatedOutreach: true, note: 'Checked every workflow trigger; none start on contact create or this tag' });
      expect(sync.status).toBe(201);
      expect(sync.body.total).toBe(4);
      sent.length = 0;
      await drain(); // GHL_WRITES_ENABLED is false in tests
      expect(sent.filter((s) => s.method !== 'GET')).toHaveLength(0);
      expect((await db.refinerySync.findUniqueOrThrow({ where: { id: sync.body.id } })).status).toBe('held');

      // R4's email is suppressed after approval: the push must re-check and skip it.
      await db.suppressionRecord.create({ data: { workspaceId: ws.id, scope: 'email', value: 'r4@example.com', reason: 'opt_out', source: 'test' } });
      expect((await admin.post(`/refinery/syncs/${sync.body.id}/retry`)).status).toBe(200);
      await drain({ db, config: { ...config, GHL_WRITES_ENABLED: true } });
      const done = await db.refinerySync.findUniqueOrThrow({ where: { id: sync.body.id } });
      expect(done).toMatchObject({ status: 'completed', created: 2, existing: 1, skipped: 1, failed: 0 });
      const creates = sent.filter((s) => s.method === 'POST');
      expect(creates).toHaveLength(2);
      for (const c of creates) {
        const b = c.body as Record<string, unknown> & { dndSettings: Record<string, { status: string }>; tags: string[] };
        expect(b.tags).toEqual(['everthere-refined-lead']);
        expect(b.dndSettings.SMS?.status).toBe('active');
        expect(b.locationId).toBe('loc-refinery');
      }
      // R11 authorized phone only: its email is not sent and email is Do Not Disturb.
      const r11 = creates.find((c) => (c.body as { phone?: string }).phone === '+18135550111')!.body as { email?: string; dndSettings: Record<string, { status: string }> };
      expect(r11.email).toBeUndefined();
      expect(r11.dndSettings.Email?.status).toBe('active');
      expect(r11.dndSettings.Call?.status).toBe('inactive');
      // Only contact lookups and creates were sent: no messaging, calling or workflow endpoints.
      expect(sent.every((s) => /\/contacts\/(search\/duplicate)?/.test(s.url))).toBe(true);
      const r14 = await db.refineryRecord.findFirstOrThrow({ where: { jobId, externalId: 'R14' } });
      expect(r14).toMatchObject({ ghlStatus: 'exists', ghlContactId: 'ghl-existing-14' });
    });
  });

  it('refines a business directory with no qualification evidence: cleaned output, zero leads, evidence explained', async () => {
    const file = join(tmpdir(), `refinery-dir-${Date.now()}.csv`);
    const truth = await writeSyntheticCsv(file, 2000, 'directory', 5);
    const up = await upload('directory.csv', readFileSync(file));
    expect(up.statusCode).toBe(201);
    await drain();
    const res = await admin.post('/refinery/jobs', { uploadId: up.json().id });
    expect(res.status).toBe(201);
    await drain();
    const job = (await admin.get(`/refinery/jobs/${res.body.id}`)).body;
    expect(job.status).toBe('completed');
    const f = job.funnel;
    expect(f).toMatchObject({ total: 2000, qualified: 0, selected: 0 });
    expect(f.stats).toMatchObject({ consumer: 0, business: truth.businesses, organization: truth.organizations, unknown: truth.unknown, duplicateExact: truth.exactDuplicates, emptyRecords: truth.emptyRecords });
    expect(f.stats.duplicateExact + f.stats.duplicatePhone + f.stats.duplicateEmail).toBe(truth.injectedDuplicates);
    const evidence = Object.fromEntries(f.evidence.map((e: { key: string; missing: string[] }) => [e.key, e.missing]));
    expect(evidence).toMatchObject({ contact: [], area: [], service: ['serviceRequirement'], inquiry: ['inquiryStatus', 'leadSource'], authorization: ['leadSource', 'consentTimestamp', 'consentSource', 'contactPermission'] });
    const files = await readyExports(res.body.id);
    expect(Object.keys(files).sort()).toEqual(['quality', 'refined', 'review', 'summary']);
    expect(files.refined!.rowCount).toBe(2000 - truth.exactDuplicates - truth.emptyRecords);
    expect(f.stats.refined).toBe(files.refined!.rowCount);
  });

  describe('recovery', () => {
    let bigUpload: string;
    let reference: Record<string, number>;

    beforeAll(async () => {
      const file = join(tmpdir(), `refinery-it-${Date.now()}.csv`);
      await writeSyntheticCsv(file, 3000, 'standard', 11);
      const res = await upload('synthetic.csv', readFileSync(file));
      bigUpload = res.json().id;
      await drain();
    });

    const start = async (rules = {}) => {
      const res = await admin.post('/refinery/jobs', { uploadId: bigUpload, rules: { batchSize: 500, ...rules } });
      return res.body.id as string;
    };

    it('resumes an interrupted ingest from its checkpoint with identical results', async () => {
      const a = await start();
      await drain();
      reference = ((await db.refineryJob.findUniqueOrThrow({ where: { id: a } })).funnel as { outcomes: Record<string, number> }).outcomes;

      const b = await start();
      await drain();
      // Simulate a crash after the third batch: later rows never committed, status left mid-ingest.
      await db.refineryRecord.deleteMany({ where: { jobId: b, rowNumber: { gt: 1500 } } });
      await db.refineryJob.update({ where: { id: b }, data: { status: 'ingesting', processedRows: 1500, ingestedAt: null, funnel: undefined } });
      await enqueue(db, 'refinery.process', { jobId: b }, { workspaceId: ws.id });
      await drain();
      const job = await db.refineryJob.findUniqueOrThrow({ where: { id: b } });
      expect(job.status).toBe('completed');
      expect(await db.refineryRecord.count({ where: { jobId: b } })).toBe(3000);
      expect((job.funnel as { outcomes: Record<string, number> }).outcomes).toEqual(reference);
    });

    it('cancels between batches and resumes on request', async () => {
      const c = await start();
      expect((await admin.post(`/refinery/jobs/${c}/cancel`)).status).toBe(200);
      await drain();
      expect((await db.refineryJob.findUniqueOrThrow({ where: { id: c } })).status).toBe('cancelled');
      expect((await admin.post(`/refinery/jobs/${c}/resume`)).status).toBe(200);
      await drain();
      const job = await db.refineryJob.findUniqueOrThrow({ where: { id: c } });
      expect(job.status).toBe('completed');
      expect((job.funnel as { outcomes: Record<string, number> }).outcomes).toEqual(reference);
    });

    it('deletes a job and its files securely', async () => {
      const exp = await admin.post(`/refinery/jobs/${jobId}/exports`, { kind: 'quality' });
      await drain();
      const stored = await db.refineryExport.findUniqueOrThrow({ where: { id: exp.body.id } });
      expect(stored.status).toBe('ready');
      expect((await admin.del(`/refinery/jobs/${jobId}`)).status).toBe(200);
      expect(await db.refineryRecord.count({ where: { jobId } })).toBe(0);
      expect(() => readFileSync(join(config.REFINERY_STORAGE_DIR, stored.storageKey!))).toThrow();
      expect((await admin.del(`/refinery/uploads/${uploadId}`)).status).toBe(200);
      const u = await db.refineryUpload.findUniqueOrThrow({ where: { id: uploadId } });
      expect(u).toMatchObject({ status: 'purged', fileKeyEnc: null });
    });
  });
});
