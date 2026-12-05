/** Time-zone helpers built on Intl only, so they behave identically in the browser and on the server. */

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Wall-clock parts of an instant in a time zone. weekday: 0 = Sunday. */
export function zonedParts(instant: Date, tz: string): Parts {
  const p: Record<string, string> = {};
  for (const { type, value } of formatter(tz).formatToParts(instant)) p[type] = value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: WEEKDAYS.indexOf(p.weekday ?? ''),
  };
}

function offsetMs(instant: Date, tz: string): number {
  const z = zonedParts(instant, tz);
  const asUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Converts a wall-clock time ("2026-03-08T02:30") in `tz` to a UTC instant.
 * Returns null for times that do not exist in that zone (the spring-forward gap) and resolves
 * ambiguous fall-back times to the earlier occurrence.
 */
export function zonedWallTimeToUtc(local: string, tz: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const candidates = [offsetMs(new Date(naive - 864e5 / 2), tz), offsetMs(new Date(naive + 864e5 / 2), tz)]
    .map((off) => new Date(naive - off))
    .filter((c) => {
      const z = zonedParts(c, tz);
      return z.year === y && z.month === mo && z.day === d && z.hour === h && z.minute === mi;
    })
    .sort((a, b) => a.getTime() - b.getTime());
  return candidates[0] ?? null;
}

/** Formats an instant as a wall-clock "YYYY-MM-DDTHH:mm" string in `tz` (for datetime-local inputs). */
export function utcToZonedWallTime(instant: Date, tz: string): string {
  const z = zonedParts(instant, tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${z.year}-${pad(z.month)}-${pad(z.day)}T${pad(z.hour)}:${pad(z.minute)}`;
}

export function formatInZone(instant: Date | string, tz: string, opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }) {
  return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz }).format(new Date(instant));
}

/** True when `instant` falls inside the [start, end) local window on an allowed weekday in `tz`. */
export function withinLocalWindow(instant: Date, tz: string, window: { start: string; end: string; days: number[] }): boolean {
  const z = zonedParts(instant, tz);
  if (!window.days.includes(z.weekday)) return false;
  const minutes = z.hour * 60 + z.minute;
  const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  return minutes >= toMin(window.start) && minutes < toMin(window.end);
}

/** Best-effort US time zone from a state code, used only when the customer has not told us their zone. */
const STATE_TZ: Record<string, string> = {
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York',
  ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', NH: 'America/New_York',
  NJ: 'America/New_York', NY: 'America/New_York', NC: 'America/New_York', OH: 'America/New_York', PA: 'America/New_York',
  RI: 'America/New_York', SC: 'America/New_York', VT: 'America/New_York', VA: 'America/New_York', WV: 'America/New_York',
  IN: 'America/Indiana/Indianapolis', KY: 'America/New_York', AL: 'America/Chicago', AR: 'America/Chicago', IL: 'America/Chicago',
  IA: 'America/Chicago', KS: 'America/Chicago', LA: 'America/Chicago', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', NE: 'America/Chicago', ND: 'America/Chicago', OK: 'America/Chicago', SD: 'America/Chicago',
  TN: 'America/Chicago', TX: 'America/Chicago', WI: 'America/Chicago', AZ: 'America/Phoenix', CO: 'America/Denver',
  ID: 'America/Boise', MT: 'America/Denver', NM: 'America/Denver', UT: 'America/Denver', WY: 'America/Denver',
  CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles', WA: 'America/Los_Angeles',
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
};

export function timezoneForState(state: string | null | undefined): string | null {
  return state ? (STATE_TZ[state.toUpperCase()] ?? null) : null;
}
