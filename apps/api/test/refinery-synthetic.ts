/**
 * Deterministic synthetic databases for refinery tests and benchmarks. Every value is fictional: phone numbers use
 * the 555 exchange and emails use example.com (the directory layout also uses a "synthetic." local part at public
 * mail domains, to exercise free-mail detection; nothing is ever sent). Ground truth counts are returned so tests can
 * check accuracy.
 */
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import ExcelJS from 'exceljs';

/** standard and alternate: lead lists with inquiry and consent columns. directory: a business directory laid out like
 * the real 322,677-row upload (company, address, contact, category; no inquiry or consent evidence). */
export type Layout = 'standard' | 'alternate' | 'directory';

export const HEADERS: Record<Layout, string[]> = {
  standard: ['Record ID', 'First Name', 'Last Name', 'Company', 'Record Type', 'Phone', 'Email', 'Country', 'State', 'City', 'ZIP', 'Service Needed', 'Inquiry Status', 'Lead Source', 'Inquiry Date', 'Contact Permission', 'Consent Date', 'Consent Source', 'DNC'],
  directory: ['CompanyName', 'CompanyAddress', 'City', 'ZipCode', 'State', 'Phone', 'Fax', 'Email', 'Website', 'ContactName', 'Category'],
  alternate: ['id', 'full_name', 'organization_name', 'type', 'mobile_phone', 'e-mail address', 'ctry', 'st', 'town', 'postal', 'request', 'status', 'source', 'created_at', 'opt_in', 'opt_in_timestamp', 'opt_in_source', 'do_not_call'],
};

const STATES = ['FL', 'FL', 'FL', 'GA', 'TX', 'NY', 'CA', 'OH', 'NC', 'AZ'];
const CITIES: Record<string, string> = { FL: 'Tampa', GA: 'Atlanta', TX: 'Austin', NY: 'Albany', CA: 'Fresno', OH: 'Dayton', NC: 'Durham', AZ: 'Tucson' };
// Enough area codes that every row up to ~2.5 million gets a distinct 555 number unless a duplicate is injected on purpose.
const AREA = '201 202 203 205 206 207 208 209 210 212 213 214 215 216 217 218 219 224 225 228 229 231 234 239 240 248 251 252 253 254 256 260 262 267 269 270 276 281 301 302 303 304 305 307 308 309 310 312 313 314 315 316 317 318 319 320 321 323 325 330 334 336 337 339 347 351 352 360 361 386 401 402 404 405 406 407 408 409 410 412 413 414 415 417 419 423 425 432 434 435 440 443 469 478 479 480 484 501 502 503 504 505 507 508 509 510 512 513 515 516 517 518 520 530 540 541 559 561 562 563 567 570 571 573 574 575 580 585 586 601 602 603 605 606 607 608 609 610 612 614 615 616 617 618 619 620 623 626 630 631 636 641 646 650 651 660 661 662 678 682 701 702 703 704 706 707 708 712 713 714 715 716 717 718 719 720 724 727 731 732 734 740 754 757 760 763 765 770 772 773 774 775 781 785 786 801 802 803 804 805 806 808 810 812 813 814 815 816 817 818 828 830 831 832 843 845 847 848 850 856 857 858 859 860 862 863 864 865 870 901 903 904 906 907 908 909 910 912 913 914 915 916 917 918 919 920 925 928 931 936 937 940 941 949 951 952 954 956 970 971 972 973 978 979 980 985 989'.split(' ');
const SERVICES = ['My laptop will not turn on', 'Printer offline, needs setup', 'Help setting up new computer', 'Wi-Fi keeps dropping', 'Outlook email not syncing', 'Install Microsoft Office', 'Windows update stuck', 'Computer running very slow', 'Lessons on using my tablet', 'Smart TV setup'];
const FIRST = ['Avery', 'Jordan', 'Riley', 'Casey', 'Morgan', 'Quinn', 'Rowan', 'Skyler', 'Emerson', 'Hayden'];
const LAST = ['Example', 'Sample', 'Testcase', 'Fixture', 'Placeholder', 'Synthetic', 'Mock', 'Demo'];

/** Small seeded PRNG (mulberry32) so a given seed always produces the same file. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Truth = {
  rows: number;
  businesses: number;
  organizations: number;
  unknown: number;
  consumers: number;
  /** standard/alternate: later copies of an earlier phone and email. directory: exact copies plus shared phones. */
  injectedDuplicates: number;
  invalidContact: number;
  dnc: number;
  exactDuplicates: number;
  emptyRecords: number;
};

const pick = <T,>(r: () => number, list: readonly T[]) => list[Math.floor(r() * list.length)]!;
const phoneFor = (i: number) => `(${AREA[i % AREA.length]}) 555-${String(Math.floor(i / AREA.length) % 10_000).padStart(4, '0')}`;
const day = (now: number, daysAgo: number) => new Date(now - daysAgo * 864e5).toISOString().slice(0, 10);

