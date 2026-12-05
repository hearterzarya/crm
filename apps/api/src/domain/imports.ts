import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import { CHANNEL, SERVICE_CATEGORY, normalizeEmail, normalizePhone, timezoneForState } from '@everthere/shared';
import type { Prisma } from '../generated/prisma/client.js';
import type { Deps } from '../http/context.js';
import { systemCtx } from '../http/context.js';
import type { Tx } from '../db.js';
import { AppError } from '../lib/errors.js';
import { audit } from './audit.js';
import { matchCustomer } from './customers.js';
import { enqueue } from './outbox.js';
import { rescoreLead } from './scoring.js';

export const MAX_ROWS = 20_000;
const BATCH = 200;

export const IMPORT_FIELDS = {
  firstName: 'First name',
  lastName: 'Last name',
  phone: 'Phone',
  email: 'Email',
  state: 'State (2-letter)',
  timezone: 'Time zone (IANA)',
  requestedService: 'Requested service',
  problemDescription: 'Problem description',
  consentChannel: 'Consent channel (phone/sms/email)',
  consentCapturedAt: 'Consent date',
} as const;
export type ImportField = keyof typeof IMPORT_FIELDS;

const US_STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));

/** Parses CSV or XLSX into string rows. Formula cells in spreadsheets are rejected outright. */
export async function parseFile(name: string, buf: Buffer): Promise<{ columns: string[]; rows: Record<string, string>[] }> {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    if (buf.subarray(0, 2).toString() !== 'PK') throw new AppError('validation_failed', 'The file is not a valid .xlsx workbook');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new AppError('validation_failed', 'The workbook has no sheets');
    const columns = ((ws.getRow(1).values as unknown[]) ?? []).slice(1).map((v) => String(v ?? '').trim());
    const rows: Record<string, string>[] = [];
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      if (n === 1) return;
      const out: Record<string, string> = {};
      columns.forEach((col, i) => {
        const cell = row.getCell(i + 1);
        if (cell.formula) throw new AppError('validation_failed', `Row ${n} contains a formula. Paste values only and upload again.`);
        const v = cell.value;
        out[col] = v instanceof Date ? v.toISOString() : v == null ? '' : typeof v === 'object' && 'text' in v ? String(v.text) : String(v);
      });
      rows.push(out);
    });
    return { columns, rows };
  }
  if (lower.endsWith('.csv')) {
    if (buf.includes(0)) throw new AppError('validation_failed', 'The file is not a text CSV');
    const parsed = Papa.parse<Record<string, string>>(buf.toString('utf8').replace(/^﻿/, ''), { header: true, skipEmptyLines: 'greedy', transformHeader: (h) => h.trim() });
    if (parsed.errors.length && !parsed.data.length) throw new AppError('validation_failed', `Could not read the CSV: ${parsed.errors[0]?.message}`);
    return { columns: parsed.meta.fields ?? [], rows: parsed.data };
  }
  throw new AppError('validation_failed', 'Upload a .csv or .xlsx file');
}

type RowIssue = { field: string | null; severity: 'error' | 'warning'; code: string; message: string };
export type MappedRow = {
  firstName: string;
  lastName: string;
  phone: string | null;
  email: string | null;
  state: string | null;
  timezone: string | null;
  requestedService: string;
  problemDescription: string;
  consent: { channel: string; capturedAt: string } | null;
};

function resolveService(v: string): string | null {
  const s = v.trim().toLowerCase();
  if (!s) return 'general_home_tech';
  if ((SERVICE_CATEGORY.values as readonly string[]).includes(s)) return s;
  const byLabel = SERVICE_CATEGORY.values.find((k) => SERVICE_CATEGORY.labels[k].toLowerCase() === s);
  return byLabel ?? null;
}

