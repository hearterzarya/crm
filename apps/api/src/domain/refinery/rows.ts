import {
  normalizeEmail,
  normalizePhone,
  REFINERY_SCORING,
  REFINERY_SERVICES,
  type RecordClass,
  type RefineryField,
  type RefineryRules,
  type RefineryService,
  type ScoreFactor,
} from '@everthere/shared';
import { clean, FREE_MAIL, hasAny, normCountry, normName, normState, normWebsite, normZip, parseAddressTail, parseDate, splitPersonName, words, zipMatchesState } from './normalize.js';

/**
 * Row-level refinement: everything that can be decided from one record alone. Cross-record work (duplicates,
 * CRM matches, suppression, outcome, selection) happens afterwards in set-based SQL.
 *
 * Nothing here looks at age, retirement, technical skill or anything else that could stand in for vulnerability.
 * Those columns are dropped at mapping time and are not stored.
 */

// ───────── Record type ─────────

const CONSUMER_TYPES = ['individual', 'consumer', 'person', 'personal', 'residential', 'resident', 'household', 'home', 'homeowner', 'private', 'b2c', 'retail customer', 'private individual'];
const BUSINESS_TYPES = ['business', 'company', 'corporate', 'corporation', 'b2b', 'commercial', 'enterprise', 'smb', 'small business', 'vendor', 'firm', 'llc', 'inc', 'store', 'office'];
const ORGANIZATION_TYPES = ['organization', 'organisation', 'nonprofit', 'non profit', 'not for profit', 'ngo', 'charity', 'church', 'school', 'government', 'agency', 'association', 'foundation', 'club', 'university', 'college', 'institution', 'municipality', 'hospital'];

