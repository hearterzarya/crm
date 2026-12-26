import { createHash } from 'node:crypto';
import { normalizeEmail, REFINERY_FIELDS, type RefineryField } from '@everthere/shared';
import { normWebsite, parseAddressTail, parseDate, US_STATES } from './normalize.js';

/**
 * Automatic database intelligence: a full-file profile of every column (types, formats, fill, duplicates, combined
 * fields) and a mapping to the CRM fields built from header names confirmed by content. Deterministic and local.
 * A column is mapped automatically only when the evidence is strong and unambiguous; anything uncertain stays
 * unmapped rather than being given a meaning it may not have.
 */

/** Header spellings seen in real exports (CRMs, directories, form tools), compared after normalization. */
const SYNONYMS: Record<RefineryField, string[]> = {
  recordId: ['id', 'record id', 'record number', 'customer id', 'contact id', 'lead id', 'external id', 'reference', 'ref'],
  firstName: ['first name', 'fname', 'given name', 'first'],
  lastName: ['last name', 'lname', 'surname', 'family name', 'last'],
  fullName: ['full name', 'name', 'contact name', 'customer name', 'contact person', 'primary contact'],
  companyName: ['company', 'company name', 'organization', 'organisation', 'organization name', 'organisation name', 'business name', 'account name', 'org', 'dba'],
  recordType: ['record type', 'type', 'contact type', 'customer type', 'entity type', 'account type', 'lead type'],
  businessCategory: ['business category', 'industry', 'sic', 'naics', 'sic description', 'naics description', 'business type', 'vertical'],
  consumerCategory: ['consumer category', 'consumer segment', 'customer category'],
  phone: ['phone', 'phone number', 'mobile', 'mobile phone', 'cell', 'cell phone', 'telephone', 'tel', 'primary phone', 'contact number', 'home phone', 'phone 1', 'work phone', 'business phone', 'main phone'],
  email: ['email', 'e mail', 'email address', 'e mail address', 'mail'],
  country: ['country', 'ctry', 'country code', 'nation'],
  state: ['state', 'st', 'province', 'state code', 'region'],
  city: ['city', 'town', 'locality'],
  zip: ['zip', 'zip code', 'postal', 'postal code', 'postcode', 'zip 5'],
  address: ['address', 'street', 'street address', 'address 1', 'address line 1', 'mailing address', 'company address', 'business address', 'home address', 'addr', 'street 1'],
  website: ['website', 'web site', 'web', 'url', 'homepage', 'home page', 'site', 'web address', 'domain', 'company website'],
  serviceRequirement: ['service', 'service needed', 'service requirement', 'service requested', 'request', 'issue', 'problem', 'help needed', 'inquiry details', 'need'],
  inquiryStatus: ['status', 'inquiry status', 'lead status', 'request status'],
  leadSource: ['source', 'lead source', 'origin', 'utm source', 'acquisition source', 'list source', 'channel'],
  sourceDate: ['date', 'created', 'created at', 'inquiry date', 'submitted', 'submitted at', 'lead date', 'source date', 'date added', 'timestamp'],
  contactPermission: ['permission', 'contact permission', 'opt in', 'optin', 'consent', 'contact consent', 'permission to contact', 'tcpa consent'],
  consentTimestamp: ['consent date', 'consent timestamp', 'opt in date', 'opt in timestamp', 'consent at', 'consented at', 'opt in time'],
  consentSource: ['consent source', 'opt in source', 'consent method', 'consent channel', 'opt in method'],
  doNotContact: ['dnc', 'do not contact', 'do not call', 'dnd', 'do not disturb', 'opted out', 'unsubscribed', 'suppressed'],
};

/**
 * Columns that are never mapped or stored. Age, income, health and similar attributes have no place in deciding who
 * to contact, and the refinery must not use them even indirectly.
 */
const SENSITIVE = /\b(?:age|ages|aged|dob|birth\w*|born|income|salary|net worth|wealth\w*|credit\w*|ssn|social security|disab\w*|health\w*|medical\w*|gender|sex|race|ethnic\w*|religio\w*|retire\w*|pension\w*|marital|senior\w*|elderly|vulnerab\w*)\b/;

