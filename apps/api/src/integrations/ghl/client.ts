/**
 * GoHighLevel API v2 client (https://marketplace.gohighlevel.com/docs/).
 * Endpoints, scopes and the Version header per endpoint are recorded in GHL_API_MATRIX.md.
 * This is the only module that knows GHL's wire format; the rest of the app talks to it through typed methods.
 */

export type GhlErrorKind = 'config' | 'unauthorized' | 'forbidden' | 'not_found' | 'bad_request' | 'rate_limited' | 'timeout' | 'network' | 'server';

export class GhlError extends Error {
  constructor(
    readonly kind: GhlErrorKind,
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
  get retryable() {
    return ['rate_limited', 'timeout', 'network', 'server'].includes(this.kind);
  }
}

const V_DEFAULT = '2021-07-28';
const V_CALENDARS = '2021-04-15';
const BURST_WINDOW_MS = 10_000;

export type GhlClientOptions = {
  token: string;
  baseUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

type RequestOpts = { query?: Record<string, string | number | undefined>; body?: unknown; version?: string; idempotent?: boolean };

export type GhlCustomFieldValue = { id: string; value?: unknown; fieldValue?: unknown; field_value?: unknown };

export type GhlContact = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  state?: string | null;
  country?: string | null;
  timezone?: string | null;
  tags?: string[];
  assignedTo?: string | null;
  customFields?: GhlCustomFieldValue[];
  dnd?: boolean;
  dndSettings?: Record<string, { status?: string }>;
  dateAdded?: string;
  dateUpdated?: string;
};

export type GhlPipeline = { id: string; name: string; stages: { id: string; name: string; position?: number }[] };
export type GhlOpportunity = {
  id: string;
  name: string;
  monetaryValue?: number | null;
  pipelineId: string;
  pipelineStageId: string;
  assignedTo?: string | null;
  status: string;
  contactId?: string | null;
  locationId?: string;
  lostReasonId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};
export type GhlOpportunityWrite = {
  pipelineId: string;
  name: string;
  pipelineStageId: string;
  status: 'open' | 'won' | 'lost';
  monetaryValue?: number;
  assignedTo?: string;
};
export type GhlCallMessage = {
  id: string;
  direction?: string;
  status?: string;
  messageType?: string;
  locationId?: string;
  attachments?: string[];
  contactId?: string;
  conversationId?: string;
  dateAdded?: string;
  dateUpdated?: string;
  userId?: string;
  meta?: { call?: { duration?: number; status?: string } };
  from?: string;
  to?: string;
};

export class GhlClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private burstRemaining = Number.POSITIVE_INFINITY;
  private burstResetAt = 0;

