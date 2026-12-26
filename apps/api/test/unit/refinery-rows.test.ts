import { refineryRules } from '@everthere/shared';
import { describe, expect, it } from 'vitest';
import { analyzeColumns, detectHeaderRow, isSensitiveHeader, maskPreviewCell, normHeader, SheetProfiler } from '../../src/domain/refinery/mapping.js';
import { clean, normCountry, normName, normState, normWebsite, normZip, parseAddressTail, parseDate, splitPersonName, zipMatchesState } from '../../src/domain/refinery/normalize.js';
import { classify, columnIndex, evaluateRow, inquiryStatus, parseDnc, parsePermission, rowContext, scoreExplanation, serviceCategory, sourceKind } from '../../src/domain/refinery/rows.js';
import { HEADERS as SYNTH_HEADERS, type Layout, syntheticRows } from '../refinery-synthetic.js';

const NOW = new Date('2026-12-01T00:00:00Z');
const ctx = rowContext(refineryRules.parse({}), NOW);

const HEADERS = ['First Name', 'Last Name', 'Company', 'Record Type', 'Phone', 'Email', 'Country', 'State', 'City', 'Service Needed', 'Inquiry Status', 'Lead Source', 'Inquiry Date', 'Contact Permission', 'Consent Date', 'Consent Source', 'DNC'];
/** Profiles rows the way an upload is analyzed and returns the analysis. */
function analyze(headers: string[], rows: string[][]) {
  const p = new SheetProfiler(headers);
  for (const r of rows) p.add(r);
  return analyzeColumns(p.profile());
}
function sample(layout: Layout, n = 300) {
  const gen = syntheticRows(n, layout);
  const out: string[][] = [];
  for (let s = gen.next(); !s.done; s = gen.next()) out.push(s.value);
  return out;
}
const base: Record<string, string> = {
  'First Name': 'Avery',
  'Last Name': 'Example',
  Company: '',
  'Record Type': 'Individual',
  Phone: '(813) 555-0142',
  Email: 'Avery@Example.com ',
  Country: 'USA',
  State: 'Florida',
  City: 'Tampa',
  'Service Needed': 'My printer is offline',
  'Inquiry Status': 'Callback requested',
  'Lead Source': 'Website form',
  'Inquiry Date': '2026-11-20',
  'Contact Permission': 'phone, email',
  'Consent Date': '2026-11-20T15:00:00Z',
  'Consent Source': 'Website form',
  DNC: 'N',
};
const cols = columnIndex(HEADERS, analyze(HEADERS, [HEADERS.map((h) => base[h] ?? ''), HEADERS.map((h) => ({ ...base, Company: 'Acme LLC' })[h] ?? '')]).autoMapping);
const row = (over: Record<string, string> = {}) => evaluateRow(HEADERS.map((h) => ({ ...base, ...over })[h] ?? ''), cols, ctx);

