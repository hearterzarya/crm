import { describe, expect, it } from 'vitest';
import { LEAD_ORIGIN, LEAD_STATUS, CHANNEL } from '@everthere/shared';
import { GhlClient, GhlError } from '../../src/integrations/ghl/client.js';
import { contactPayload, extractCustomFieldValue, mapGhlCallDisposition, remoteDnd } from '../../src/integrations/ghl/sync.js';
import { Channel, LeadOrigin, LeadStatus } from '../../src/generated/prisma/enums.js';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A GHL client whose network is a scripted list of replies; records every request it made. */
function scripted(replies: Reply[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const r = replies.shift();
    if (!r) throw new Error('unexpected request');
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  const client = new GhlClient({ token: 'pit-test', baseUrl: 'https://ghl.invalid', fetchImpl, sleep: async (ms) => void sleeps.push(ms) });
  return { client, calls, sleeps };
}

const kindOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: GhlError) => e.kind);

describe('GhlClient', () => {
  it('sends the bearer token and API version, never in the URL', async () => {
    const { client, calls } = scripted([{ status: 200, body: { location: { id: 'loc1' } } }]);
    await client.getLocation('loc1');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer pit-test');
    expect(headers.Version).toBe('2021-07-28');
    expect(calls[0]!.url).not.toContain('pit-test');
  });

  it('refuses to start without a token', () => {
    expect(() => new GhlClient({ token: '', baseUrl: 'https://ghl.invalid' })).toThrow(GhlError);
  });

  it('maps 401 and 403 to non-retryable errors', async () => {
    expect(await kindOf(scripted([{ status: 401 }]).client.getLocation('x'))).toBe('unauthorized');
    expect(await kindOf(scripted([{ status: 403, body: { message: 'missing scope' } }]).client.getLocation('x'))).toBe('forbidden');
    expect(await kindOf(scripted([{ status: 422, body: { message: 'bad' } }]).client.createContact({}))).toBe('bad_request');
  });

  it('waits out a burst 429 and retries', async () => {
    const { client, calls, sleeps } = scripted([{ status: 429 }, { status: 200, body: { location: {} } }]);
    await client.getLocation('x');
    expect(calls).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(10_000);
  });

  it('stops immediately when the daily limit is exhausted', async () => {
    const { client, calls } = scripted([{ status: 429, headers: { 'x-ratelimit-daily-remaining': '0' } }]);
    expect(await kindOf(client.getLocation('x'))).toBe('rate_limited');
    expect(calls).toHaveLength(1);
  });

  it('retries reads after 5xx and timeouts', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const { client, calls } = scripted([{ status: 502 }, timeout, { status: 200, body: { location: {} } }]);
    await client.getLocation('x');
    expect(calls).toHaveLength(3);
  });

  it('does not blindly retry a create that may have reached GHL', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const { client, calls } = scripted([timeout]);
    expect(await kindOf(client.createContact({ firstName: 'A' }))).toBe('timeout');
    expect(calls).toHaveLength(1);
    const five = scripted([{ status: 500 }]);
    expect(await kindOf(five.client.createContact({ firstName: 'A' }))).toBe('server');
    expect(five.calls).toHaveLength(1);
  });

  it('gives up on reads after the retry budget', async () => {
    const { client, calls } = scripted([{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }]);
    expect(await kindOf(client.getLocation('x'))).toBe('server');
    expect(calls).toHaveLength(4);
  });
  it('uses Version 2021-04-15 and clamps limit >= 10 for exportCallMessages', async () => {
    const { client, calls } = scripted([{ status: 200, body: { messages: [], nextCursor: null } }]);
    await client.exportCallMessages('loc1', { limit: 3, cursor: 'cur-1' });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Version).toBe('2021-04-15');
    expect(calls[0]!.url).toContain('limit=10');
    expect(calls[0]!.url).toContain('channel=Call');
    expect(calls[0]!.url).toContain('cursor=cur-1');
  });

  it('sends location_id and cursors on searchOpportunities', async () => {
    const { client, calls } = scripted([{ status: 200, body: { opportunities: [], meta: {} } }]);
    await client.searchOpportunities('loc1', { limit: 25, pipelineId: 'pip1', startAfter: 123, startAfterId: 'opp1' });
    expect(calls[0]!.url).toContain('location_id=loc1');
    expect(calls[0]!.url).toContain('pipeline_id=pip1');
    expect(calls[0]!.url).toContain('startAfter=123');
    expect(calls[0]!.url).toContain('startAfterId=opp1');
  });
});

describe('contact sync payloads', () => {
  const customer = { firstName: 'Ada', lastName: 'Demo', state: 'NY', timezone: 'America/New_York', doNotContact: false };
  it('omits DND fields for a contactable customer, so a push can never clear remote DND', () => {
    const p = contactPayload(customer, '+12025550101', null);
    expect(p).not.toHaveProperty('dnd');
    expect(p).not.toHaveProperty('dndSettings');
    expect(p.email).toBeUndefined();
  });
  it('includes mapped custom fields on outbound payloads', () => {
    const p = contactPayload(customer, '+12025550101', null, { cf1: 'customer.state', cf2: 'customer.timezone' });
    expect(p.customFields).toEqual([
      { id: 'cf1', fieldValue: 'NY' },
      { id: 'cf2', fieldValue: 'America/New_York' },
    ]);
  });
  it('extracts custom field values across fieldValue, value and field_value shapes', () => {
    expect(extractCustomFieldValue({ id: '1', fieldValue: '  hello ' })).toBe('hello');
    expect(extractCustomFieldValue({ id: '2', value: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(extractCustomFieldValue({ id: '3', field_value: 'legacy' })).toBe('legacy');
  });
  it('maps GHL call statuses to valid CRM call dispositions', () => {
    expect(mapGhlCallDisposition('completed', 45)).toBe('answered');
    expect(mapGhlCallDisposition('voicemail', 6)).toBe('voicemail');
    expect(mapGhlCallDisposition('no-answer', 0)).toBe('no_answer');
    expect(mapGhlCallDisposition('busy', 0)).toBe('no_answer');
    expect(mapGhlCallDisposition('failed', 0)).toBe('invalid_number');
  });
  it('turns DND on for every channel when the customer opted out', () => {
    const p = contactPayload({ ...customer, doNotContact: true }, '+12025550101', null);
    expect(p.dnd).toBe(true);
    expect(Object.values(p.dndSettings!).every((s) => s.status === 'active')).toBe(true);
  });
  it('reads remote DND from either the flag or any channel setting', () => {
    expect(remoteDnd({ id: '1', dnd: true } as never)).toBe(true);
    expect(remoteDnd({ id: '1', dndSettings: { SMS: { status: 'active' } } } as never)).toBe(true);
    expect(remoteDnd({ id: '1', dndSettings: { SMS: { status: 'inactive' } } } as never)).toBe(false);
  });
});

describe('vocabulary parity', () => {
  it('keeps database enums identical to the shared vocabularies', () => {
    expect(Object.values(LeadStatus)).toEqual([...LEAD_STATUS.values]);
    expect(Object.values(LeadOrigin)).toEqual([...LEAD_ORIGIN.values]);
    expect(Object.values(Channel)).toEqual([...CHANNEL.values]);
  });
});