/** "CompanyName", "company_name" and "COMPANY NAME" all become "company name"; "Address1" becomes "address 1". */
export const normHeader = (h: string) =>
  h
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export const isSensitiveHeader = (h: string) => SENSITIVE.test(normHeader(h));

// ───────── Profiling ─────────

export type ValueType = 'email' | 'phone' | 'zip' | 'state' | 'date' | 'url' | 'number' | 'text' | 'empty';
const TYPED = ['email', 'phone', 'zip', 'state', 'date', 'url', 'number'] as const;
type Typed = (typeof TYPED)[number];

const PHONE_SHAPE = /^\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?:\s*(?:x|ext\.?)\s*\d{1,6})?$/i;

/** The cheap type test used for profiling; full validation happens per record during processing. */
function valueType(v: string): Typed | null {
  if (v.includes('@')) return normalizeEmail(v) ? 'email' : null;
  if (PHONE_SHAPE.test(v)) return 'phone';
  if (/^\d{5}(?:-\d{4})?$/.test(v)) return 'zip';
  if (v.length <= 20 && (v.toUpperCase() in US_STATES.byCode || v.toLowerCase() in US_STATES.byName)) return 'state';
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return 'number';
  if (/[/-]/.test(v) && /\d/.test(v) && parseDate(v)) return 'date';
  if (!v.includes(' ') && v.includes('.') && normWebsite(v)) return 'url';
  return null;
}

/** The format of a value with letters and digits abstracted: "305-555-0100" has the shape "9{3}-9{3}-9{4}". */
const shapeOf = (v: string) =>
  v
    .replace(/\p{L}+/gu, 'A')
    .replace(/\d+/g, (d) => `9{${d.length}}`)
    .slice(0, 40);

const MAX_SHAPES = 64;
const SEP = String.fromCharCode(1);

class ColumnStats {
  filled = 0;
  votes: Record<Typed, number> = { email: 0, phone: 0, zip: 0, state: 0, date: 0, url: 0, number: 0 };
  shapes = new Map<string, number>();
  hash = createHash('sha1');
  lastFirst = 0;
  multiplePeople = 0;
  addressTail = 0;