const BUSINESS_SUFFIX = ['llc', 'l l c', 'inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'llp', 'pllc', 'lp', 'pc', 'pa', 'gmbh', 'plc', 'enterprises', 'holdings', 'group', 'services', 'solutions', 'partners', 'associates'];
const ORGANIZATION_WORDS = ['foundation', 'foundations', 'church', 'churches', 'organization', 'organizations', 'organisation', 'organisations', 'nonprofits', 'charities', 'schools', 'associations', 'clubs', 'ministries', 'ministry', 'association', 'society', 'school', 'academy', 'university', 'college', 'council', 'nonprofit', 'charity', 'club', 'department', 'county', 'city of', 'town of', 'district', 'hospital', 'clinic', 'library', 'union', 'federation', 'institute', 'temple', 'mosque', 'synagogue'];

function typeFromVocabulary(v: string | null): RecordClass | null {
  if (!v) return null;
  const w = words(v);
  const consumer = hasAny(w, CONSUMER_TYPES);
  const org = hasAny(w, ORGANIZATION_TYPES);
  const biz = hasAny(w, BUSINESS_TYPES);
  if ([consumer, org, biz].filter(Boolean).length !== 1) return null;
  return consumer ? 'consumer' : org ? 'organization' : 'business';
}

function typeFromCompany(name: string | null): RecordClass | 'company' | null {
  if (!name) return null;
  const w = words(name);
  if (hasAny(w, ORGANIZATION_WORDS)) return 'organization';
  if (hasAny(w, BUSINESS_SUFFIX)) return 'business';
  return 'company';
}

export type Classified = { classification: RecordClass; reason: string };

/** Placeholder categories that say nothing about the record ("All", "Other", "N/A"). */
const GENERIC_CATEGORY = new Set(['all', 'other', 'others', 'misc', 'miscellaneous', 'none', 'n a', 'na', 'general', 'unknown', 'uncategorized', 'various', 'default']);
const meaningful = (v: string | null) => (v && !GENERIC_CATEGORY.has(words(v).trim()) ? v : null);

/**
 * Classifies a record from explicit metadata only. A record is never treated as a consumer just because the
 * company column is empty: without positive evidence it is "unknown" and goes to review. Conflicting evidence
 * is also "unknown".
 */
export function classify(input: { recordType: string | null; businessCategory: string | null; consumerCategory: string | null; companyName: string | null; website?: string | null; email?: string | null }): Classified {
  const explicit = typeFromVocabulary(input.recordType);
  const company = typeFromCompany(input.companyName);
  const businessCategory = meaningful(input.businessCategory);
  const consumerCategory = meaningful(input.consumerCategory);
  const category = businessCategory && consumerCategory ? 'conflict' : businessCategory ? 'business' : consumerCategory ? 'consumer' : null;

  if (category === 'conflict') return { classification: 'unknown', reason: 'Both a business and a consumer category are filled in' };
  if (explicit === 'consumer') {
    if (company === 'business' || company === 'organization') return { classification: 'unknown', reason: `Record type says individual, but the company name looks like ${company === 'business' ? 'a business' : 'an organization'}` };
    if (category === 'business') return { classification: 'unknown', reason: 'Record type says individual, but a business category is filled in' };
    if (company === 'company') return { classification: 'unknown', reason: 'Record type says individual, but a company name is filled in' };
    return { classification: 'consumer', reason: `Record type "${input.recordType}"` };
  }
  if (explicit) {
    if (category === 'consumer') return { classification: 'unknown', reason: `Record type says ${explicit}, but a consumer category is filled in` };
    return { classification: explicit, reason: `Record type "${input.recordType}"` };
  }
  const unrecognized = input.recordType ? ` (record type "${input.recordType}" not recognized)` : '';
  if (company === 'business' || company === 'organization') {
    if (category === 'consumer') return { classification: 'unknown', reason: 'Company name looks like an entity, but a consumer category is filled in' };
    return { classification: company, reason: `Company name "${input.companyName}" has an entity designation${unrecognized}` };
  }
  if (category === 'business') {
    // A category such as "Church & Religious Organizations" describes an organization, not a business.
    if (hasAny(words(businessCategory), ORGANIZATION_WORDS)) return { classification: 'organization', reason: `Category "${businessCategory}"${unrecognized}` };
    return { classification: 'business', reason: `Business category "${businessCategory}"${unrecognized}` };
  }
  if (category === 'consumer') {
    if (company === 'company') return { classification: 'unknown', reason: 'Consumer category, but a company name is filled in' };
    return { classification: 'consumer', reason: `Consumer category "${consumerCategory}"${unrecognized}` };
  }
  if (company === 'company' && input.website) return { classification: 'business', reason: `Company name with a company website (${input.website})` };
  const domain = input.email?.split('@')[1];
  if (company === 'company' && domain && !FREE_MAIL.has(domain)) return { classification: 'business', reason: `Company name with a business email domain (${domain})` };
  if (company === 'company') return { classification: 'unknown', reason: `Company name without a record type${unrecognized}` };
  return { classification: 'unknown', reason: `No record type information${unrecognized}` };
}

// ───────── Service requested ─────────

/** Keyword rules in priority order: the first matching category wins. */
const SERVICE_RULES: [RefineryService, string[]][] = [
  ['printer_troubleshooting', ['printer', 'printers', 'printing', 'print', 'scanner', 'ink', 'toner']],
  ['laptop_assistance', ['laptop', 'laptops', 'notebook', 'chromebook', 'macbook']],
  ['email_assistance', ['email', 'e mail', 'emails', 'outlook', 'gmail', 'inbox', 'yahoo mail', 'aol mail', 'hotmail']],
  ['wifi_troubleshooting', ['wifi', 'wi fi', 'wireless', 'internet', 'router', 'modem', 'network', 'hotspot']],
  ['windows_support', ['windows', 'win10', 'win11', 'windows 10', 'windows 11']],
  ['new_computer_setup', ['new computer', 'new pc', 'new desktop', 'setting up new', 'set up new', 'setup new', 'data transfer', 'transfer files', 'migrate']],
  ['software_installation', ['install', 'installation', 'installing', 'software', 'office', 'antivirus', 'app', 'apps', 'program', 'programs', 'application']],
  ['computer_training', ['lesson', 'lessons', 'training', 'teach', 'tutorial', 'tutoring', 'class', 'classes', 'learn', 'learning', 'how to use', 'coaching']],
  ['household_technology', ['tablet', 'ipad', 'smart tv', 'tv', 'television', 'smartphone', 'phone setup', 'alexa', 'smart home', 'streaming', 'roku', 'camera', 'doorbell', 'smart speaker', 'echo', 'kindle']],
  ['computer_troubleshooting', ['computer', 'computers', 'pc', 'desktop', 'slow', 'virus', 'malware', 'crash', 'crashing', 'frozen', 'freezing', 'blue screen', 'tech support', 'technical support', 'repair', 'not turning on', 'will not turn on', 'won t turn on', 'pop up', 'popups', 'mac', 'imac']],
];

const SERVICE_LABELS = Object.entries(REFINERY_SERVICES).map(([key, label]) => [key as RefineryService, words(label).trim(), key.replaceAll('_', ' ')] as const);

/** Maps free text to one of the ten service categories, or null if it describes nothing we offer. */
export function serviceCategory(text: string | null): RefineryService | null {
  if (!text) return null;
  const w = words(text);
  for (const [key, label, keyWords] of SERVICE_LABELS) if (w.trim() === label || w.trim() === keyWords) return key;
  for (const [key, phrases] of SERVICE_RULES) if (hasAny(w, phrases)) return key;
  return null;
}

// ───────── Inquiry status and lead source ─────────

const NEGATIVE_STATUS = ['not interested', 'no longer interested', 'no longer needed', 'opted out', 'opt out', 'optout', 'unsubscribed', 'unsubscribe', 'do not call', 'do not contact', 'dnc', 'dnd', 'stop', 'remove', 'removed', 'wrong number', 'declined', 'refused', 'spam', 'fake', 'invalid', 'closed lost', 'lost'];
const CALLBACK_STATUS = ['callback', 'call back', 'callback requested', 'call me', 'requested call', 'requested a call', 'requested callback', 'call requested'];
const INQUIRY_STATUS = ['inquiry', 'inquiries', 'enquiry', 'inquired', 'requested', 'request', 'submitted', 'interested', 'new lead', 'new inquiry', 'quote', 'appointment', 'open', 'pending', 'asked for help', 'needs help', 'contact request'];

export type InquiryStatus = { explicit: boolean; callback: boolean; negative: boolean };

export function inquiryStatus(v: string | null): InquiryStatus {
  const w = words(v);
  if (hasAny(w, NEGATIVE_STATUS)) return { explicit: false, callback: false, negative: true };
  const callback = hasAny(w, CALLBACK_STATUS);
  return { explicit: callback || hasAny(w, INQUIRY_STATUS), callback, negative: false };
}

const THIRD_PARTY = ['purchased', 'purchase', 'bought', 'list', 'lists', 'broker', 'data broker', 'scraped', 'scrape', 'scraping', 'append', 'appended', 'cold', 'cold call', 'rented', 'rental', 'third party', '3rd party', 'data vendor', 'vendor list', 'aggregator', 'co registration', 'coreg', 'sweepstakes'];
const CUSTOMER_INITIATED = ['website', 'web form', 'webform', 'form', 'contact form', 'contact us', 'inbound', 'inbound call', 'called in', 'call in', 'phone inquiry', 'email inquiry', 'referral', 'referred', 'walk in', 'chat', 'live chat', 'landing page', 'booking', 'online booking', 'customer request', 'existing customer', 'returning customer', 'voicemail', 'text inquiry', 'sms inquiry', 'facebook lead form', 'google lead form', 'event signup', 'sign up', 'signup'];

export type SourceKind = 'customer_initiated' | 'third_party' | 'unrecognized' | 'missing';

export function sourceKind(v: string | null): SourceKind {
  if (!v) return 'missing';
  const w = words(v);
  if (hasAny(w, THIRD_PARTY)) return 'third_party';
  return hasAny(w, CUSTOMER_INITIATED) ? 'customer_initiated' : 'unrecognized';
}

// ───────── Permission and Do Not Contact ─────────

const NEGATIVE_PERMISSION = ['no', 'n', 'none', 'false', '0', 'declined', 'denied', 'revoked', 'withdrawn', 'opted out', 'opt out', 'unsubscribed', 'do not contact', 'do not call', 'dnc', 'stop'];
const GENERIC_YES = ['yes', 'y', 'true', '1', 'opt in', 'opted in', 'optin', 'granted', 'agreed', 'consented', 'x'];

export type Permission = { phone: boolean; email: boolean; revoked: boolean; generic: boolean };

/**
 * Reads channel permission. Only a named channel counts: a bare "yes" does not say whether the person agreed to
 * calls, emails or both, so it grants nothing and the record goes to authorization review.
 */
export function parsePermission(v: string | null): Permission {
  const out: Permission = { phone: false, email: false, revoked: false, generic: false };
  if (!v) return out;
  for (const token of v.toLowerCase().split(/[,;/|&+]| and /)) {
    const w = words(token);
    if (!w.trim()) continue;
    if (hasAny(w, NEGATIVE_PERMISSION) && !hasAny(w, ['yes'])) {
      out.revoked = true;
      continue;
    }
    if (hasAny(w, ['all', 'both', 'any', 'all channels'])) {
      out.phone = true;
      out.email = true;
    } else if (hasAny(w, ['phone', 'call', 'calls', 'calling', 'voice', 'telephone', 'tcpa', 'mobile'])) out.phone = true;
    else if (hasAny(w, ['email', 'e mail', 'emails'])) out.email = true;
    else if (hasAny(w, GENERIC_YES)) out.generic = true;
  }
  // A revocation anywhere in the value wins over any grant.
  if (out.revoked) return { phone: false, email: false, revoked: true, generic: false };
  return out;
}

const DNC_YES = ['y', 'yes', 'true', '1', 'x', 'dnc', 'dnd', 'do not call', 'do not contact', 'opted out', 'opt out', 'unsubscribed', 'suppressed', 'blocked'];
const DNC_NO = ['n', 'no', 'false', '0', 'none', 'clear', 'ok', 'callable', 'contactable', 'not on dnc'];

/** Do Not Contact flag. Unrecognized values are treated as "do not contact"; uncertainty never permits contact. */
export function parseDnc(v: string | null): { dnc: boolean; unrecognized: boolean } {
  if (!v) return { dnc: false, unrecognized: false };
  const w = words(v);
  if (DNC_NO.includes(w.trim())) return { dnc: false, unrecognized: false };
  if (hasAny(w, DNC_YES)) return { dnc: true, unrecognized: false };
  return { dnc: true, unrecognized: true };
}

// ───────── Evaluation ─────────

export type ColumnIndex = Partial<Record<RefineryField, number>>;

/** Resolves a sheet's field→header mapping to column positions. Headers that are not in the sheet are ignored. */
export function columnIndex(headers: string[], map: Partial<Record<RefineryField, string>>): ColumnIndex {
  const out: ColumnIndex = {};
  for (const [field, header] of Object.entries(map) as [RefineryField, string][]) {
    const i = headers.indexOf(header);
    if (i >= 0) out[field] = i;
  }
  return out;
}

export type Breakdown = Record<ScoreFactor, number>;

export type EvaluatedRow = {
  externalId: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  phone: string | null;
  email: string | null;
  country: string | null;
  state: string | null;
  city: string | null;
  zip: string | null;
  address: string | null;
  website: string | null;
  serviceText: string | null;
  serviceCategory: RefineryService | null;
  inquiryStatus: string | null;
  leadSource: string | null;
  sourceDate: Date | null;
  consentAt: Date | null;
  consentSource: string | null;
  permPhone: boolean;
  permEmail: boolean;
  dncFlag: boolean;
  classification: RecordClass;
  classReason: string;
  issues: string[];
  geoOk: boolean;
  serviceOk: boolean;
  filterOk: boolean;
  provenanceOk: boolean;
  provenanceIssue: string | null;
  score: number;
  breakdown: Breakdown;
};

export type RowContext = { rules: RefineryRules; referenceTime: Date; cities: Set<string>; leadSources: string[] };

export const rowContext = (rules: RefineryRules, referenceTime: Date): RowContext => ({
  rules,
  referenceTime,
  cities: new Set(rules.cities.map((c) => c.toLowerCase())),
  leadSources: rules.leadSources.map((s) => s.toLowerCase()),
});

const DAY = 864e5;

/** Data-quality notes. Short stable codes so they can be counted in SQL; labels live in ISSUE_LABELS. */
export const ISSUE_LABELS = {
  phone_missing: 'No phone number',
  phone_invalid: 'Phone number is not a valid number',
  email_missing: 'No email address',
  email_invalid: 'Email address is not valid',
  name_missing: 'No name',
  state_invalid: 'State not recognized',
  country_invalid: 'Country not recognized',
  country_inferred: 'Country column missing; United States assumed from a US state',
  zip_invalid: 'ZIP code not valid',
  zip_padded: 'ZIP code had a dropped leading zero',
  name_multiple: 'Name names more than one person; the first is kept',
  name_reordered: 'Name was written "Last, First"',
  location_from_address: 'City, state or ZIP taken from the street address',
  zip_state_mismatch: 'ZIP code does not belong to the state',
  website_invalid: 'Website is not a valid domain',
  record_empty: 'No name, company, contact or address: nothing to refine',
  column_count_mismatch: 'Row has more cells than the header',
  date_invalid: 'Inquiry date not recognized',
  date_future: 'Inquiry date is in the future',
  consent_date_invalid: 'Consent date not recognized',
  consent_date_future: 'Consent date is in the future',
  dnc_unrecognized: 'Do Not Contact value not recognized; treated as Do Not Contact',
  status_negative: 'Inquiry status says the person does not want contact',
  permission_revoked: 'Permission was declined or revoked',
} as const;
export type IssueCode = keyof typeof ISSUE_LABELS;

/** Normalizes, classifies, checks and scores one source row. Pure and deterministic for a given context. */
export function evaluateRow(cells: string[], cols: ColumnIndex, ctx: RowContext): EvaluatedRow {
  const get = (f: RefineryField, max?: number) => {
    const i = cols[f];
    return i === undefined ? null : clean(cells[i], max);
  };
  const issues: IssueCode[] = [];
  const now = ctx.referenceTime.getTime();

  let firstName = normName(get('firstName', 100));
  let lastName = normName(get('lastName', 100));
  if (!firstName && !lastName) {
    const split = splitPersonName(get('fullName', 200));
    firstName = split.first;
    lastName = split.last;
    if (split.multiple) issues.push('name_multiple');
    if (split.reordered) issues.push('name_reordered');
  }
  if (!firstName && !lastName) issues.push('name_missing');

  const rawPhone = get('phone', 40);
  const phone = rawPhone ? normalizePhone(rawPhone) : null;
  if (!rawPhone) issues.push('phone_missing');
  else if (!phone) issues.push('phone_invalid');
  const rawEmail = get('email', 254);
  const email = rawEmail ? normalizeEmail(rawEmail) : null;
  if (!rawEmail) issues.push('email_missing');
  else if (!email) issues.push('email_invalid');

  let address = get('address', 200);
  const tail = parseAddressTail(address);
  const rawState = get('state', 60);
  let state = normState(rawState);
  if (rawState && !state) issues.push('state_invalid');
  const rawCountry = get('country', 60);
  let country = normCountry(rawCountry);
  if (rawCountry && !country) issues.push('country_invalid');
  let city = normName(get('city', 100));
  const zipped = normZip(get('zip', 20));
  if (cols.zip !== undefined && get('zip') && !zipped.zip) issues.push('zip_invalid');
  if (zipped.padded) issues.push('zip_padded');
  // A combined "street, city, ST ZIP" address fills the location fields that are missing, never overrides them.
  if (tail && (!city || !state || !zipped.zip)) {
    address = tail.street;
    city ||= normName(tail.city);
    state ||= tail.state;
    zipped.zip ||= tail.zip;
    issues.push('location_from_address');
  }
  if (cols.country === undefined && state && !country) {
    country = 'US';
    issues.push('country_inferred');
  }
  if (zipMatchesState(zipped.zip, state) === false) issues.push('zip_state_mismatch');
  const rawWebsite = get('website', 300);
  const website = normWebsite(rawWebsite);
  if (rawWebsite && !website) issues.push('website_invalid');

  const rawDate = get('sourceDate', 60);
  let sourceDate = parseDate(rawDate);
  if (rawDate && !sourceDate) issues.push('date_invalid');
  if (sourceDate && sourceDate.getTime() > now + DAY) {
    issues.push('date_future');
    sourceDate = null;
  }
  const rawConsentAt = get('consentTimestamp', 60);
  let consentAt = parseDate(rawConsentAt);
  if (rawConsentAt && !consentAt) issues.push('consent_date_invalid');
  if (consentAt && consentAt.getTime() > now + DAY) {
    issues.push('consent_date_future');
    consentAt = null;
  }

  const companyName = get('companyName', 200);
  const { classification, reason: classReason } = classify({ recordType: get('recordType', 100), businessCategory: get('businessCategory', 100), consumerCategory: get('consumerCategory', 100), companyName, website, email });
  if (!firstName && !lastName && !companyName && !rawPhone && !rawEmail && !address) issues.push('record_empty');

  const serviceText = get('serviceRequirement', 500);
  const category = serviceCategory(serviceText);
  const status = get('inquiryStatus', 100);
  const st = inquiryStatus(status);
  if (st.negative) issues.push('status_negative');
  const leadSource = get('leadSource', 120);
  const srcKind = sourceKind(leadSource);
  const consentSource = get('consentSource', 120);
  const consentKind = sourceKind(consentSource);
  const perm = parsePermission(get('contactPermission', 120));
  if (perm.revoked) issues.push('permission_revoked');
  const dncParsed = parseDnc(get('doNotContact', 40));
  if (dncParsed.unrecognized) issues.push('dnc_unrecognized');
  const dncFlag = dncParsed.dnc || st.negative || perm.revoked;

  // Permission only counts for a channel whose value is valid.
  const permPhone = perm.phone && phone !== null;
  const permEmail = perm.email && email !== null;

  const { rules } = ctx;
  const geoOk = country === rules.country && (rules.states.length === 0 || (state !== null && rules.states.includes(state))) && (ctx.cities.size === 0 || (city !== null && ctx.cities.has(city.toLowerCase())));
  const serviceOk = category !== null && rules.serviceCategories.includes(category);
  const fromOk = !rules.inquiryFrom || (sourceDate !== null && sourceDate.getTime() >= Date.parse(`${rules.inquiryFrom}T00:00:00Z`));
  const toOk = !rules.inquiryTo || (sourceDate !== null && sourceDate.getTime() < Date.parse(`${rules.inquiryTo}T00:00:00Z`) + DAY);
  const sourceFilterOk = ctx.leadSources.length === 0 || (leadSource !== null && ctx.leadSources.some((s) => leadSource.toLowerCase().includes(s)));
  const filterOk = fromOk && toOk && sourceFilterOk;

  // Provenance: documented customer-initiated source, a dated consent with its own source, and a named channel.
  let provenanceIssue: string | null = null;
  if (srcKind === 'missing') provenanceIssue = 'No lead source recorded';
  else if (srcKind === 'third_party') provenanceIssue = `Lead source "${leadSource}" is a third-party or purchased source`;
  else if (srcKind === 'unrecognized') provenanceIssue = `Lead source "${leadSource}" is not recognized as customer-initiated`;
  else if (!consentAt) provenanceIssue = 'No consent date recorded';
  else if (consentKind === 'missing') provenanceIssue = 'No consent source recorded';
  else if (consentKind === 'third_party') provenanceIssue = `Consent source "${consentSource}" is a third-party source`;
  else if (perm.revoked) provenanceIssue = 'Permission was declined or revoked';
  else if (!perm.phone && !perm.email) provenanceIssue = perm.generic ? 'Permission does not name a channel (phone or email)' : 'No contact permission recorded';
  else if (!permPhone && !permEmail) provenanceIssue = 'Permission covers only a channel whose contact value is missing or invalid';
  const provenanceOk = provenanceIssue === null;

  // Scoring uses source facts only. Reviews change eligibility, never the score.
  const W = REFINERY_SCORING.weights;
  const explicit = st.explicit || (srcKind === 'customer_initiated' && serviceText !== null);
  const recent = explicit && sourceDate !== null && now - sourceDate.getTime() <= rules.recentDays * DAY;
  const verified = (consentKind === 'customer_initiated' || consentKind === 'unrecognized') && (permPhone || permEmail);
  const breakdown: Breakdown = {
    explicitInquiry: explicit ? W.explicitInquiry : 0,
    serviceMatch: serviceOk ? W.serviceMatch : 0,
    recentInquiry: recent ? W.recentInquiry : 0,
    callbackRequested: st.callback ? W.callbackRequested : 0,
    verifiedContact: verified ? W.verifiedContact : 0,
  };
  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);

  return {
    externalId: get('recordId', 100),
    firstName,
    lastName,
    companyName,
    phone,
    email,
    country,
    state,
    city,
    zip: zipped.zip,
    address,
    website,
    serviceText,
    serviceCategory: category,
    inquiryStatus: status,
    leadSource,
    sourceDate,
    consentAt,
    consentSource,
    permPhone,
    permEmail,
    dncFlag,
    classification,
    classReason,
    issues,
    geoOk,
    serviceOk,
    filterOk,
    provenanceOk,
    provenanceIssue,
    score,
    breakdown,
  };
}

