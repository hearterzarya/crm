import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { del, get, put } from '@vercel/blob';
import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import type { Config } from '../../config.js';
import { decryptSecret, encryptSecret } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';

/**
 * Encrypted file storage for refinery uploads and exports. Each file gets its own random AES-256-GCM key, stored
 * only wrapped by ENCRYPTION_KEY. Layout on disk: [12-byte IV][ciphertext][16-byte auth tag].
 * Deleting the wrapped key and the file makes the contents unrecoverable even if a disk copy survives.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;

export type StoredFile = { storageKey: string; fileKeyEnc: string; sha256: string; sizeBytes: number };

/** Vercel functions share no disk, so there the same ciphertext is kept in a private Blob store instead. */
const onVercel = () => Boolean(process.env.VERCEL);

const dir = (config: Config) => resolve(config.REFINERY_STORAGE_DIR);
const pathOf = (config: Config, storageKey: string) => {
  if (!/^[a-z0-9-]+\.bin$/.test(storageKey)) throw new Error('Invalid storage key');
  return join(dir(config), storageKey);
};

export type FileFormat = 'csv' | 'xlsx';

/** Format from the extension, confirmed by content: XLSX is a ZIP container; CSV must be text without NUL bytes. */
export function formatFromName(name: string): FileFormat {
  const ext = name.toLowerCase().split('.').pop();
  if (ext === 'csv') return 'csv';
  if (ext === 'xlsx') return 'xlsx';
  throw new AppError('validation_failed', 'Upload a .csv or .xlsx file');
}

function checkMagic(format: FileFormat, head: Buffer) {
  const zip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  if (format === 'xlsx' && !zip) throw new AppError('validation_failed', 'This file is not a valid .xlsx workbook');
  if (format === 'csv' && (zip || head.includes(0))) throw new AppError('validation_failed', 'This file is not a plain-text CSV');
}

/**
 * Streams an upload straight to encrypted storage, hashing the plaintext and enforcing the size limit on the way.
 * Nothing is buffered beyond the stream's chunks.
 */
export async function storeUpload(config: Config, input: Readable, format: FileFormat, maxBytes: number): Promise<StoredFile> {
  await mkdir(dir(config), { recursive: true, mode: 0o700 });
  const storageKey = `${randomUUID()}.bin`;
  const tmp = `${pathOf(config, storageKey)}.part`;
  const key = randomBytes(32);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const hash = createHash('sha256');
  let size = 0;
  let checked = false;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) return cb(new AppError('validation_failed', `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`));
      try {
        if (!checked) checkMagic(format, chunk.subarray(0, 4096));
      } catch (err) {
        return cb(err as Error);
      }
      checked = true;
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    const out = createWriteStream(tmp, { mode: 0o600 });
    out.write(iv);
    await pipeline(input, meter, cipher, out);
    if (size === 0) throw new AppError('validation_failed', 'The file is empty');
    await appendFile(tmp, cipher.getAuthTag());
    if (onVercel()) {
      await put(storageKey, createReadStream(tmp), { access: 'private' });
      await rm(tmp, { force: true });
    } else await rename(tmp, pathOf(config, storageKey));
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { storageKey, fileKeyEnc: encryptSecret(key.toString('base64'), config.ENCRYPTION_KEY), sha256: hash.digest('hex'), sizeBytes: size };
}

/** Encrypts an in-memory buffer (exports are bounded in size) to storage. */
export async function storeBuffer(config: Config, data: Buffer): Promise<Omit<StoredFile, 'sha256'>> {
  const storageKey = `${randomUUID()}.bin`;
  const key = randomBytes(32);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  if (onVercel()) await put(storageKey, body, { access: 'private' });
  else {
    await mkdir(dir(config), { recursive: true, mode: 0o700 });
    await writeFile(pathOf(config, storageKey), body, { mode: 0o600 });
  }
  return { storageKey, fileKeyEnc: encryptSecret(key.toString('base64'), config.ENCRYPTION_KEY), sizeBytes: data.length };
}

