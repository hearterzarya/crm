import { REFINERY_EXPORTS, type REFINERY_OUTCOMES, REFINERY_SCORING, type RefineryField, type RefineryRules } from '@everthere/shared';
import { Check } from 'lucide-react';
import { ApiError } from '../lib/api';
import { fmtDateTime, fmtNumber } from '../lib/format';
import { DataTable } from './DataTable';
import { Badge, cx, EmptyState, StatusBadge, type Tone } from './ui';

/** Shared types and small pieces for the Smart Lead Refinery pages. */

export type SheetInfo = {
  name: string;
  headerRow: number;
  headers: string[];
  rowCount: number;
  preview: string[][];
  suggestions: { field: RefineryField; header: string; confidence: 'high' | 'medium' }[];
  ignored: string[];
  profile: ColumnProfile[];
  autoMapping: Partial<Record<RefineryField, string>>;
  ragged: number;
};
/** One column of an analyzed sheet. Formats are value shapes (digits as 9, letters as A), never values. */
export type ColumnProfile = {
  header: string;
  index: number;
  filled: number;
  fillRate: number;
  type: 'email' | 'phone' | 'zip' | 'state' | 'date' | 'url' | 'number' | 'text' | 'empty';
  formats: number;
  topFormats: string[];
  duplicateOf: string | null;
  combined: string | null;
  sensitive: boolean;
  field: RefineryField | null;
  confidence: 'high' | 'medium' | null;
  note: string | null;
};
export type Upload = { id: string; fileName: string; sizeBytes: number; format: string; status: 'inspecting' | 'ready' | 'failed' | 'purged'; sheets: SheetInfo[]; error: string | null; createdAt: string; purgeAfter: string; duplicate?: boolean };
export type UploadSummary = Omit<Upload, 'sheets'> & { sheets: { name: string; rowCount: number; columns: number }[] };

export type Funnel = {
  computedAt: string;
  total: number;
  outcomes: Record<keyof typeof REFINERY_OUTCOMES, number>;
  stages: { key: keyof typeof REFINERY_OUTCOMES; removed: number; remaining: number }[];
  qualified: number;
  selected: number;
  requested: number;
  shortfall: number;
  stats: Record<string, number>;
  issues: Record<string, number>;
  bands: Record<string, number>;
  services: Record<string, number>;
  timings: Record<string, number>;
  /** Present on runs made since the evidence check was added. */
  evidence?: Evidence[];
};
/** A requirement a record must document to qualify, and the columns this file lacks for it. */
export type Evidence = { key: string; label: string; met: number; columns: RefineryField[]; needs: 'any' | 'all'; missing: RefineryField[] };
export type JobStatus = 'queued' | 'ingesting' | 'finalizing' | 'completed' | 'failed' | 'cancelled' | 'purged';
export type JobSummary = { id: string; status: JobStatus; totalRows: number; processedRows: number; createdAt: string; startedAt: string | null; finishedAt: string | null; error: string | null; funnel: Funnel | null; rules: RefineryRules; attestedAt: string | null; upload: { id: string; fileName: string } };
export type RefineryExport = { id: string; kind: string; format: string; status: 'queued' | 'ready' | 'failed' | 'expired'; containsPii: boolean; rowCount: number | null; sizeBytes: number | null; error: string | null; downloads: number; createdAt: string; readyAt: string | null; expiresAt: string; job?: { upload: { fileName: string } } };
export type RefinerySync = { id: string; status: 'queued' | 'running' | 'completed' | 'held' | 'failed'; tag: string; total: number; created: number; existing: number; failed: number; skipped: number; error: string | null; createdAt: string; finishedAt: string | null };
export type JobDetail = JobSummary & {
  sheets: string[];
  mapping: Record<string, Record<string, string>>;
  provenance: string | null;
  attestedAt: string | null;
  scoringVersion: number;
  referenceTime: string;
  counters: Record<string, number>;
  cancelRequested: boolean;
  ingestedAt: string | null;
  upload: { id: string; fileName: string; sizeBytes: number; format: string; status: string };
  exports: RefineryExport[];
  syncs: RefinerySync[];
  progress: { elapsedMs: number; rowsPerSecond: number | null; etaSeconds: number | null };
};
export type RefineryRecord = {
  id: string;
  rowNumber: number;
  sheet: string;
  sourceRow: number;
  externalId: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  serviceCategory: string | null;
  serviceText: string | null;
  inquiryStatus: string | null;
  leadSource: string | null;
  sourceDate: string | null;
  consentAt: string | null;
  consentSource: string | null;
  classification: string;
  classReason: string;
  classDecision: string | null;
  issues: string[];
  score: number;
  band: 'high_intent' | 'qualified' | 'review';
  outcome: keyof typeof REFINERY_OUTCOMES;
  selected: boolean;
  rank: number | null;
  dupOfRow: number | null;
  dupKind: string | null;
  crmMatch: boolean;
  suppressed: boolean;
  provenanceOk: boolean;
  provenanceIssue: string | null;
  authDecision: string | null;
  authChannels: string[];
  channels: ('phone' | 'email')[];
  ghlStatus: string | null;
  ghlError: string | null;
};

