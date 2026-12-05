import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { base32Decode, hotp } from '../../api/src/lib/totp.js';

export type State = { password: string; owner: { email: string; totpSecret: string }; agent: { email: string } };
export const state = (): State => JSON.parse(readFileSync(new URL('./.state.json', import.meta.url), 'utf8'));
export const totp = (secret: string) => hotp(base32Decode(secret), Math.floor(Date.now() / 30_000));
export const ORIGIN = 'http://localhost:5174';

/** Calls the API with the page's session cookie, for arranging data the test is not about. */
export async function apiPost<T>(page: Page, path: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/v1${path}`, { data, headers: { origin: ORIGIN } });
  expect(res.ok(), `${path} → ${res.status()} ${await res.text()}`).toBeTruthy();
  return res.json() as Promise<T>;
}

/** Fails the test on uncaught page errors and on console errors other than expected HTTP refusals. */
export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(`console: ${m.text()}`));
  return errors;
}
