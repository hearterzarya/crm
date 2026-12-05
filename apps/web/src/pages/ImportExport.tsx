import { Download, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { MetricGrid, Metric } from '../components/charts';
import { Async, Badge, Button, ConfirmDialog, EmptyState, Field, FormError, PageHeader, Panel, Select, StatusBadge, Textarea, useToast, type Tone } from '../components/ui';
import { api, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Totals = { rows?: number; valid?: number; invalid?: number; duplicates?: number; warnings?: number; noConsent?: number; imported?: number };
type ImportJob = { id: string; fileName: string; status: string; columns: string[]; mapping: Record<string, string>; provenance: string; consentBasis: 'none' | 'documented'; defaultSourceId: string | null; totals: Totals; createdAt: string; completedAt: string | null };
type ImportDetail = ImportJob & { preview: { rowNumber: number; data: Record<string, string>; status: string }[]; errorSummary: { code: string; severity: string; count: number }[] };

const TONE: Record<string, Tone> = { uploaded: 'neutral', validated: 'primary', queued: 'warning', processing: 'warning', completed: 'success', failed: 'error', cancelled: 'neutral' };
const ACTIVE = ['uploaded', 'validated', 'queued', 'processing'];

export function ImportExportPage() {
  const canImport = useCan('data.import');
  const canExport = useCan('data.export');
  return (
    <>
      <PageHeader title="Import and export" description="Imported records arrive as pending verification with no consent unless documented consent is mapped. Every import and export is audited." />
      <div className="flex flex-col gap-4">
        {canImport && <Imports />}
        {canExport && (
          <Panel title="Export">
            <p className="mb-3 text-sm text-muted">Export leads from the All leads page with its filters applied. Personal data is masked unless your role may see it.</p>
            <Link to="/leads" className="inline-flex h-8 items-center rounded border border-line-strong px-3 text-sm font-medium hover:bg-subtle">
              Go to All leads
            </Link>
          </Panel>
        )}
      </div>
    </>
  );
}

function Imports() {
  const { workspace } = useMe();
  const toast = useToast();
  const q = useApiQuery<ImportJob[]>('/imports', { refetchInterval: 5_000 });
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState<string | null>(null);
  const upload = useApiMutation((file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<ImportJob>('/imports', fd);
  }, ['/imports']);
  return (
    <Panel
      title="Imports"
      bodyClass="p-0"
      actions={
        <>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.xlsx"
            className="sr-only"
            aria-label="Choose a CSV or XLSX file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) upload.mutate(f, { onSuccess: (j) => {
                    toast('File uploaded; map its columns next');
                    setOpen(j.id);
                  }, onError: (err) => toast(err.message, 'error') });
            }}
          />
          <Button size="sm" variant="primary" icon={<Upload className="size-3.5" />} loading={upload.isPending} onClick={() => fileRef.current?.click()}>
            Upload CSV or XLSX
          </Button>
        </>
      }
    >
      <Async q={q}>
        {(jobs) =>
          jobs.length === 0 ? (
            <EmptyState title="No imports yet">Import customers who have agreed to be contacted, with a record of where the data came from.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {jobs.map((j) => (
                <li key={j.id}>
                  <button type="button" onClick={() => setOpen(open === j.id ? null : j.id)} aria-expanded={open === j.id} className="flex w-full flex-wrap items-center gap-3 px-3 py-2.5 text-left hover:bg-subtle">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{j.fileName}</span>
                      <span className="block text-xs text-muted">
                        {fmtDateTime(j.createdAt, workspace.timezone)} · {j.totals.rows ?? 0} rows
                        {j.totals.imported != null && ` · ${j.totals.imported} imported`}
                      </span>
                    </span>
                    <StatusBadge tone={TONE[j.status] ?? 'neutral'}>{j.status}</StatusBadge>
                  </button>
                  {open === j.id && <ImportDetailView id={j.id} />}
                </li>
              ))}
            </ul>
          )
        }
      </Async>
    </Panel>
  );
}