export const JOB_TONE: Record<JobStatus, Tone> = { queued: 'neutral', ingesting: 'primary', finalizing: 'primary', completed: 'success', failed: 'error', cancelled: 'warning', purged: 'neutral' };
export const JOB_LABEL: Record<JobStatus, string> = { queued: 'Queued', ingesting: 'Reading rows', finalizing: 'Matching and selecting', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', purged: 'Records deleted' };
export const RUNNING: JobStatus[] = ['queued', 'ingesting', 'finalizing'];

export const BAND_TONE: Record<string, Tone> = { high_intent: 'success', qualified: 'primary', review: 'neutral' };
export const bandOf = (score: number) => (score >= REFINERY_SCORING.bands.highIntent ? 'high_intent' : score >= REFINERY_SCORING.bands.qualified ? 'qualified' : 'review');

export const fmtBytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
export const fmtDuration = (ms: number) => {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

export const STEPS = ['Upload database', 'Refine automatically', 'Download results'] as const;

/** The three-step path through a refinement run; steps before `current` are shown as done. */
export function Stepper({ current }: { current: number }) {
  return (
    <ol aria-label="Refinement steps" className="mb-4 flex flex-wrap items-center gap-x-1 gap-y-2 text-xs">
      {STEPS.map((label, i) => {
        const n = i + 1;
        const state = n < current ? 'done' : n === current ? 'current' : 'todo';
        return (
          <li key={label} aria-current={state === 'current' ? 'step' : undefined} className="flex items-center gap-1">
            <span
              className={cx(
                'inline-flex size-5 items-center justify-center rounded-full border text-2xs font-semibold num',
                state === 'done' && 'border-success bg-success-soft text-success-fg',
                state === 'current' && 'border-primary bg-primary text-on-primary',
                state === 'todo' && 'border-line-strong text-muted',
              )}
            >
              {state === 'done' ? <Check className="size-3" aria-hidden /> : n}
            </span>
            <span className={cx(state === 'current' ? 'font-medium text-text' : 'text-muted')}>{label}</span>
            {n < STEPS.length && <span aria-hidden className="mx-1.5 h-px w-4 bg-line-strong" />}
          </li>
        );
      })}
    </ol>
  );
}

/** Upload with progress events (fetch cannot report upload progress). The session cookie goes with it. */
export function uploadFile(file: File, onProgress: (fraction: number) => void): Promise<Upload> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/v1/refinery/uploads');
    xhr.withCredentials = true;
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      const body = xhr.response as { error?: { code: string; message: string; details?: Record<string, unknown> }; requestId?: string } & Upload;
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new ApiError(xhr.status, body?.error?.code ?? 'error', body?.error?.message ?? `Upload failed (${xhr.status})`, body?.error?.details ?? {}, body?.requestId));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network', 'The upload was interrupted. Check your connection and try again.'));
    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

export const Progress = ({ value, label }: { value: number; label: string }) => (
  <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)} className="h-1.5 w-full overflow-hidden rounded-sm bg-subtle">
    <div className="h-full bg-primary transition-[width] duration-300" style={{ width: `${Math.min(100, Math.max(0, value * 100))}%` }} />
  </div>
);

export function ExportTable({ q, tz, showFile }: { q: { data: RefineryExport[] | undefined; isPending: boolean; error: unknown; refetch: () => unknown }; tz: string; showFile?: boolean }) {
  const KINDS: Record<string, string> = { ...Object.fromEntries(Object.entries(REFINERY_EXPORTS).map(([k, v]) => [k, v.label])), excluded: 'Excluded records summary' };
  return (
    <DataTable<RefineryExport>
      label="Exports"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      retry={() => q.refetch()}
      empty={<EmptyState title="No exports yet">Exports are generated in the background and expire after 24 hours.</EmptyState>}
      columns={[
        ...(showFile ? [{ key: 'file', header: 'Database', render: (e: RefineryExport) => e.job?.upload.fileName ?? '—' }] : []),
        { key: 'kind', header: 'Export', render: (e) => <span className="font-medium">{KINDS[e.kind] ?? e.kind}</span> },
        { key: 'format', header: 'Format', render: (e) => e.format.toUpperCase() },
        { key: 'pii', header: 'Personal data', render: (e) => (e.containsPii ? <Badge tone="warning">Contains contact details</Badge> : <Badge>None</Badge>) },
        { key: 'status', header: 'Status', render: (e) => <StatusBadge tone={e.status === 'ready' ? 'success' : e.status === 'failed' ? 'error' : e.status === 'expired' ? 'neutral' : 'primary'}>{e.status === 'queued' ? 'Generating' : e.status[0]!.toUpperCase() + e.status.slice(1)}</StatusBadge> },
        { key: 'rows', header: 'Rows', align: 'right', render: (e) => fmtNumber(e.rowCount) },
        { key: 'created', header: 'Requested', render: (e) => fmtDateTime(e.createdAt, tz) },
        { key: 'expires', header: 'Expires', render: (e) => (e.status === 'expired' ? '—' : fmtDateTime(e.expiresAt, tz)) },
        { key: 'downloads', header: 'Downloads', align: 'right', render: (e) => e.downloads },
        {
          key: 'dl',
          header: '',
          align: 'right',
          render: (e) =>
            e.status === 'ready' ? (
              <a className="text-sm font-medium text-primary hover:underline" href={`/api/v1/refinery/exports/${e.id}/download`}>
                Download
              </a>
            ) : e.error ? (
              <span className="text-xs text-error-fg">{e.error}</span>
            ) : null,
        },
      ]}
    />
  );
}
