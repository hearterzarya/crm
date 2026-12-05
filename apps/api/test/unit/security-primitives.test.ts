import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from '../../src/lib/crypto.js';
import { hotp, verifyTotp, base32Encode } from '../../src/lib/totp.js';
import { safeCell, toCsv } from '../../src/lib/tabular.js';
import { verifyGhlSignature } from '../../src/integrations/ghl/webhooks.js';

describe('TOTP (RFC 4226 / RFC 6238 SHA-1 vectors)', () => {
  const secret = Buffer.from('12345678901234567890');
  it('matches the RFC 4226 HOTP values', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => hotp(secret, c))).toEqual([
      '755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489',
    ]);
  });
  it('matches the RFC 6238 8-digit values', () => {
    const at = (t: number) => hotp(secret, Math.floor(t / 30), 8);
    expect([59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map(at)).toEqual([
      '94287082', '07081804', '14050471', '89005924', '69279037', '65353130',
    ]);
  });
  it('accepts one step of clock drift and nothing more', () => {
    const b32 = base32Encode(secret);
    const now = 1_700_000_000_000;
    const code = hotp(secret, Math.floor(now / 30_000));
    expect(verifyTotp(b32, code, now)).toBe(Math.floor(now / 30_000));
    expect(verifyTotp(b32, code, now + 30_000)).toBe(Math.floor(now / 30_000));
    expect(verifyTotp(b32, code, now + 90_000)).toBeNull();
    expect(verifyTotp(b32, 'abcdef', now)).toBeNull();
  });
});

describe('secrets and passwords', () => {
  const key = Buffer.alloc(32, 7).toString('base64');
  it('round-trips encrypted secrets and detects tampering', () => {
    const env = encryptSecret('pit-123', key);
    expect(env).not.toContain('pit-123');
    expect(decryptSecret(env, key)).toBe('pit-123');
    const parts = env.split('.');
    parts[3] = Buffer.from('x'.repeat(7)).toString('base64url');
    expect(() => decryptSecret(parts.join('.'), key)).toThrow();
    expect(() => decryptSecret(env, Buffer.alloc(32, 8).toString('base64'))).toThrow();
  });
  it('hashes passwords with a per-hash salt', async () => {
    const [a, b] = await Promise.all([hashPassword('long-password-1'), hashPassword('long-password-1')]);
    expect(a).not.toBe(b);
    expect(await verifyPassword('long-password-1', a)).toBe(true);
    expect(await verifyPassword('long-password-2', a)).toBe(false);
  });
});

describe('spreadsheet export sanitizing', () => {
  it('neutralizes formula-leading cells', () => {
    for (const v of ['=SUM(A1)', '+1', '-2+3', '@cmd', '\tx', '\rx']) expect(String(safeCell(v)).startsWith("'")).toBe(true);
    expect(safeCell('Plain text')).toBe('Plain text');
    expect(safeCell(42)).toBe(42);
  });
  it('quotes CSV fields and keeps the sanitizer', () => {
    const csv = toCsv({ title: 't', columns: [{ key: 'a', label: 'A' }], rows: [{ a: '=HYPERLINK("x")' }, { a: 'x,"y"' }] });
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('"x,""y"""');
  });
});

describe('GHL webhook signature', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const body = Buffer.from('{"type":"ContactCreate","locationId":"loc1"}');
  const sig = sign(null, body, privateKey).toString('base64');
  it('accepts the exact signed bytes', () => {
    expect(verifyGhlSignature(body, sig, [publicKey])).toBe(true);
  });
  it('rejects altered bodies, other keys and junk', () => {
    expect(verifyGhlSignature(Buffer.from(`${body} `), sig, [publicKey])).toBe(false);
    expect(verifyGhlSignature(body, sig, [generateKeyPairSync('ed25519').publicKey])).toBe(false);
    expect(verifyGhlSignature(body, undefined, [publicKey])).toBe(false);
    expect(verifyGhlSignature(body, 'not-base64!', [publicKey])).toBe(false);
  });
  it('accepts either key during rotation', () => {
    expect(verifyGhlSignature(body, sig, [generateKeyPairSync('ed25519').publicKey, publicKey])).toBe(true);
  });
});