/**
 * Opens a stored file as a plaintext stream. The auth tag is checked when the stream ends, so a tampered file
 * fails the read with an error instead of being silently accepted.
 */
export async function openStored(config: Config, storageKey: string, fileKeyEnc: string | null): Promise<Readable> {
  if (!fileKeyEnc) throw new AppError('not_found', 'This file has been deleted');
  const path = pathOf(config, storageKey);
  const key = Buffer.from(decryptSecret(fileKeyEnc, config.ENCRYPTION_KEY), 'base64');
  if (onVercel()) {
    // ponytail: held in memory; files are small there (4 MB uploads). Stream it if the upload limit is ever raised.
    const blob = await get(storageKey, { access: 'private' });
    if (blob?.statusCode !== 200) throw new AppError('not_found', 'This file is no longer in storage');
    const body = await buffer(blob.stream);
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, IV_BYTES));
    decipher.setAuthTag(body.subarray(-TAG_BYTES));
    return Readable.from([body.subarray(IV_BYTES, -TAG_BYTES)]).pipe(decipher);
  }
  const { size } = await stat(path).catch(() => {
    throw new AppError('not_found', 'This file is no longer in storage');
  });
  const fh = await open(path, 'r');
  const head = Buffer.alloc(IV_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    await fh.read(head, 0, IV_BYTES, 0);
    await fh.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await fh.close();
  }
  const decipher = createDecipheriv('aes-256-gcm', key, head);
  decipher.setAuthTag(tag);
  if (size === IV_BYTES + TAG_BYTES) {
    decipher.end();
    return decipher;
  }
  return createReadStream(path, { start: IV_BYTES, end: size - TAG_BYTES - 1 }).pipe(decipher);
}

/** Secure deletion: callers clear the wrapped key in the database; this removes the ciphertext. */
export async function shred(config: Config, storageKey: string | null) {
  if (!storageKey) return;
  const path = pathOf(config, storageKey);
  if (onVercel()) await del(storageKey);
  else await rm(path, { force: true });
}

// ───────── Streaming row readers ─────────

export type SourceRow = { sheet: string; sourceRow: number; cells: string[] };

function cellText(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'object') {
    const o = v as { richText?: { text: string }[]; text?: unknown; result?: unknown; error?: unknown };
    if (o.richText) return o.richText.map((t) => t.text).join('');
    if (o.result !== undefined) return cellText(o.result);
    if (o.text !== undefined) return cellText(o.text);
    return '';
  }
  return String(v);
}

/**
 * Yields every non-empty row of the selected sheets (header rows included) without loading the file into memory.
 * XLSX uses ExcelJS's streaming reader; its shared-strings table is the only part held in memory.
 */
export async function* readRows(format: FileFormat, input: Readable, sheets?: ReadonlySet<string>): AsyncGenerator<SourceRow> {
  if (format === 'csv') {
    const parser = Papa.parse(Papa.NODE_STREAM_INPUT, { skipEmptyLines: 'greedy' }) as unknown as Transform;
    input.on('error', (err) => parser.destroy(err));
    input.pipe(parser);
    let n = 0;
    for await (const row of parser as AsyncIterable<string[]>) {
      n++;
      yield { sheet: 'CSV', sourceRow: n, cells: n === 1 && row[0] ? [row[0].replace(/^﻿/, ''), ...row.slice(1)] : row };
    }
    return;
  }
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(input, { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit', entries: 'emit' } as ConstructorParameters<typeof ExcelJS.stream.xlsx.WorkbookReader>[1]);
  for await (const ws of reader as unknown as AsyncIterable<AsyncIterable<{ number: number; values: unknown[] }> & { name: string }>) {
    const wanted = !sheets || sheets.has(ws.name);
    // Rows of unselected sheets still have to be read past; they are not kept.
    for await (const row of ws) {
      if (!wanted) continue;
      // row.values is 1-based and sparse; Array.from turns the holes into empty cells.
      const cells = Array.from((row.values ?? []).slice(1), cellText);
      if (cells.some((c) => c.trim() !== '')) yield { sheet: ws.name, sourceRow: row.number, cells };
    }
  }
}