describe('normalization', () => {
  it('normalizes states, countries, ZIP codes and dates', () => {
    expect(normState('florida')).toBe('FL');
    expect(normState(' fl ')).toBe('FL');
    expect(normState('Fla')).toBeNull();
    expect(normCountry('United States of America')).toBe('US');
    expect(normCountry('U.S.A.')).toBe('US');
    expect(normCountry('Canada')).toBe('CA');
    expect(normCountry('Narnia')).toBeNull();
    expect(normZip('33602-1234')).toEqual({ zip: '33602', padded: false });
    expect(normZip('2134')).toEqual({ zip: '02134', padded: true });
    expect(normZip('ABCDE').zip).toBeNull();
    expect(parseDate('2026-11-20')?.toISOString()).toBe('2026-11-20T00:00:00.000Z');
    expect(parseDate('11/20/2026')?.toISOString()).toBe('2026-11-20T00:00:00.000Z');
    expect(parseDate('2/30/2026')).toBeNull();
    expect(parseDate('46000')?.toISOString().slice(0, 10)).toBe('2025-12-09');
    expect(parseDate('yesterday')).toBeNull();
  });
  it('cleans text, ZIP lists, names, websites and addresses', () => {
    const zw = String.fromCharCode(0x200b);
    expect(clean(`  Tampa${zw}  Bay\t`)).toBe('Tampa Bay');
    expect(normZip('33101 1234').zip).toBe('33101');
    expect(normZip('33101, 33102').zip).toBe('33101');
    expect(normName('JOHN')).toBe('John');
    expect(normName("o'brien")).toBe("O'Brien");
    expect(splitPersonName('Smith, John')).toEqual({ first: 'John', last: 'Smith', multiple: false, reordered: true });
    expect(splitPersonName('John & Jane Smith')).toMatchObject({ first: 'John', last: 'Smith', multiple: true });
    expect(splitPersonName('Dr. Avery Example Jr.')).toMatchObject({ first: 'Avery', last: 'Example Jr.', multiple: false });
    expect(normWebsite('https://www.Example.com/contact^^other.example.net')).toBe('example.com');
    expect(normWebsite('not a site')).toBeNull();
    expect(parseAddressTail('100 Main St, Tampa, FL 33602')).toEqual({ street: '100 Main St', city: 'Tampa', state: 'FL', zip: '33602' });
    expect(parseAddressTail('100 Main St')).toBeNull();
    expect(zipMatchesState('33602', 'FL')).toBe(true);
    expect(zipMatchesState('30301', 'FL')).toBe(false);
    expect(zipMatchesState(null, 'FL')).toBeNull();
  });
});

describe('classification', () => {
  const c = (o: Partial<Parameters<typeof classify>[0]>) => classify({ recordType: null, businessCategory: null, consumerCategory: null, companyName: null, ...o }).classification;
  it('uses explicit record types and categories', () => {
    expect(c({ recordType: 'Individual' })).toBe('consumer');
    expect(c({ recordType: 'B2B' })).toBe('business');
    expect(c({ recordType: 'Nonprofit' })).toBe('organization');
    expect(c({ businessCategory: 'Plumbing' })).toBe('business');
    expect(c({ consumerCategory: 'Homeowner' })).toBe('consumer');
    expect(c({ companyName: 'Acme Holdings LLC' })).toBe('business');
    expect(c({ companyName: 'Grace Community Church' })).toBe('organization');
  });
  it('never assumes a consumer without evidence, and treats conflicts as unknown', () => {
    expect(c({})).toBe('unknown');
    expect(c({ companyName: 'Blue Door' })).toBe('unknown');
    expect(c({ recordType: 'Individual', companyName: 'Acme LLC' })).toBe('unknown');
    expect(c({ businessCategory: 'Retail', consumerCategory: 'Homeowner' })).toBe('unknown');
    expect(c({ recordType: 'Individual', businessCategory: 'Retail' })).toBe('unknown');
    expect(c({ recordType: 'whatever' })).toBe('unknown');
  });
  it('reads directory evidence: a company website or company email domain makes a business, free mail does not', () => {
    expect(c({ companyName: 'Blue Door', website: 'bluedoor.example.com' })).toBe('business');
    expect(c({ companyName: 'Blue Door', email: 'info@bluedoor.example.com' })).toBe('business');
    expect(c({ companyName: 'Blue Door', email: 'someone@gmail.com' })).toBe('unknown');
    expect(c({ email: 'info@bluedoor.example.com' })).toBe('unknown');
    expect(c({ companyName: 'Blue Door', businessCategory: 'All' })).toBe('unknown');
    expect(c({ companyName: 'Blue Door', businessCategory: 'Churches & Religious Organizations' })).toBe('organization');
    expect(c({ companyName: 'Blue Door', businessCategory: 'Real Estate Agents' })).toBe('business');
  });
});