  constructor(private readonly opts: GhlClientOptions) {
    if (!opts.token) throw new GhlError('config', 'No GoHighLevel token configured');
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(method: string, path: string, { query, body, version = V_DEFAULT, idempotent = method !== 'POST' }: RequestOpts = {}): Promise<T> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const maxRetries = this.opts.maxRetries ?? 3;

    for (let attempt = 0; ; attempt++) {
      // Respect the documented burst limit (100 requests / 10 s per location) before sending.
      if (this.burstRemaining <= 0 && Date.now() < this.burstResetAt) await this.sleep(this.burstResetAt - Date.now());

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.opts.token}`,
            Version: version,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
        });
      } catch (err) {
        const kind = (err as Error).name === 'TimeoutError' ? 'timeout' : 'network';
        const e = new GhlError(kind, kind === 'timeout' ? 'GoHighLevel did not respond in time' : 'Could not reach GoHighLevel');
        // A POST that may have reached the server is not retried blindly: it could create a duplicate.
        if (idempotent && attempt < maxRetries) {
          await this.sleep(backoff(attempt));
          continue;
        }
        throw e;
      }

      this.trackRateLimit(res.headers);
      if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;

      const detail = await safeMessage(res);
      if (res.status === 429) {
        const dailyRemaining = res.headers.get('x-ratelimit-daily-remaining');
        const dailyReset = Number(res.headers.get('x-ratelimit-daily-reset') ?? 0);
        if (dailyRemaining === '0') throw new GhlError('rate_limited', 'GoHighLevel daily API limit reached', 429, dailyReset || 3600_000);
        // Rejected requests are not processed by GHL, so retrying is safe for every method.
        if (attempt < maxRetries) {
          await this.sleep(BURST_WINDOW_MS + jitter());
          continue;
        }
        throw new GhlError('rate_limited', 'GoHighLevel rate limit reached', 429, BURST_WINDOW_MS);
      }
      if (res.status >= 500) {
        if (idempotent && attempt < maxRetries) {
          await this.sleep(backoff(attempt));
          continue;
        }
        throw new GhlError('server', `GoHighLevel error (${res.status})`, res.status);
      }
      if (res.status === 401) throw new GhlError('unauthorized', 'GoHighLevel rejected the token (invalid, expired or rotated)', 401);
      if (res.status === 403) throw new GhlError('forbidden', detail || 'The token is missing a required scope or cannot access this location', 403);
      if (res.status === 404) throw new GhlError('not_found', detail || 'Not found in GoHighLevel', 404);
      throw new GhlError('bad_request', detail || `GoHighLevel rejected the request (${res.status})`, res.status);
    }
  }

  private trackRateLimit(h: Headers) {
    const remaining = h.get('x-ratelimit-remaining');
    if (remaining !== null) {
      this.burstRemaining = Number(remaining);
      this.burstResetAt = Date.now() + Number(h.get('x-ratelimit-interval-milliseconds') ?? BURST_WINDOW_MS);
    }
  }

  // ── Locations ── scope: locations.readonly
  getLocation(locationId: string) {
    return this.request<{ location: { id: string; name: string; timezone?: string; companyId?: string } }>('GET', `/locations/${encodeURIComponent(locationId)}`);
  }
  // scope: locations/customFields.readonly
  listCustomFields(locationId: string) {
    return this.request<{ customFields: { id: string; name: string; fieldKey?: string; dataType?: string }[] }>('GET', `/locations/${encodeURIComponent(locationId)}/customFields`, { query: { model: 'contact' } });
  }

  // ── Contacts ── scopes: contacts.readonly / contacts.write
  /** Cursor pagination via each contact's `searchAfter`; falls back to page numbers if the cursor is absent. */
  searchContacts(locationId: string, pageLimit: number, cursor: { searchAfter?: unknown[]; page?: number } = {}) {
    return this.request<{ contacts: (GhlContact & { searchAfter?: unknown[] })[]; total?: number }>('POST', '/contacts/search', {
      body: { locationId, pageLimit, ...(cursor.searchAfter ? { searchAfter: cursor.searchAfter } : { page: cursor.page ?? 1 }) },
      idempotent: true, // read-only search
    });
  }
  getContact(contactId: string) {
    return this.request<{ contact: GhlContact }>('GET', `/contacts/${encodeURIComponent(contactId)}`);
  }
  /**
   * GET /contacts/search/duplicate — the location's duplicate-contact lookup by phone and/or email (documented in
   * the v2 API reference; not yet exercised against a live location). Returns null when there is no match.
   */
  findDuplicateContact(locationId: string, by: { number?: string | null; email?: string | null }) {
    return this.request<{ contact?: GhlContact | null }>('GET', '/contacts/search/duplicate', { query: { locationId, number: by.number ?? undefined, email: by.email ?? undefined } }).then((r) => r.contact ?? null);
  }
  createContact(body: Record<string, unknown>) {
    return this.request<{ contact: GhlContact }>('POST', '/contacts/', { body });
  }
  updateContact(contactId: string, body: Record<string, unknown>) {
    return this.request<{ contact: GhlContact }>('PUT', `/contacts/${encodeURIComponent(contactId)}`, { body });
  }
  addTags(contactId: string, tags: string[]) {
    return this.request<{ tags: string[] }>('POST', `/contacts/${encodeURIComponent(contactId)}/tags`, { body: { tags }, idempotent: true });
  }

  // ── Opportunities ── scopes: opportunities.readonly / opportunities.write
  listPipelines(locationId: string) {
    return this.request<{ pipelines: GhlPipeline[] }>('GET', '/opportunities/pipelines', { query: { locationId } });
  }
  searchOpportunities(locationId: string, opts: { limit?: number; pipelineId?: string; startAfter?: number | string; startAfterId?: string } = {}) {
    return this.request<{ opportunities: GhlOpportunity[]; meta?: { total?: number; startAfter?: number | string; startAfterId?: string; nextPageUrl?: string | null } }>(
      'GET',
      '/opportunities/search',
      {
        query: {
          location_id: locationId,
          limit: opts.limit ?? 100,
          pipeline_id: opts.pipelineId,
          startAfter: opts.startAfter,
          startAfterId: opts.startAfterId,
        },
      },
    );
  }
  createOpportunity(locationId: string, contactId: string, o: GhlOpportunityWrite) {
    return this.request<{ opportunity: { id: string } }>('POST', '/opportunities/', { body: { ...o, locationId, contactId } });
  }
  updateOpportunity(id: string, o: GhlOpportunityWrite) {
    return this.request<{ opportunity: { id: string } }>('PUT', `/opportunities/${encodeURIComponent(id)}`, { body: o });
  }

  // ── Workflows ── scope: workflows.readonly
  /** Lists workflows (id, name, status). The API does not expose triggers or actions, so it cannot prove what a workflow does. */
  listWorkflows(locationId: string) {
    return this.request<{ workflows: { id: string; name: string; status?: string; updatedAt?: string }[] }>('GET', '/workflows/', { query: { locationId } });
  }

  // ── Users ── scope: users.readonly
  searchUsers(companyId: string, locationId: string) {
    return this.request<{ users: { id: string; name?: string; firstName?: string; lastName?: string; email?: string }[] }>('GET', '/users/search', { query: { companyId, locationId, limit: 100 } });
  }

  // ── Calendars ── scope: calendars.readonly (Version 2021-04-15)
  listCalendars(locationId: string) {
    return this.request<{ calendars: { id: string; name: string }[] }>('GET', '/calendars/', { query: { locationId }, version: V_CALENDARS });
  }

  // ── Conversations / Call Activity ── scope: conversations/message.readonly (Version 2021-04-15)
  exportCallMessages(locationId: string, opts: { limit?: number; cursor?: string } = {}) {
    return this.request<{ messages: GhlCallMessage[]; nextCursor?: string | null; total?: number }>('GET', '/conversations/messages/export', {
      query: { locationId, channel: 'Call', limit: Math.max(10, Math.min(100, opts.limit ?? 50)), cursor: opts.cursor },
      version: V_CALENDARS,
    });
  }

  // ── Payments ── scope: payments/transactions.readonly
  listTransactions(locationId: string, query: { contactId?: string; limit?: number; offset?: number } = {}) {
    return this.request<{ data?: GhlTransaction[]; totalCount?: number }>('GET', '/payments/transactions', {
      query: { altId: locationId, altType: 'location', limit: query.limit ?? 50, offset: query.offset ?? 0, contactId: query.contactId },
    });
  }
}

/** Response field names for transactions are not fully specified in the public OpenAPI file; read defensively. */
export type GhlTransaction = { _id?: string; id?: string; amount?: number; currency?: string; status?: string; contactId?: string; createdAt?: string; entitySourceName?: string; chargeId?: string };

const jitter = () => Math.floor(Math.random() * 250);
export const backoff = (attempt: number) => Math.min(8_000, 500 * 2 ** attempt) + jitter();

async function safeMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string | string[] };
    const m = Array.isArray(body.message) ? body.message.join('; ') : body.message;
    return typeof m === 'string' ? m.slice(0, 300) : '';
  } catch {
    return '';
  }
}