/** Rebuilds the reason for each score factor from a stored record, so explanations never drift from the data. */
export function scoreExplanation(
  r: { breakdown: unknown; serviceCategory: string | null; inquiryStatus: string | null; leadSource: string | null; sourceDate: Date | null; consentSource: string | null; permPhone: boolean; permEmail: boolean },
  recentDays: number,
) {
  const b = (r.breakdown ?? {}) as Partial<Breakdown>;
  const service = r.serviceCategory ? REFINERY_SERVICES[r.serviceCategory as RefineryService] : null;
  const channels = [r.permPhone && 'phone', r.permEmail && 'email'].filter(Boolean).join(' and ');
  const reasons: Record<ScoreFactor, [string, string]> = {
    explicitInquiry: [r.inquiryStatus ? `Inquiry status "${r.inquiryStatus}"` : `Customer-initiated source "${r.leadSource}" with a described need`, r.inquiryStatus ? `Status "${r.inquiryStatus}" is not an inquiry` : 'No inquiry status and no customer-initiated request'],
    serviceMatch: [`Requested service: ${service}`, service ? `${service} is not in this run's services` : 'Requested service does not match anything we offer'],
    recentInquiry: [`Inquiry on ${r.sourceDate?.toISOString().slice(0, 10)}, within ${recentDays} days`, r.sourceDate ? `Inquiry on ${r.sourceDate.toISOString().slice(0, 10)} is older than ${recentDays} days or not an explicit inquiry` : 'No inquiry date'],
    callbackRequested: ['Customer asked for a callback', 'No callback request recorded'],
    verifiedContact: [`Consent from "${r.consentSource}" for ${channels}`, 'No customer-provided consent for a valid channel'],
  };
  return (Object.keys(REFINERY_SCORING.weights) as ScoreFactor[]).map((k) => {
    const points = b[k] ?? 0;
    return { factor: k, label: REFINERY_SCORING.labels[k], points, max: REFINERY_SCORING.weights[k], met: points > 0, reason: reasons[k][points > 0 ? 0 : 1] };
  });
}