describe('vocabularies', () => {
  it('maps service requests to the ten categories, and nothing else', () => {
    expect(serviceCategory('Printer offline, needs setup')).toBe('printer_troubleshooting');
    expect(serviceCategory('My laptop will not turn on')).toBe('laptop_assistance');
    expect(serviceCategory('Outlook email not syncing')).toBe('email_assistance');
    expect(serviceCategory('Wi-Fi keeps dropping')).toBe('wifi_troubleshooting');
    expect(serviceCategory('Windows update stuck')).toBe('windows_support');
    expect(serviceCategory('Help setting up new computer')).toBe('new_computer_setup');
    expect(serviceCategory('Install Microsoft Office')).toBe('software_installation');
    expect(serviceCategory('Lessons on using my tablet')).toBe('computer_training');
    expect(serviceCategory('Smart TV setup')).toBe('household_technology');
    expect(serviceCategory('Computer running very slow')).toBe('computer_troubleshooting');
    expect(serviceCategory('Wi-Fi troubleshooting')).toBe('wifi_troubleshooting');
    expect(serviceCategory('Lawn mowing quote')).toBeNull();
    expect(serviceCategory(null)).toBeNull();
  });
  it('reads inquiry status and lead source conservatively', () => {
    expect(inquiryStatus('Callback requested')).toEqual({ explicit: true, callback: true, negative: false });
    expect(inquiryStatus('Inquiry submitted').explicit).toBe(true);
    expect(inquiryStatus('Not interested')).toEqual({ explicit: false, callback: false, negative: true });
    expect(inquiryStatus('Do not call - requested callback earlier').negative).toBe(true);
    expect(sourceKind('Website form')).toBe('customer_initiated');
    expect(sourceKind('Purchased list')).toBe('third_party');
    expect(sourceKind('Website form (appended data)')).toBe('third_party');
    expect(sourceKind('Trade show')).toBe('unrecognized');
    expect(sourceKind(null)).toBe('missing');
  });
  it('grants permission only for named channels; any revocation wins', () => {
    expect(parsePermission('phone, email')).toMatchObject({ phone: true, email: true, revoked: false });
    expect(parsePermission('Email only')).toMatchObject({ phone: false, email: true });
    expect(parsePermission('TCPA')).toMatchObject({ phone: true });
    expect(parsePermission('yes')).toEqual({ phone: false, email: false, revoked: false, generic: true });
    expect(parsePermission('phone; revoked')).toEqual({ phone: false, email: false, revoked: true, generic: false });
    expect(parsePermission('no')).toMatchObject({ revoked: true });
  });
  it('treats an unrecognized Do Not Contact value as Do Not Contact', () => {
    expect(parseDnc('N')).toEqual({ dnc: false, unrecognized: false });
    expect(parseDnc('Yes')).toEqual({ dnc: true, unrecognized: false });
    expect(parseDnc('maybe?')).toEqual({ dnc: true, unrecognized: true });
    expect(parseDnc('')).toEqual({ dnc: false, unrecognized: false });
  });
});

