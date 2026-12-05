import { describe, expect, it } from 'vitest';
import { formatMoney, parseMoney } from '../src/money.js';
import { maskEmail, maskPhone, normalizeEmail, normalizePhone } from '../src/contact.js';
import { formatInZone, timezoneForState, utcToZonedWallTime, withinLocalWindow, zonedWallTimeToUtc } from '../src/time.js';
import { inquiryInput, passwordPolicy } from '../src/schemas.js';

describe('money', () => {
  it('parses decimal strings into integer cents without floating point error', () => {
    expect(parseMoney('19.99')).toBe(1999);
    expect(parseMoney('$1,234.5')).toBe(123450);
    expect(parseMoney('0.1')).toBe(10);
    expect(parseMoney('1.005')).toBeNull();
    expect(parseMoney('abc')).toBeNull();
  });
  it('shows "Not available" instead of a fake zero', () => {
    expect(formatMoney(null)).toBe('Not available');
    expect(formatMoney(149900)).toBe('$1,499.00');
  });
});

describe('contact normalization and masking', () => {
  it('normalizes US numbers to E.164 and rejects junk', () => {
    expect(normalizePhone('(202) 555-0123')).toBe('+12025550123');
    expect(normalizePhone('+1 202 555 0123')).toBe('+12025550123');
    expect(normalizePhone('12345')).toBeNull();
  });
  it('normalizes emails', () => {
    expect(normalizeEmail('  Ada@Example.COM ')).toBe('ada@example.com');
    expect(normalizeEmail('not-an-email')).toBeNull();
  });
  it('masks all but the last digits', () => {
    expect(maskPhone('+12025550123')).toBe('•••-•••-0123');
    expect(maskEmail('ada.lovelace@example.com')).not.toContain('lovelace');
  });
});

describe('time zones', () => {
  it('converts wall time to UTC on both sides of a DST change', () => {
    expect(zonedWallTimeToUtc('2026-03-07T10:00', 'America/New_York')?.toISOString()).toBe('2026-03-07T15:00:00.000Z');
    expect(zonedWallTimeToUtc('2026-03-09T10:00', 'America/New_York')?.toISOString()).toBe('2026-03-09T14:00:00.000Z');
  });
  it('returns null for a wall time that does not exist (spring-forward gap)', () => {
    expect(zonedWallTimeToUtc('2026-03-08T02:30', 'America/New_York')).toBeNull();
  });
  it('picks the earlier instant for an ambiguous fall-back time', () => {
    expect(zonedWallTimeToUtc('2026-11-01T01:30', 'America/New_York')?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('round-trips through the zone', () => {
    const d = new Date('2026-07-04T16:45:00Z');
    expect(utcToZonedWallTime(d, 'America/Chicago')).toBe('2026-07-04T11:45');
    expect(formatInZone(d, 'America/Los_Angeles', { hour: 'numeric', hour12: false })).toBe('09');
  });
  it('evaluates calling windows in local time', () => {
    const win = { start: '09:00', end: '20:00', days: [1, 2, 3, 4, 5, 6] };
    expect(withinLocalWindow(new Date('2026-12-02T14:00:00Z'), 'America/New_York', win)).toBe(true);
    expect(withinLocalWindow(new Date('2026-12-03T01:30:00Z'), 'America/New_York', win)).toBe(false);
  });
  it('maps states to zones', () => {
    expect(timezoneForState('ny')).toBe('America/New_York');
    expect(timezoneForState('AZ')).toBe('America/Phoenix');
    expect(timezoneForState('ZZ')).toBeNull();
  });
});

describe('input schemas', () => {
  it('requires a phone or an email on an inquiry', () => {
    expect(inquiryInput.safeParse({ firstName: 'A', requestedService: 'wifi' }).success).toBe(false);
    expect(inquiryInput.safeParse({ firstName: 'A', requestedService: 'wifi', email: 'a@example.com' }).success).toBe(true);
  });
  it('enforces the password policy', () => {
    expect(passwordPolicy.safeParse('short1').success).toBe(false);
    expect(passwordPolicy.safeParse('allletterslong').success).toBe(false);
    expect(passwordPolicy.safeParse('letters-and-1-digit').success).toBe(true);
  });
});