/** Yields data rows (without the header) plus the ground truth once the generator finishes. */
export function* syntheticRows(count: number, layout: Layout, seed = 7, now = Date.UTC(2026, 11, 1)): Generator<string[], Truth> {
  const r = rng(seed);
  if (layout === 'directory') return yield* directoryRows(count, seed);
  const truth: Truth = { rows: count, businesses: 0, organizations: 0, unknown: 0, consumers: 0, injectedDuplicates: 0, invalidContact: 0, dnc: 0, exactDuplicates: 0, emptyRecords: 0 };
  const seen: { phone: string; email: string }[] = [];
  for (let i = 0; i < count; i++) {
    const kindRoll = r();
    const kind = kindRoll < 0.3 ? 'business' : kindRoll < 0.38 ? 'organization' : kindRoll < 0.45 ? 'unknown' : 'consumer';
    const first = pick(r, FIRST);
    const last = pick(r, LAST);
    let phone = phoneFor(i);
    let email = `synthetic.${i}@example.com`;
    const roll = r();
    if (roll < 0.04) {
      // Invalid contact details on both channels.
      phone = '12345';
      email = 'not-an-email';
      truth.invalidContact++;
    } else if (roll < 0.07 && seen.length) {
      // A later copy of an earlier record's phone and email: a known duplicate.
      const earlier = seen[Math.floor(r() * seen.length)]!;
      phone = earlier.phone;
      email = earlier.email;
      truth.injectedDuplicates++;
    } else if (seen.length < 50_000) seen.push({ phone, email });
    else if (r() < 0.01) seen[Math.floor(r() * seen.length)] = { phone, email };

    const state = pick(r, STATES);
    const hasService = kind === 'consumer' ? r() < 0.55 : r() < 0.2;
    const service = hasService ? (r() < 0.85 ? pick(r, SERVICES) : 'Lawn mowing quote') : '';
    const status = hasService ? (r() < 0.25 ? 'Callback requested' : 'Inquiry submitted') : '';
    const source = pick(r, ['Website form', 'Website form', 'Inbound call', 'Purchased list', '']);
    const permission = pick(r, ['phone, email', 'phone, email', 'email', 'yes', 'no', '']);
    const consentKnown = permission !== '' && permission !== 'no';
    const dnc = r() < 0.02 ? 'Y' : 'N';
    if (dnc === 'Y') truth.dnc++;
    const company = kind === 'business' ? `${last} Services LLC` : kind === 'organization' ? `${last} Community Foundation` : '';
    const type = kind === 'business' ? 'Business' : kind === 'organization' ? 'Nonprofit' : kind === 'consumer' ? 'Individual' : '';
    truth[kind === 'consumer' ? 'consumers' : kind === 'business' ? 'businesses' : kind === 'organization' ? 'organizations' : 'unknown']++;
    const inquiry = day(now, Math.floor(r() * 400));
    const consentAt = consentKnown ? `${inquiry}T15:04:05Z` : '';
    const consentSource = consentKnown ? (source === 'Inbound call' ? 'Inbound call' : 'Website form') : '';

    yield layout === 'standard'
      ? [`R${i + 1}`, first, last, company, type, phone, email, 'USA', state, CITIES[state]!, String(30000 + (i % 9000)), service, status, source, inquiry, permission, consentAt, consentSource, dnc]
      : [`R${i + 1}`, `${first} ${last}`, company, type, phone, email, 'United States', state === 'FL' ? 'Florida' : state, CITIES[state]!, String(30000 + (i % 9000)), service, status, source, inquiry, permission, consentAt, consentSource, dnc === 'Y' ? 'yes' : 'no'];
  }
  return truth;
}

const TRADES = ['Realty', 'Dental Care', 'Home Loans', 'Insurance', 'Properties', 'Auto Repair', 'Bakery', 'Law Office'];
const CATEGORIES = ['Real Estate Agents', 'Mortgage Brokers', 'Dentists', 'Insurance Agents'];

/**
 * A Florida business directory. Each row's expected class follows from one piece of evidence: an entity word in the
 * name, a specific category, a company website, a company email domain, or (for "unknown") none of these.
 * Nobody in it is a consumer.
 */