describe('evaluateRow', () => {
  it('normalizes contact details and scores a documented, recent callback request at 100', () => {
    const r = row();
    expect(r).toMatchObject({ phone: '+18135550142', email: 'avery@example.com', state: 'FL', country: 'US', classification: 'consumer', geoOk: true, serviceOk: true, provenanceOk: true, permPhone: true, permEmail: true, dncFlag: false, score: 100 });
    expect(r.breakdown).toEqual({ explicitInquiry: 35, serviceMatch: 25, recentInquiry: 15, callbackRequested: 15, verifiedContact: 10 });
  });
  it('does not count recency for inquiries older than the window, or future dates', () => {
    expect(row({ 'Inquiry Date': '2025-01-01' }).breakdown.recentInquiry).toBe(0);
    const future = row({ 'Inquiry Date': '2027-06-01' });
    expect(future.sourceDate).toBeNull();
    expect(future.issues).toContain('date_future');
  });
  it('quarantines records without documented authorization instead of assuming consent', () => {
    expect(row({ 'Lead Source': 'Purchased list' })).toMatchObject({ provenanceOk: false, provenanceIssue: expect.stringMatching(/third-party/) });
    expect(row({ 'Contact Permission': 'yes' })).toMatchObject({ provenanceOk: false, provenanceIssue: 'Permission does not name a channel (phone or email)' });
    expect(row({ 'Consent Date': '' })).toMatchObject({ provenanceOk: false, provenanceIssue: 'No consent date recorded' });
    // Permission for phone only counts if the phone number is valid.
    expect(row({ 'Contact Permission': 'phone', Phone: '12345' })).toMatchObject({ provenanceOk: false, permPhone: false });
  });
  it('flags Do Not Contact from the column, a negative status or declined permission', () => {
    expect(row({ DNC: 'Y' }).dncFlag).toBe(true);
    expect(row({ 'Inquiry Status': 'Not interested' }).dncFlag).toBe(true);
    expect(row({ 'Contact Permission': 'declined' }).dncFlag).toBe(true);
  });
  it('applies the location rules', () => {
    expect(row({ State: 'GA' }).geoOk).toBe(false);
    expect(row({ Country: 'Canada' }).geoOk).toBe(false);
    const cityCtx = rowContext(refineryRules.parse({ cities: ['Orlando'] }), NOW);
    expect(evaluateRow(HEADERS.map((h) => base[h] ?? ''), cols, cityCtx).geoOk).toBe(false);
  });
  it('gives the same score whatever other columns hold: age and similar data are never inputs', () => {
    const headers = [...HEADERS, 'Age', 'Retired', 'Tech skill'];
    const mapping = analyze(headers, [[...HEADERS.map((h) => base[h] ?? ''), '67', 'Yes', 'Low']]).autoMapping;
    expect(Object.values(mapping)).not.toContain('Age');
    expect(Object.values(mapping)).not.toContain('Retired');
    const c2 = columnIndex(headers, mapping);
    const young = evaluateRow([...HEADERS.map((h) => base[h] ?? ''), '25', 'No', 'Expert'], c2, ctx);
    const old = evaluateRow([...HEADERS.map((h) => base[h] ?? ''), '82', 'Yes', 'None'], c2, ctx);
    expect(old.score).toBe(young.score);
    expect(old.breakdown).toEqual(young.breakdown);
  });
  it('explains every factor from the stored fields', () => {
    const r = row({ 'Inquiry Status': 'Inquiry submitted', 'Inquiry Date': '2025-01-01' });
    const ex = scoreExplanation({ ...r, breakdown: r.breakdown }, 90);
    expect(ex.map((f) => [f.factor, f.points])).toEqual([
      ['explicitInquiry', 35],
      ['serviceMatch', 25],
      ['recentInquiry', 0],
      ['callbackRequested', 0],
      ['verifiedContact', 10],
    ]);
    expect(ex[2]!.reason).toMatch(/older than 90 days/);
  });
});

