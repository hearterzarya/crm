import { QueryClient, useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';

export type FieldError = { path: string; message: string };

/** The API's consistent error envelope, surfaced to the UI as-is. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: { fields?: FieldError[]; reasons?: string[]; [k: string]: unknown } = {},
    readonly requestId?: string,
  ) {
    super(message);
  }
  fieldError(path: string) {
    return this.details.fields?.find((f) => f.path === path)?.message;
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Session cookies are HTTP-only and same-origin; the browser never holds a token. */
export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(`/api/v1${path}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined && !isForm ? { 'content-type': 'application/json' } : undefined,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const err = (data as { error?: { code: string; message: string; details?: ApiError['details'] }; requestId?: string })?.error;
    throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `Request failed (${res.status})`, err?.details ?? {}, (data as { requestId?: string })?.requestId);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});

/** Builds a query string, dropping empty values. */
export function qs(params: Record<string, string | number | boolean | null | undefined | string[]>) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) for (const x of v) sp.append(k, x);
    else sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** `refetchInterval` may depend on the latest data, e.g. to poll only while something is still being processed. */
export const useApiQuery = <T>(path: string | null, opts: { refetchInterval?: number | false | ((query: { state: { data: T | undefined } }) => number | false); key?: QueryKey } = {}) =>
  useQuery({ queryKey: opts.key ?? [path], queryFn: () => api.get<T>(path!), enabled: path !== null, refetchInterval: opts.refetchInterval });

/** A mutation that refreshes every query whose path starts with one of `invalidates` on success. */
export function useApiMutation<TBody, TResult = unknown>(fn: (body: TBody) => Promise<TResult>, invalidates: string[] = []) {
  const qc = useQueryClient();
  return useMutation<TResult, ApiError, TBody>({
    mutationFn: fn,
    onSuccess: () =>
      qc.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === 'string' && invalidates.some((p) => (q.queryKey[0] as string).startsWith(p)) }),
  });
}

export type Page<T> = { items: T[]; total: number; page: number; pageSize: number };
