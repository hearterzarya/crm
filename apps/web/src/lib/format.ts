import { formatInZone, formatMoney, zonedParts, zonedWallTimeToUtc } from '@everthere/shared';

export { formatMoney };

export const fmtDateTime = (v: string | Date | null | undefined, tz: string) => (v ? formatInZone(v, tz) : '—');
export const fmtDate = (v: string | Date | null | undefined, tz: string) => (v ? formatInZone(v, tz, { dateStyle: 'medium' }) : '—');
export const fmtTime = (v: string | Date, tz: string) => formatInZone(v, tz, { hour: 'numeric', minute: '2-digit' });
export const fmtNumber = (n: number | null | undefined) => (n == null ? 'Not available' : n.toLocaleString('en-US'));
export const fmtPercent = (r: number | null | undefined) => (r == null ? 'Not available' : `${(r * 100).toFixed(1)}%`);

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function fmtRelative(v: string | Date | null | undefined) {
  if (!v) return '—';
  const diff = (new Date(v).getTime() - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 60) return rtf.format(Math.round(diff), 'second');
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  return rtf.format(Math.round(diff / 86400), 'day');
}

/** Turns snake_case keys into readable labels when no vocabulary label exists. */
export const humanize = (s: string) => s.replace(/[._]/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export type Preset = 'today' | 'yesterday' | '7d' | '30d' | 'this_month' | 'last_month' | 'custom';
export const PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'custom', label: 'Custom' },
];

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};
/** Local midnight of a calendar day in the business zone, as a UTC instant. Midnight never falls in a US DST gap. */
const midnight = (day: string, tz: string) => zonedWallTimeToUtc(`${day}T00:00`, tz)!;

export type Range = { from: string; to: string; fromDay: string; toDay: string };

/** Date presets are whole calendar days in the business time zone; `to` is exclusive. */
export function rangeFor(preset: Preset, tz: string, custom?: { fromDay: string; toDay: string }): Range {
  const p = zonedParts(new Date(), tz);
  const today = ymd(p.year, p.month, p.day);
  let fromDay = today;
  let toDay = today;
  if (preset === 'yesterday') fromDay = toDay = ymd(p.year, p.month, p.day - 1);
  else if (preset === '7d') fromDay = ymd(p.year, p.month, p.day - 6);
  else if (preset === '30d') fromDay = ymd(p.year, p.month, p.day - 29);
  else if (preset === 'this_month') fromDay = ymd(p.year, p.month, 1);
  else if (preset === 'last_month') {
    fromDay = ymd(p.year, p.month - 1, 1);
    toDay = ymd(p.year, p.month, 0);
  } else if (preset === 'custom' && custom) ({ fromDay, toDay } = custom);
  const [y, m, d] = toDay.split('-').map(Number) as [number, number, number];
  return { from: midnight(fromDay, tz).toISOString(), to: midnight(ymd(y, m, d + 1), tz).toISOString(), fromDay, toDay };
}

/** Value for <input type="datetime-local"> in a zone, and back. */
export function toLocalInput(v: string | Date, tz: string) {
  const p = zonedParts(new Date(v), tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}
export const fromLocalInput = (v: string, tz: string) => zonedWallTimeToUtc(v, tz);