describe('column analysis', () => {
  it('normalizes header spellings', () => {
    expect(normHeader('CompanyName')).toBe('company name');
    expect(normHeader('ZipCode')).toBe('zip code');
    expect(normHeader('Address1')).toBe('address 1');
    expect(normHeader('E-Mail_Address')).toBe('e mail address');
    expect(normHeader('URLField')).toBe('url field');
  });
  it('maps both lead-list layouts completely and automatically', () => {
    const std = analyze(SYNTH_HEADERS.standard, sample('standard'));
    expect(Object.keys(std.autoMapping)).toHaveLength(SYNTH_HEADERS.standard.length);
    expect(std.autoMapping).toMatchObject({ recordId: 'Record ID', companyName: 'Company', sourceDate: 'Inquiry Date', consentTimestamp: 'Consent Date', consentSource: 'Consent Source', leadSource: 'Lead Source', doNotContact: 'DNC' });
    // "phone, email" looks like "Last, First" but a permission column is not a name.
    expect(std.profile.find((c) => c.header === 'Contact Permission')?.combined).toBeNull();
    const alt = analyze(SYNTH_HEADERS.alternate, sample('alternate'));
    expect(alt.autoMapping).toMatchObject({ fullName: 'full_name', companyName: 'organization_name', recordType: 'type', phone: 'mobile_phone', email: 'e-mail address', state: 'st', zip: 'postal', contactPermission: 'opt_in', consentTimestamp: 'opt_in_timestamp', doNotContact: 'do_not_call' });
  });
  it('maps the business-directory layout and explains every column it leaves out', () => {
    const d = analyze(SYNTH_HEADERS.directory, sample('directory', 2000));
    expect(d.autoMapping).toEqual({
      companyName: 'CompanyName',
      address: 'CompanyAddress',
      city: 'City',
      zip: 'ZipCode',
      state: 'State',
      phone: 'Phone',
      email: 'Email',
      website: 'Website',
      fullName: 'ContactName',
      businessCategory: 'Category',
    });
    const col = (h: string) => d.profile.find((p) => p.header === h)!;
    expect(col('Fax')).toMatchObject({ field: null, note: 'Fax number: not a contact channel' });
    expect(col('ContactName').combined).toMatch(/Last, First/);
    expect(col('Phone')).toMatchObject({ type: 'phone', confidence: 'high' });
  });
  it('detects contact columns by content when headers are unhelpful', () => {
    const m = analyze(['col1', 'col2', 'col3'], [
      ['(813) 555-0100', 'a@example.com', 'blue'],
      ['(813) 555-0101', 'b@example.com', 'green'],
      ['(813) 555-0102', 'c@example.com', 'red'],
    ]);
    expect(m.autoMapping).toEqual({ email: 'col2', phone: 'col1' });
    expect(m.profile[2]).toMatchObject({ field: null, note: 'Not recognized: not used' });
  });
  it('trusts content over a contradicting header, and leaves ties for the administrator', () => {
    const contradict = analyze(['Email'], [['(813) 555-0100'], ['(813) 555-0101']]);
    expect(contradict.autoMapping).toEqual({ phone: 'Email' });
    const tie = analyze(['Phone', 'Mobile'], [['(813) 555-0100', '(813) 555-0200'], ['(813) 555-0101', '(813) 555-0201']]);
    expect(tie.autoMapping.phone).toBeUndefined();
    expect(tie.suggestions).toContainEqual({ field: 'phone', header: 'Phone', confidence: 'medium' });
  });
  it('profiles empty, duplicate and ragged columns', () => {
    const p = new SheetProfiler(['Email', 'Contact copy', 'Notes']);
    p.add(['a@example.com', 'a@example.com', '']);
    p.add(['b@example.com', 'b@example.com', '', 'stray']);
    const a = analyzeColumns(p.profile());
    expect(p.ragged).toBe(1);
    expect(a.profile[1]).toMatchObject({ duplicateOf: 'Email', field: null, note: 'Same values as "Email"' });
    const named = analyze(['Lead Source', 'Consent Source'], [['Website form', 'Website form']]);
    expect(named.autoMapping).toEqual({ leadSource: 'Lead Source', consentSource: 'Consent Source' });
    expect(a.profile[2]).toMatchObject({ type: 'empty', note: 'Empty column' });
  });
  it('finds the header row below title rows', () => {
    expect(detectHeaderRow([['Florida business list'], ['Exported 2026'], ['Name', 'Phone', 'Email'], ['A', '(813) 555-0100', 'a@example.com']])).toBe(2);
    expect(detectHeaderRow([['Name', 'Phone'], ['A', '(813) 555-0100']])).toBe(0);
  });
  it('never maps sensitive columns and masks previews', () => {
    for (const h of ['Age', 'DOB', 'Date of Birth', 'Annual Income', 'Retired?', 'Medical notes', 'Gender']) expect(isSensitiveHeader(h)).toBe(true);
    for (const h of ['Phone', 'Usage', 'Page', 'Agency name']) expect(isSensitiveHeader(h)).toBe(false);
    expect(maskPreviewCell('(813) 555-0142')).toBe('•••42');
    expect(maskPreviewCell('avery@example.com')).toBe('a•••@example.com');
    expect(maskPreviewCell('2026-11-20')).toBe('2026-11-20');
    expect(maskPreviewCell('Tampa')).toBe('Tampa');
  });
});