/** Validates one row against the mapping. Pure: no database access. */
export function validateRow(raw: Record<string, string>, mapping: Partial<Record<ImportField, string>>, consentDocumented: boolean): { row: MappedRow | null; issues: RowIssue[] } {
  const get = (f: ImportField) => (mapping[f] ? (raw[mapping[f]!] ?? '').trim() : '');
  const issues: RowIssue[] = [];
  const err = (field: string, code: string, message: string) => issues.push({ field, severity: 'error', code, message });
  const warn = (field: string, code: string, message: string) => issues.push({ field, severity: 'warning', code, message });

  const firstName = get('firstName');
  if (!firstName) err('firstName', 'required', 'First name is required');
  const rawPhone = get('phone');
  const rawEmail = get('email');
  const phone = rawPhone ? normalizePhone(rawPhone) : null;
  const email = rawEmail ? normalizeEmail(rawEmail) : null;
  if (rawPhone && !phone) err('phone', 'invalid_phone', 'Phone number is not a valid US number');
  if (rawEmail && !email) err('email', 'invalid_email', 'Email address is not valid');
  if (!rawPhone && !rawEmail) err('phone', 'no_contact', 'Row has neither phone nor email');
  const state = get('state').toUpperCase() || null;
  if (state && !US_STATES.has(state)) err('state', 'unsupported_area', 'State is not a US state code');
  let timezone = get('timezone') || null;
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      err('timezone', 'invalid_timezone', 'Unknown time zone');
      timezone = null;
    }
  } else timezone = timezoneForState(state);
  if (!timezone) warn('timezone', 'no_timezone', 'No time zone; calls stay blocked until one is set');
  const requestedService = resolveService(get('requestedService'));
  if (!requestedService) err('requestedService', 'unknown_service', 'Requested service does not match a service category');

  let consent: MappedRow['consent'] = null;
  const channel = get('consentChannel').toLowerCase();
  const capturedAt = get('consentCapturedAt');
  if (channel || capturedAt) {
    if (!consentDocumented) warn('consentChannel', 'consent_ignored', 'Consent columns ignored: the import was not marked as having documented consent');
    else if (!(CHANNEL.values as readonly string[]).includes(channel)) err('consentChannel', 'invalid_consent_channel', 'Consent channel must be phone, sms or email');
    else if (!capturedAt || Number.isNaN(Date.parse(capturedAt))) err('consentCapturedAt', 'invalid_date', 'Consent date is missing or not a date');
    else if (Date.parse(capturedAt) > Date.now()) err('consentCapturedAt', 'invalid_date', 'Consent date is in the future');
    else consent = { channel, capturedAt: new Date(capturedAt).toISOString() };
  } else warn('consentChannel', 'no_consent', 'No consent evidence; this contact cannot be called until consent is recorded');

  if (issues.some((i) => i.severity === 'error')) return { row: null, issues };
  return { row: { firstName, lastName: get('lastName'), phone, email, state, timezone, requestedService: requestedService!, problemDescription: get('problemDescription').slice(0, 2000), consent }, issues };
}

/** Dry run: validates every row, flags in-file and existing duplicates, and stores the outcome without importing. */
export async function validateImport(db: Tx, workspaceId: string, jobId: string) {
  const job = await db.importJob.findFirstOrThrow({ where: { id: jobId, workspaceId } });
  const mapping = job.mapping as Partial<Record<ImportField, string>>;
  const documented = job.consentBasis === 'documented';
  await db.importError.deleteMany({ where: { jobId } });
  const rows = await db.importRow.findMany({ where: { jobId }, orderBy: { rowNumber: 'asc' } });
  const seen = new Map<string, number>();
  const totals = { rows: rows.length, valid: 0, invalid: 0, duplicates: 0, warnings: 0, noConsent: 0 };
  const errors: Prisma.ImportErrorCreateManyInput[] = [];

  for (const r of rows) {
    const { row, issues } = validateRow(r.data as Record<string, string>, mapping, documented);
    let status = row ? 'valid' : 'invalid';
    if (row) {
      const keys = [row.phone && `p:${row.phone}`, row.email && `e:${row.email}`].filter(Boolean) as string[];
      const dupeOf = keys.map((k) => seen.get(k)).find((n) => n !== undefined);
      if (dupeOf !== undefined) {
        status = 'duplicate';
        issues.push({ field: null, severity: 'error', code: 'duplicate_in_file', message: `Same phone or email as row ${dupeOf}` });
      } else {
        const match = await matchCustomer(db, workspaceId, { phone: row.phone, email: row.email });
        if (match.kind !== 'none') {
          status = 'duplicate';
          issues.push({ field: null, severity: 'error', code: match.kind === 'conflict' ? 'conflicting_records' : 'existing_customer', message: match.kind === 'conflict' ? 'Phone and email match different existing customers' : 'Matches an existing customer' });
        }
      }
      for (const k of keys) seen.set(k, r.rowNumber);
      if (!row.consent) totals.noConsent++;
    }
    totals[status === 'valid' ? 'valid' : status === 'duplicate' ? 'duplicates' : 'invalid']++;
    if (issues.some((i) => i.severity === 'warning')) totals.warnings++;
    errors.push(...issues.map((i) => ({ jobId, rowNumber: r.rowNumber, ...i })));
    await db.importRow.update({ where: { id: r.id }, data: { status } });
  }
  for (let i = 0; i < errors.length; i += 1000) await db.importError.createMany({ data: errors.slice(i, i + 1000) });
  await db.importJob.update({ where: { id: jobId }, data: { status: 'validated', totals } });
  return totals;
}