function ImportDetailView({ id }: { id: string }) {
  const q = useApiQuery<ImportDetail>(`/imports/${id}`, { refetchInterval: 5_000 });
  return (
    <div className="border-t border-line bg-subtle/40 px-3 py-3">
      <Async q={q}>{(j) => <ImportSteps key={j.status} job={j} />}</Async>
    </div>
  );
}

function ImportSteps({ job }: { job: ImportDetail }) {
  const toast = useToast();
  const fields = useApiQuery<Record<string, string>>('/imports/fields').data ?? {};
  const sources = useApiQuery<{ id: string; name: string }[]>('/sources').data ?? [];
  const [mapping, setMapping] = useState<Record<string, string>>(() => (Object.keys(job.mapping).length ? job.mapping : guessMapping(job.columns)));
  const [provenance, setProvenance] = useState(job.provenance);
  const [consentBasis, setConsentBasis] = useState(job.consentBasis);
  const [sourceId, setSourceId] = useState(job.defaultSourceId ?? '');
  const [confirming, setConfirming] = useState(false);
  const validate = useApiMutation(
    () => api.put<Totals>(`/imports/${job.id}/mapping`, { mapping: Object.fromEntries(Object.entries(mapping).filter(([, v]) => v)), provenance, consentBasis, sourceId: sourceId || null }),
    ['/imports'],
  );
  const confirm = useApiMutation(() => api.post(`/imports/${job.id}/confirm`), ['/imports']);
  const cancel = useApiMutation(() => api.post(`/imports/${job.id}/cancel`), ['/imports']);
  const editable = job.status === 'uploaded' || job.status === 'validated';
  const t = job.totals;
  return (
    <div className="flex flex-col gap-4">
      {editable && (
        <div className="grid gap-4 lg:grid-cols-2">
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-xs font-medium">1. Match columns</legend>
            {Object.entries(fields).map(([key, label]) => (
              <div key={key} className="grid grid-cols-[10rem_1fr] items-center gap-2">
                <label htmlFor={`map-${job.id}-${key}`} className="text-sm">
                  {label}
                  {(key === 'firstName' || key === 'phone' || key === 'email') && <span className="text-error-fg"> *</span>}
                </label>
                <Select id={`map-${job.id}-${key}`} value={mapping[key] ?? ''} onChange={(e) => setMapping({ ...mapping, [key]: e.target.value })} placeholder="Not in file" options={job.columns.map((c) => ({ value: c, label: c }))} />
              </div>
            ))}
            <p className="text-xs text-muted">First name and a phone or email are required.</p>
          </fieldset>
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-1 text-xs font-medium">2. Where the data came from</legend>
            <Field label="Provenance" required hint="Who collected it, when, and how these people agreed to be contacted">
              <Textarea value={provenance} onChange={(e) => setProvenance(e.target.value)} />
            </Field>
            <Field label="Consent" hint="Documented consent requires the consent channel and date columns">
              <Select value={consentBasis} onChange={(e) => setConsentBasis(e.target.value as 'none' | 'documented')} options={[{ value: 'none', label: 'No consent on record — import as not contactable' }, { value: 'documented', label: 'Documented consent mapped in the file' }]} />
            </Field>
            <Field label="Lead source">
              <Select value={sourceId} onChange={(e) => setSourceId(e.target.value)} placeholder="None" options={sources.map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
            <Button variant="primary" className="self-start" loading={validate.isPending} onClick={() => validate.mutate(undefined, { onSuccess: () => toast('Dry run complete; review the results') })}>
              Run dry-run validation
            </Button>
            <FormError error={validate.error} />
          </fieldset>
        </div>
      )}
      {job.preview.length > 0 && editable && (
        <div className="overflow-x-auto">
          <p className="mb-1 text-xs font-medium">File preview (first rows)</p>
          <table className="text-xs">
            <thead>
              <tr className="text-left text-muted">
                <th className="px-2 py-1">Row</th>
                {job.columns.map((c) => (
                  <th key={c} className="px-2 py-1 font-medium whitespace-nowrap">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {job.preview.map((r) => (
                <tr key={r.rowNumber} className="border-t border-line">
                  <td className="px-2 py-1 text-muted num">{r.rowNumber}</td>
                  {job.columns.map((c) => (
                    <td key={c} className="max-w-48 truncate px-2 py-1">
                      {r.data[c]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {t.valid != null && (
        <section className="flex flex-col gap-2">
          <p className="text-xs font-medium">{job.status === 'validated' ? '3. Review and confirm' : 'Results'}</p>
          <MetricGrid className="grid-cols-2 sm:grid-cols-5">
            <Metric label="Rows" value={t.rows ?? 0} />
            <Metric label="Valid" value={t.valid} />
            <Metric label="Rejected" value={t.invalid ?? 0} tone={t.invalid ? 'error' : undefined} />
            <Metric label="Duplicates" value={t.duplicates ?? 0} tone={t.duplicates ? 'warning' : undefined} />
            <Metric label={job.status === 'completed' ? 'Imported' : 'Without consent'} value={job.status === 'completed' ? (t.imported ?? 0) : (t.noConsent ?? 0)} />
          </MetricGrid>
          {job.errorSummary.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {job.errorSummary.map((e) => (
                <li key={`${e.code}-${e.severity}`}>
                  <Badge tone={e.severity === 'error' ? 'error' : 'warning'}>
                    {e.code.replaceAll('_', ' ')} · {e.count}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {job.errorSummary.length > 0 && (
              <a href={`/api/v1/imports/${job.id}/errors.csv`} download className="inline-flex h-8 items-center gap-1.5 rounded border border-line-strong px-3 text-sm font-medium hover:bg-subtle">
                <Download className="size-4" aria-hidden /> Download issues (CSV)
              </a>
            )}
            {job.status === 'validated' && (
              <Button variant="primary" disabled={!t.valid} onClick={() => setConfirming(true)}>
                Import {t.valid} valid rows
              </Button>
            )}
          </div>
        </section>
      )}
      {ACTIVE.includes(job.status) && (
        <Button variant="ghost" size="sm" className="self-start" loading={cancel.isPending} onClick={() => cancel.mutate(undefined, { onSuccess: () => toast('Import cancelled'), onError: (e) => toast(e.message, 'error') })}>
          Cancel import
        </Button>
      )}
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Import ${t.valid} records?`}
        body={
          <>
            <p>Rejected and duplicate rows are skipped. Imported records start as pending verification{consentBasis === 'none' ? ' and cannot be contacted until consent is recorded' : ''}.</p>
            <p className="text-muted">Provenance: {job.provenance}</p>
          </>
        }
        confirmLabel="Start import"
        loading={confirm.isPending}
        error={confirm.error}
        onConfirm={() => confirm.mutate(undefined, { onSuccess: () => {
              setConfirming(false);
              toast('Import queued');
            } })}
      />
    </div>
  );
}

/** Pre-selects columns whose header plainly matches a field; the user reviews every mapping before validating. */
function guessMapping(columns: string[]) {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const aliases: Record<string, string[]> = {
    firstName: ['firstname', 'first', 'givenname'],
    lastName: ['lastname', 'last', 'surname', 'familyname'],
    phone: ['phone', 'phonenumber', 'mobile', 'telephone'],
    email: ['email', 'emailaddress'],
    state: ['state'],
    timezone: ['timezone', 'tz'],
    requestedService: ['service', 'requestedservice'],
    problemDescription: ['problem', 'description', 'problemdescription', 'issue'],
    consentChannel: ['consentchannel'],
    consentCapturedAt: ['consentdate', 'consentcapturedat'],
  };
  const out: Record<string, string> = {};
  for (const [field, names] of Object.entries(aliases)) {
    const hit = columns.find((c) => names.includes(norm(c)));
    if (hit) out[field] = hit;
  }
  return out;
}
