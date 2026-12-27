import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';

const store = new Map<string, Buffer>();
vi.mock('@vercel/blob', () => ({
  put: async (key: string, body: Buffer | Readable) => void store.set(key, Buffer.isBuffer(body) ? body : await buffer(body)),
  get: async (key: string) => (store.has(key) ? { statusCode: 200, stream: new Blob([new Uint8Array(store.get(key)!)]).stream() } : null),
  del: async (key: string) => void store.delete(key),
}));
const { openStored, shred, storeBuffer, storeUpload } = await import('../../src/domain/refinery/files.js');

beforeEach(() => vi.stubEnv('VERCEL', '1'));
afterEach(() => {
  vi.unstubAllEnvs();
  store.clear();
});

it('keeps files encrypted in Blob storage on Vercel, reads them back, and rejects tampering', async () => {
  const text = 'name,phone\nAda,(813) 555-0101\n';
  const up = await storeUpload(config, Readable.from([Buffer.from(text)]), 'csv', 1000);
  const ex = await storeBuffer(config, Buffer.from(text));
  for (const f of [up, ex]) {
    expect(store.get(f.storageKey)!.toString('latin1')).not.toContain('555');
    expect((await buffer(await openStored(config, f.storageKey, f.fileKeyEnc))).toString()).toBe(text);
  }
  store.get(up.storageKey)![15]! ^= 1;
  await expect(openStored(config, up.storageKey, up.fileKeyEnc).then(buffer)).rejects.toThrow();
  await shred(config, ex.storageKey);
  await expect(openStored(config, ex.storageKey, ex.fileKeyEnc)).rejects.toThrow('no longer in storage');
});