/** Background batch processor. Imported people get origin "import": never customer-initiated, never auto-queued for calls. */
export async function processImportBatch(deps: Deps, workspaceId: string, payload: { importJobId: string }) {
  const { db } = deps;
  const job = await db.importJob.findFirst({ where: { id: payload.importJobId, workspaceId } });
  if (!job || !['queued', 'processing'].includes(job.status)) return { skipped: 'job not active' };
  const mapping = job.mapping as Partial<Record<ImportField, string>>;
  const ctx = systemCtx(workspaceId);
  await db.importJob.update({ where: { id: job.id }, data: { status: 'processing' } });
  const rows = await db.importRow.findMany({ where: { jobId: job.id, status: 'valid' }, orderBy: { rowNumber: 'asc' }, take: BATCH });
  let imported = 0;
  for (const r of rows) {
    const { row } = validateRow(r.data as Record<string, string>, mapping, job.consentBasis === 'documented');
    await db.$transaction(async (tx) => {
      // Re-check at write time: a matching customer may have appeared since validation.
      const match = row ? await matchCustomer(tx, workspaceId, { phone: row.phone, email: row.email }) : null;
      if (!row || match?.kind !== 'none') {
        await tx.importRow.update({ where: { id: r.id }, data: { status: row ? 'duplicate' : 'invalid' } });
        return;
      }
      const customer = await tx.customer.create({ data: { workspaceId, firstName: row.firstName, lastName: row.lastName, state: row.state, timezone: row.timezone } });
      const methods = [row.phone && { type: 'phone' as const, value: row.phone }, row.email && { type: 'email' as const, value: row.email }].filter(Boolean) as { type: 'phone' | 'email'; value: string }[];
      await tx.customerContactMethod.createMany({ data: methods.map((m) => ({ ...m, workspaceId, customerId: customer.id, isPrimary: true })) });
      if (row.consent) {
        await tx.consentRecord.create({
          data: { workspaceId, customerId: customer.id, channel: row.consent.channel as 'phone' | 'sms' | 'email', purpose: 'callback', status: 'granted', source: 'import', evidence: `Import "${job.fileName}" row ${r.rowNumber}. Provenance: ${job.provenance}`, capturedAt: new Date(row.consent.capturedAt), capturedById: job.confirmedById },
        });
      }
      const lead = await tx.lead.create({
        data: { workspaceId, customerId: customer.id, origin: 'import', status: 'pending_verification', sourceId: job.defaultSourceId, requestedService: row.requestedService, problemDescription: row.problemDescription },
      });
      await rescoreLead(tx, workspaceId, lead.id, 'import');
      await tx.importRow.update({ where: { id: r.id }, data: { status: 'imported', customerId: customer.id } });
    });
    imported++;
  }
  const remaining = await db.importRow.count({ where: { jobId: job.id, status: 'valid' } });
  await db.$transaction(async (tx) => {
    const totals = { ...(job.totals as object), imported: ((job.totals as { imported?: number }).imported ?? 0) + imported };
    if (remaining > 0) {
      await tx.importJob.update({ where: { id: job.id }, data: { totals } });
      await enqueue(tx, 'import.process', { importJobId: job.id }, { workspaceId });
    } else {
      await tx.importJob.update({ where: { id: job.id }, data: { status: 'completed', completedAt: new Date(), totals } });
      await audit(tx, ctx, 'import.completed', 'import_job', job.id, { imported: { from: null, to: totals.imported } });
    }
  });
  return { imported, remaining };
}