  add(raw: string | undefined) {
    const v = (raw ?? '').trim();
    this.hash.update(v.toLowerCase()).update(SEP);
    if (!v) return;
    this.filled++;
    const t = valueType(v);
    if (t) this.votes[t]++;
    const shape = shapeOf(v);
    if (this.shapes.has(shape) || this.shapes.size < MAX_SHAPES) this.shapes.set(shape, (this.shapes.get(shape) ?? 0) + 1);
    if (!t && /\p{L}/u.test(v)) {
      if (/^[\p{L}'-]+,\s*[\p{L}]+(?: [\p{L}]\.?)?$/u.test(v)) this.lastFirst++;
      if (/\s(?:&|and|\+)\s|;/i.test(v)) this.multiplePeople++;
      if (/\d{5}(?:-\d{4})?$/.test(v) && parseAddressTail(v)) this.addressTail++;
    }
  }
}

export type ColumnProfile = {
  header: string;
  index: number;
  filled: number;
  fillRate: number;
  type: ValueType;
  formats: number;
  topFormats: string[];
  duplicateOf: string | null;
  combined: string | null;
  sensitive: boolean;
  field: RefineryField | null;
  confidence: 'high' | 'medium' | null;
  note: string | null;
};

/** Streams a sheet's data rows into per-column statistics. Memory is bounded by the column count. */
export class SheetProfiler {
  rows = 0;
  ragged = 0;
  private cols: ColumnStats[];
  constructor(readonly headers: string[]) {
    this.cols = headers.map(() => new ColumnStats());
  }
  add(cells: string[]) {
    this.rows++;
    if (cells.length !== this.headers.length && cells.slice(this.headers.length).some((c) => c.trim())) this.ragged++;
    for (let i = 0; i < this.cols.length; i++) this.cols[i]!.add(cells[i]);
  }
  profile(): ColumnProfile[] {
    const digests = this.cols.map((c) => c.hash.digest('hex'));
    return this.cols.map((c, i) => {
      const header = this.headers[i]!;
      const best = TYPED.map((t) => [t, c.votes[t]] as const).sort((a, b) => b[1] - a[1])[0]!;
      const type: ValueType = c.filled === 0 ? 'empty' : best[1] / c.filled >= 0.6 ? best[0] : 'text';
      const dupIndex = c.filled ? digests.findIndex((d, j) => j < i && d === digests[i]) : -1;
      const share = (n: number) => (c.filled ? n / c.filled : 0);
      // The most common combined format is reported; each has its own threshold.
      const combined =
        (
          [
            [share(c.addressTail), 0.05, 'include city, state and ZIP'],
            [share(c.lastFirst), 0.05, 'are written "Last, First"'],
            [share(c.multiplePeople), 0.02, 'name more than one person'],
          ] as const
        )
          .filter(([v, min]) => v >= min)
          .sort((a, b) => b[0] - a[0])
          .map(([v, , text]) => `${Math.round(v * 100)}% of values ${text}`)[0] ?? null;
      return {
        header,
        index: i,
        filled: c.filled,
        fillRate: this.rows ? c.filled / this.rows : 0,
        type,
        formats: c.shapes.size,
        topFormats: [...c.shapes].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([s]) => s),
        duplicateOf: dupIndex >= 0 ? this.headers[dupIndex]! : null,
        combined,
        sensitive: isSensitiveHeader(header),
        field: null,
        confidence: null,
        note: null,
      };
    });
  }
}

/**
 * Picks the header row among the first rows of a sheet: the first row that is mostly filled with short labels
 * (no emails, phone numbers or dates). Title rows and blank banners above it are skipped.
 */
export function detectHeaderRow(rows: string[][]): number {
  const width = Math.max(1, ...rows.map((r) => r.filter((c) => c.trim()).length));
  const labelLike = (c: string) => c.length <= 60 && !c.includes('@') && !valueType(c) && (c.match(/\d/g)?.length ?? 0) <= c.length * 0.3;
  const i = rows.findIndex((r) => {
    const filled = r.map((c) => c.trim()).filter(Boolean);
    return filled.length >= Math.max(2, width * 0.6) && filled.filter(labelLike).length >= filled.length * 0.8;
  });
  return Math.max(i, 0);
}

// ───────── Mapping ─────────

/** The content a field's column should hold. A header that contradicts its content is not trusted. */
const EXPECTED: Partial<Record<RefineryField, ValueType>> = { email: 'email', phone: 'phone', zip: 'zip', state: 'state', website: 'url', sourceDate: 'date', consentTimestamp: 'date' };
const BY_CONTENT: Partial<Record<ValueType, [RefineryField, number]>> = { email: ['email', 85], phone: ['phone', 80], zip: ['zip', 70], state: ['state', 70], url: ['website', 75] };
const CATEGORY = new Set(['category', 'categories', 'classification', 'listing category', 'business category']);
const SPECIFIC: ValueType[] = ['email', 'phone', 'zip', 'state', 'date', 'url'];

export type Suggestion = { field: RefineryField; header: string; confidence: 'high' | 'medium' };
export type SheetAnalysis = { profile: ColumnProfile[]; suggestions: Suggestion[]; autoMapping: Partial<Record<RefineryField, string>> };

/**
 * Maps columns to fields, one column per field. Scores: exact header synonym 100, partial 65, content alone 70–85;
 * matching content adds 20, contradicting content removes 40. 80+ is applied automatically; 60–79 is only suggested.
 * Two columns competing for one field with equal evidence are both left for the administrator.
 */
export function analyzeColumns(profile: ColumnProfile[]): SheetAnalysis {
  const candidates: { field: RefineryField; col: ColumnProfile; score: number }[] = [];
  // A copy of another column is skipped unless its own header names a field exactly (a consent source that happens
  // to equal the lead source in every row still means consent source).
  const exact = (h: string) => Object.values(SYNONYMS).some((names) => names.includes(normHeader(h)));
  const usable = profile.filter((c) => !c.sensitive && c.type !== 'empty' && (!c.duplicateOf || exact(c.header)) &&!/\bfax\b/.test(normHeader(c.header)));
  for (const col of usable) {
    const h = normHeader(col.header);
    for (const [field, names] of Object.entries(SYNONYMS) as [RefineryField, string[]][]) {
      let score = names.includes(h) ? 100 : names.some((n) => n.length > 3 && ` ${h} `.includes(` ${n} `)) ? 65 : 0;
      if (!score) continue;
      const expected = EXPECTED[field];
      if (expected && col.type === expected) score = Math.min(100, score + 20);
      else if ((expected && SPECIFIC.includes(col.type)) || (!expected && SPECIFIC.includes(col.type) && field !== 'recordId')) score -= 40;
      candidates.push({ field, col, score });
    }
    const byContent = BY_CONTENT[col.type];
    if (byContent) candidates.push({ field: byContent[0], col, score: byContent[1] });
  }
  // A bare "Category" column describes the company when the file has company names; otherwise its meaning is unknown.
  const hasCompany = candidates.some((c) => c.field === 'companyName' && c.score >= 80);
  for (const col of usable) if (CATEGORY.has(normHeader(col.header))) candidates.push({ field: 'businessCategory', col, score: hasCompany ? 85 : 60 });

  candidates.sort((a, b) => b.score - a.score || b.col.fillRate - a.col.fillRate || a.col.index - b.col.index);
  const usedFields = new Set<RefineryField>();
  const usedCols = new Set<number>();
  const out = profile.map((c) => ({ ...c }));
  const suggestions: Suggestion[] = [];
  for (const c of candidates) {
    if (c.score < 60 || usedFields.has(c.field) || usedCols.has(c.col.index)) continue;
    const rival = candidates.find((o) => o.field === c.field && o.col.index !== c.col.index && !usedCols.has(o.col.index) && o.score >= c.score - 5 && Math.abs(o.col.fillRate - c.col.fillRate) < 0.1);
    const confidence = c.score >= 80 && !rival ? 'high' : 'medium';
    usedFields.add(c.field);
    usedCols.add(c.col.index);
    suggestions.push({ field: c.field, header: c.col.header, confidence });
    Object.assign(out[c.col.index]!, {
      field: c.field,
      confidence,
      note: rival ? `Could be ${REFINERY_FIELDS[c.field]}, like "${rival.col.header}": choose one in advanced settings` : confidence === 'medium' ? `Possibly ${REFINERY_FIELDS[c.field]}; not applied automatically` : null,
    });
  }
  // A combined-format note only means something for the field it describes: "phone, email" in a permission column
  // looks like "Last, First" but is not a name.
  const NAME_FIELDS: (RefineryField | null)[] = ['fullName', 'firstName', 'lastName'];
  for (const c of out) {
    if (c.combined && !(c.combined.includes('city, state and ZIP') ? c.field === 'address' : NAME_FIELDS.includes(c.field))) c.combined = null;
  }
  for (const c of out) {
    if (c.field) continue;
    c.note = c.sensitive
      ? 'Sensitive personal attribute: never used or stored'
      : c.type === 'empty'
        ? 'Empty column'
        : c.duplicateOf
          ? `Same values as "${c.duplicateOf}"`
          : /\bfax\b/.test(normHeader(c.header))
            ? 'Fax number: not a contact channel'
            : 'Not recognized: not used';
  }
  const autoMapping = Object.fromEntries(suggestions.filter((s) => s.confidence === 'high').map((s) => [s.field, s.header]));
  return { profile: out, suggestions, autoMapping };
}

/** Masks a preview cell: emails and long digit runs (phones, IDs) are hidden, long text is shortened. */
export function maskPreviewCell(v: string): string {
  const t = v.trim();
  if (!t) return '';
  if (t.includes('@')) return `${t.slice(0, 1)}•••@${t.split('@').pop()?.slice(0, 40) ?? ''}`;
  // Dates are not identifying on their own and the admin needs to see their format.
  if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(t) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(t)) return t;
  if (/^[\d\s().+-]+$/.test(t) && t.replace(/\D/g, '').length >= 5) return `•••${t.replace(/\D/g, '').slice(-2)}`;
  const masked = t.replace(/\d{5,}|(?:\d[\s().-]*){7,}/g, (m) => `•••${m.replace(/\D/g, '').slice(-2)}`);
  return masked.length > 40 ? `${masked.slice(0, 39)}…` : masked;
}