function* directoryRows(count: number, seed: number): Generator<string[], Truth> {
  const r = rng(seed);
  const truth: Truth = { rows: count, businesses: 0, organizations: 0, unknown: 0, consumers: 0, injectedDuplicates: 0, invalidContact: 0, dnc: 0, exactDuplicates: 0, emptyRecords: 0 };
  const recent: string[][] = [];
  const phones: string[] = [];
  for (let i = 0; i < count; i++) {
    const roll = r();
    if (roll < 0.003 && recent.length) {
      const copy = recent[Math.floor(r() * recent.length)]!;
      truth.exactDuplicates++;
      truth.injectedDuplicates++;
      truth[copy[10] === 'Churches & Religious Organizations' || copy[0]!.endsWith('Church') ? 'organizations' : copy[11] === 'u' ? 'unknown' : 'businesses']++;
      yield copy.slice(0, 11);
      continue;
    }
    if (roll < 0.005) {
      // Nothing to contact or identify: only a location and a placeholder category.
      truth.emptyRecords++;
      truth.invalidContact++; // no phone and no email
      truth.unknown++;
      // The street-less ZIP+city pair is unique per row, so these are empty records, not exact duplicates.
      yield ['', '', `Tampa ${i}`, String(33600 + (i % 400)), 'FL', '', '', '', '', '', 'All'];
      continue;
    }
    const last = pick(r, LAST);
    const first = pick(r, FIRST);
    const plain = `${last} ${pick(r, TRADES)} ${i}`;
    const zip = String(33000 + (i % 999));
    const street = `${100 + (i % 9800)} Main St`;
    const withTail = r() < 0.02;
    let phone = phoneFor(i);
    if (phones.length && r() < 0.05) {
      phone = phones[Math.floor(r() * phones.length)]!;
      truth.injectedDuplicates++;
    } else if (phones.length < 20_000) phones.push(phone);
    const fax = r() < 0.34 ? phoneFor(i + 1_000_000) : '';
    const freeMail = `synthetic.${i}@${pick(r, ['gmail.com', 'yahoo.com', 'aol.com'])}`;
    const corpMail = `contact@co${i}.example.com`;
    const contact = r() < 0.13 ? `${last}, ${first}` : r() < 0.03 ? `${first} & ${pick(r, FIRST)} ${last}` : `${first} ${last}`;
    const k = r();
    let company = plain;
    let category = 'All';
    let website = '';
    let email = r() < 0.4 ? freeMail : corpMail;
    let cls: 'businesses' | 'organizations' | 'unknown';
    if (k < 0.05) {
      company = `${last} Community Church`;
      cls = 'organizations';
    } else if (k < 0.08) {
      category = 'Churches & Religious Organizations';
      cls = 'organizations';
    } else if (k < 0.33) {
      company = `${last} Realty LLC`;
      cls = 'businesses';
    } else if (k < 0.48) {
      category = pick(r, CATEGORIES);
      cls = 'businesses';
    } else if (k < 0.73) {
      website = r() < 0.1 ? `www.co${i}.example.com^^co${i}.example.net` : `www.co${i}.example.com`;
      cls = 'businesses';
    } else if (k < 0.83) {
      email = corpMail;
      cls = 'businesses';
    } else {
      email = freeMail;
      cls = 'unknown';
    }
    truth[cls]++;
    const row = [company, withTail ? `${street}, Tampa, FL ${zip}` : street, withTail ? '' : 'Tampa', withTail ? '' : zip, 'FL', phone, fax, email, website, contact, category];
    if (recent.length < 1000) recent.push([...row, cls === 'unknown' ? 'u' : '']);
    else if (r() < 0.01) recent[Math.floor(r() * recent.length)] = [...row, cls === 'unknown' ? 'u' : ''];
    yield row;
  }
  return truth;
}

const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** Streams a CSV to disk without holding it in memory. */
export async function writeSyntheticCsv(path: string, count: number, layout: Layout = 'standard', seed = 7): Promise<Truth> {
  const out = createWriteStream(path);
  out.write(`${HEADERS[layout].map(csvCell).join(',')}\n`);
  const gen = syntheticRows(count, layout, seed);
  for (let step = gen.next(); ; step = gen.next()) {
    if (step.done) {
      out.end();
      await once(out, 'finish');
      return step.value;
    }
    if (!out.write(`${step.value.map(csvCell).join(',')}\n`)) await once(out, 'drain');
  }
}

/** Streams an XLSX to disk. `sheets` > 1 splits rows across several worksheets with the same headers. */
export async function writeSyntheticXlsx(path: string, count: number, layout: Layout = 'standard', sheets = 1, seed = 7): Promise<Truth> {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: path, useSharedStrings: false, useStyles: false });
  const per = Math.ceil(count / sheets);
  const gen = syntheticRows(count, layout, seed);
  let ws = wb.addWorksheet('Sheet 1');
  ws.addRow(HEADERS[layout]).commit();
  let n = 0;
  for (let step = gen.next(); ; step = gen.next()) {
    if (step.done) {
      ws.commit();
      await wb.commit();
      return step.value;
    }
    if (n > 0 && n % per === 0) {
      ws.commit();
      ws = wb.addWorksheet(`Sheet ${n / per + 1}`);
      ws.addRow(HEADERS[layout]).commit();
    }
    ws.addRow(step.value).commit();
    n++;
  }
}
