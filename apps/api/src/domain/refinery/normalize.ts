/** Value normalization for refinery source cells. Pure functions; nothing here touches the database. */

const STATE_NAMES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  PR: 'Puerto Rico', GU: 'Guam', VI: 'U.S. Virgin Islands', AS: 'American Samoa', MP: 'Northern Mariana Islands',
};

export const US_STATES = {
  byCode: STATE_NAMES,
  byName: Object.fromEntries(Object.entries(STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code])) as Record<string, string>,
};

/** Removes control and zero-width characters, collapses whitespace (including non-breaking spaces) and trims. */
export function clean(v: string | undefined, max = 500): string | null {
  if (v === undefined) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
  const t = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u2060\uFEFF]/g, '').replace(/[\s\u00A0]+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/** Two-letter state code from a code or a full name ("Florida", "fl", "Fla." is not guessed). */
export function normState(v: string | null): string | null {
  if (!v) return null;
  const t = v.replace(/\./g, '').trim();
  const up = t.toUpperCase();
  if (up.length === 2 && up in STATE_NAMES) return up;
  return US_STATES.byName[t.toLowerCase()] ?? null;
}

const US_NAMES = new Set(['us', 'usa', 'u s', 'u s a', 'united states', 'united states of america', 'america']);
const COUNTRY_NAMES: Record<string, string> = { canada: 'CA', mexico: 'MX', 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', india: 'IN', philippines: 'PH', australia: 'AU' };

/** ISO 3166 alpha-2 country code, or null when the value is not recognized. */
export function normCountry(v: string | null): string | null {
  if (!v) return null;
  const t = v
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (US_NAMES.has(t)) return 'US';
  if (COUNTRY_NAMES[t]) return COUNTRY_NAMES[t];
  return /^[a-z]{2}$/.test(t) ? t.toUpperCase() : null;
}

/**
 * Five-digit ZIP (ZIP+4 is shortened). Spreadsheets often drop the leading zero of New England ZIPs, so a
 * four-digit number is padded; the caller records that as a data-quality note rather than hiding it.
 */
export function normZip(v: string | null): { zip: string | null; padded: boolean } {
  if (!v) return { zip: null, padded: false };
  // "33101-1234", "33101 1234", and lists such as "33101, 33102" (the first is kept).
  const m = /^(\d{4,5})(?:[-\s]?\d{4})?(?:\s*[,;/].*)?$/.exec(v.trim());
  if (!m) return { zip: null, padded: false };
  return { zip: m[1]!.padStart(5, '0'), padded: m[1]!.length === 4 };
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

/**
 * Parses the date formats seen in exports: ISO 8601, US month/day/year, and Excel serial day numbers.
 * Day/month order is never guessed for ambiguous values beyond the US convention the source files use.
 */
export function parseDate(v: string | null): Date | null {
  if (!v) return null;
  const t = v.trim();
  let d: Date | null = null;
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) d = new Date(t.length === 10 ? `${t}T00:00:00Z` : t);
  else if (/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(t)) {
    const [datePart = '', timePart] = t.split(/\s+/, 2);
    const [mm, dd, yy] = datePart.split('/').map(Number) as [number, number, number];
    const year = yy < 100 ? 2000 + yy : yy;
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      d = new Date(Date.UTC(year, mm - 1, dd));
      if (d.getUTCDate() !== dd) d = null;
      const time = timePart && /^(\d{1,2}):(\d{2})/.exec(timePart);
      if (d && time) d.setUTCHours(Number(time[1]), Number(time[2]));
    }
  } else if (/^\d{5}(\.\d+)?$/.test(t)) {
    const serial = Number(t);
    if (serial > 20_000 && serial < 80_000) d = new Date(EXCEL_EPOCH + serial * 864e5);
  }
  if (!d || Number.isNaN(d.getTime())) return null;
  const year = d.getUTCFullYear();
  return year >= 1990 && year <= 2100 ? d : null;
}

/** Lower-cased words for vocabulary matching. */
export const words = (v: string | null) =>
  v
    ? ` ${v
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()} `
    : ' ';

/** True if any of the phrases occurs as whole words in the text produced by `words`. */
export const hasAny = (text: string, phrases: readonly string[]) => phrases.some((p) => text.includes(` ${p} `));

/**
 * First three ZIP digits by state (USPS). Used only to flag records whose ZIP and state disagree; a mismatch is a
 * data-quality note, never a reason to drop a record.
 */
const ZIP3: Record<string, [number, number][]> = Object.fromEntries(
  Object.entries({
    AL: '350-369', AK: '995-999', AZ: '850-865', AR: '716-729', CA: '900-961', CO: '800-816', CT: '060-069', DE: '197-199',
    DC: '200-205,569', FL: '320-349', GA: '300-319,398-399', HI: '967-968', ID: '832-838', IL: '600-629', IN: '460-479',
    IA: '500-528', KS: '660-679', KY: '400-427', LA: '700-714', ME: '039-049', MD: '206-219', MA: '010-027,055',
    MI: '480-499', MN: '550-567', MS: '386-397', MO: '630-658', MT: '590-599', NE: '680-693', NV: '889-898', NH: '030-038',
    NJ: '070-089', NM: '870-884', NY: '005,063,100-149', NC: '270-289', ND: '580-588', OH: '430-459', OK: '730-732,734-749',
    OR: '970-979', PA: '150-196', RI: '028-029', SC: '290-299', SD: '570-577', TN: '370-385', TX: '733,750-799,885',
    UT: '840-847', VT: '050-059', VA: '201,220-246', WA: '980-994', WV: '247-268', WI: '530-549', WY: '820-831',
    PR: '006-007,009', VI: '008', GU: '969',
  }).map(([st, spec]) => [st, spec.split(',').map((range) => {
    const [a, b = a] = range.split('-').map(Number) as [number, number?];
    return [a, b] as [number, number];
  })]),
);

/** False when the ZIP cannot belong to the state; null when either is missing or the state has no table entry. */
export function zipMatchesState(zip: string | null, state: string | null): boolean | null {
  const ranges = state ? ZIP3[state] : undefined;
  if (!zip || !ranges) return null;
  const z = Number(zip.slice(0, 3));
  return ranges.some(([a, b]) => z >= a && z <= b);
}

const HONORIFIC = /^(?:mr|mrs|ms|miss|mx|dr|prof|rev)\.?\s+/i;
const SUFFIX = /^(?:jr|sr|ii|iii|iv|md|phd|esq|dds|cpa)\.?$/i;

/** Letters, spaces, apostrophes, hyphens and periods only; title case when the source is all upper or all lower. */
export function normName(v: string | null, max = 100): string | null {
  const t = clean(v?.replace(/[^\p{L}\p{M}' .-]+/gu, ' '), max)?.replace(/^[ .'-]+|[ '-]+$/g, '');
  if (!t) return null;
  if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
  return t.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

export type PersonName = { first: string | null; last: string | null; multiple: boolean; reordered: boolean };

/**
 * Splits a combined name column. "Smith, John" becomes first John, last Smith. Several people in one cell
 * ("John & Jane Smith", "John Smith; Jane Doe") keep the first person and are flagged, never merged or guessed.
 */
export function splitPersonName(v: string | null): PersonName {
  const out: PersonName = { first: null, last: null, multiple: false, reordered: false };
  let t = clean(v ?? undefined, 200);
  if (!t) return out;
  const people = t.split(/\s+(?:&|and|\+)\s+|\s*[;/|]\s*/i).filter(Boolean);
  t = people[0] ?? '';
  if (people.length > 1) {
    out.multiple = true;
    // "John & Jane Smith": the first person shares the surname written once at the end.
    const lastWord = people.at(-1)!.split(' ');
    if (!t.includes(' ') && !t.includes(',') && lastWord.length > 1) t = `${t} ${lastWord.at(-1)}`;
  }
  const commas = t.split(',').map((x) => x.trim()).filter(Boolean);
  if (commas.length === 2 && SUFFIX.test(commas[1]!)) t = `${commas[0]} ${commas[1]}`;
  else if (commas.length === 2 && !commas[0]!.includes(' ') && commas[1]!.split(' ').length <= 2) {
    t = `${commas[1]} ${commas[0]}`;
    out.reordered = true;
  } else if (commas.length >= 2) {
    out.multiple = true;
    t = commas[0]!;
  }
  const parts = (normName(t.replace(HONORIFIC, ''), 200) ?? '').split(' ').filter(Boolean);
  if (!parts.length) return out;
  const suffix = parts.length > 2 && SUFFIX.test(parts.at(-1)!) ? ` ${parts.pop()}` : '';
  out.first = (parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0]!).slice(0, 100);
  out.last = parts.length > 1 ? `${parts.at(-1)}${suffix}`.slice(0, 100) : null;
  return out;
}

/** Bare domain of a website value ("https://www.Example.com/about" becomes "example.com"), or null. */
export function normWebsite(v: string | null): string | null {
  const first = clean(v ?? undefined, 300)?.split(/\^\^|[\s,;|]+/)[0];
  if (!first) return null;
  const host = first.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\d?\./, '').split(/[/?#:]/)[0]!;
  return /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,24}$/.test(host) ? host : null;
}

/** "123 Main St, Miami, FL 33101": street, city, state and ZIP; null when the tail is not city, state and ZIP. */
export function parseAddressTail(v: string | null): { street: string | null; city: string; state: string; zip: string } | null {
  const m = v ? /^(.*?),\s*([A-Za-z][A-Za-z .'-]*?),?\s+([A-Za-z]{2}|[A-Za-z]+(?: [A-Za-z]+)?)\.?,?\s+(\d{5})(?:-\d{4})?$/.exec(v.trim()) : null;
  if (!m) return null;
  const state = normState(m[3]!);
  if (!state) return null;
  return { street: clean(m[1], 200), city: m[2]!.trim(), state, zip: m[4]! };
}

/** Consumer mailbox providers. A company name with an email at any other domain is evidence of a business. */
export const FREE_MAIL = new Set(
  'gmail.com googlemail.com yahoo.com ymail.com rocketmail.com hotmail.com outlook.com live.com msn.com aol.com aim.com icloud.com me.com mac.com comcast.net att.net sbcglobal.net bellsouth.net verizon.net cox.net charter.net earthlink.net juno.com netzero.net protonmail.com proton.me gmx.com mail.com zoho.com frontier.com windstream.net centurylink.net embarqmail.com optonline.net roadrunner.com rr.com twc.com spectrum.net hughes.net'.split(' '),
);
