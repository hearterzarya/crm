import { RECORD_CLASSES, REFINERY_EXPORT_KINDS, REFINERY_EXPORTS, REFINERY_FIELDS, REFINERY_OUTCOMES, REFINERY_SERVICES, type RefineryExportKind } from '@everthere/shared';
import { CheckCircle2, Download, FileSpreadsheet, Lock, RotateCcw, Search, Square, Trash2, XCircle } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { BarList, Metric, MetricGrid } from '../components/charts';
import { DataTable, type Column } from '../components/DataTable';
import { BAND_TONE, ExportTable, fmtDuration, type Funnel, JOB_LABEL, JOB_TONE, type JobDetail, Progress, type RefineryRecord, type RefinerySync, RUNNING, Stepper } from '../components/refinery';
import { Async, Badge, Button, Checkbox, ConfirmDialog, cx, Dialog, Drawer, EmptyState, Field, FormError, Input, KeyValue, PageHeader, Panel, Select, StatusBadge, Tabs, Textarea, type Tone, useToast } from '../components/ui';
import { api, type Page, qs, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDate, fmtDateTime, fmtNumber } from '../lib/format';
import { useCan, useMe } from '../lib/session';

const recordCount = (n: number) => `${fmtNumber(n)} ${n === 1 ? 'record' : 'records'}`;

type Tab = 'funnel' | 'qualified' | 'review_class' | 'review_auth' | 'excluded' | 'exports' | 'ghl';
const SERVICE_LABEL = REFINERY_SERVICES as Record<string, string>;
const OUTCOME_LABEL = REFINERY_OUTCOMES as Record<string, string>;
const BAND_LABEL: Record<string, string> = { high_intent: 'High intent', qualified: 'Qualified', review: 'Further review' };

export function RefineryJobPage() {
  const { id = '' } = useParams();
  const { workspace } = useMe();
  const toast = useToast();
  const navigate = useNavigate();
  const canManage = useCan('refinery.manage');
  const canExport = useCan('refinery.export');
  const canSync = useCan('refinery.sync');
  const [tab, setTab] = useState<Tab>('funnel');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const q = useApiQuery<JobDetail>(`/refinery/jobs/${id}`, { refetchInterval: 2000 });
  const job = q.data;
  const act = useApiMutation((action: 'cancel' | 'resume' | 'refinalize') => api.post(`/refinery/jobs/${id}/${action}`), ['/refinery']);
  const remove = useApiMutation(() => api.del(`/refinery/jobs/${id}`), ['/refinery']);
  const running = job ? RUNNING.includes(job.status) : false;
  // After a review the job re-runs only matching and selection; its results stay on screen meanwhile.
  const reselecting = !!job && job.status === 'finalizing' && !!job.ingestedAt && !!job.funnel;
  const step = job && (job.status === 'completed' || reselecting) ? 3 : 2;
  const run = (a: 'cancel' | 'resume' | 'refinalize', done: string) => act.mutate(a, { onSuccess: () => toast(done), onError: (e) => toast(e.message, 'error') });

  return (
    <>
      <PageHeader
        title={job?.upload.fileName ?? 'Refinement job'}
        description={
          job && (
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusBadge tone={JOB_TONE[job.status]}>{JOB_LABEL[job.status]}</StatusBadge>
              <span>Started {fmtDateTime(job.createdAt, workspace.timezone)}</span>
              <span>· Scoring model v{job.scoringVersion}</span>
              <Link to="/refinery" className="text-primary hover:underline">
                All jobs
              </Link>
            </span>
          )
        }
        actions={
          job &&
          canManage && (
            <>
              {running && !job.cancelRequested && (
                <Button icon={<Square className="size-3.5" />} loading={act.isPending} onClick={() => run('cancel', 'Cancelling after the current batch')}>
                  Cancel
                </Button>
              )}
              {(job.status === 'cancelled' || job.status === 'failed') && (
                <Button variant="primary" icon={<RotateCcw className="size-3.5" />} loading={act.isPending} onClick={() => run('resume', 'Resuming from the last checkpoint')}>
                  Resume
                </Button>
              )}
              {job.status === 'completed' && (
                <Button icon={<RotateCcw className="size-3.5" />} loading={act.isPending} onClick={() => run('refinalize', 'Re-checking suppression and re-running selection')}>
                  Re-run selection
                </Button>
              )}
              {!running && (
                <Button variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              )}
            </>
          )
        }
      />
      <Stepper current={step} />
      <Async q={q} rows={8}>
        {(j) =>
          (running && !reselecting) || j.status === 'cancelled' || j.status === 'failed' ? (
            <Processing job={j} />
          ) : j.status === 'purged' ? (
            <Panel title="Records deleted">
              <p className="text-sm text-muted">The staged records of this job were deleted under the retention policy. The summary below is kept for history.</p>
              {j.funnel && <FunnelView funnel={j.funnel} />}
            </Panel>
          ) : j.funnel ? (
            <>
              {reselecting && (
                <p role="status" className="mb-3 rounded border border-primary/30 bg-primary-soft px-3 py-2 text-sm text-primary">
                  Applying review decisions: re-checking duplicates and suppression and re-running selection…
                </p>
              )}
              <Results job={j} />
              <Tabs<Tab>
                value={tab}
                onChange={setTab}
                tabs={[
                  { key: 'funnel', label: 'Qualification funnel' },
                  { key: 'qualified', label: `Qualified leads (${fmtNumber(j.funnel.selected)})` },
                  { key: 'review_class', label: `Record type review (${fmtNumber(j.funnel.outcomes.unknown_type)})` },
                  { key: 'review_auth', label: `Authorization review (${fmtNumber(j.funnel.outcomes.needs_authorization)})` },
                  { key: 'excluded', label: 'Excluded records' },
                  ...(canExport ? [{ key: 'exports' as const, label: 'Exports' }] : []),
                  ...(canSync ? [{ key: 'ghl' as const, label: 'GoHighLevel' }] : []),
                ]}
              />
              <div className="mt-3">
                {tab === 'funnel' && <FunnelView funnel={j.funnel} job={j} />}
                {tab === 'qualified' && <Qualified job={j} />}
                {tab === 'review_class' && <ClassReview job={j} />}
                {tab === 'review_auth' && <AuthReview job={j} />}
                {tab === 'excluded' && <Excluded job={j} />}
                {tab === 'exports' && <Exports job={j} />}
                {tab === 'ghl' && <GhlSync job={j} />}
              </div>
            </>
          ) : (
            <Processing job={j} />
          )
        }
      </Async>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this job and its records?"
        body={<p>All staged records, review decisions and exports of this job are permanently deleted. GoHighLevel contacts already created are not affected.</p>}
        confirmLabel="Delete job"
        danger
        phrase="DELETE"
        loading={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate(undefined, { onSuccess: () => navigate('/refinery') })}
      />
    </>
  );
}

function Processing({ job }: { job: JobDetail }) {
  const c = job.counters ?? {};
  const fraction = job.totalRows ? job.processedRows / job.totalRows : 0;
  return (
    <div className="flex flex-col gap-4">
      <Panel title={job.status === 'finalizing' ? 'Matching duplicates, existing customers and suppression; selecting leads' : job.status === 'queued' ? 'Waiting for a worker' : job.status === 'ingesting' ? 'Reading, cleaning and scoring rows' : JOB_LABEL[job.status]}>
        <div className="flex flex-col gap-2">
          <Progress value={job.status === 'finalizing' ? 1 : fraction} label="Processing progress" />
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted num">
            <span>
              {fmtNumber(job.processedRows)} of {fmtNumber(job.totalRows)} rows
            </span>
            {job.progress.rowsPerSecond && <span>{fmtNumber(Math.round(job.progress.rowsPerSecond))} rows/s</span>}
            {job.progress.etaSeconds != null && job.status === 'ingesting' && <span>About {fmtDuration(job.progress.etaSeconds * 1000)} left</span>}
            <span>Elapsed {fmtDuration(job.progress.elapsedMs)}</span>
            {job.cancelRequested && job.status !== 'cancelled' && <span className="text-warning-fg">Cancelling after the current batch</span>}
          </div>
          {job.error && <p className="text-sm text-error-fg">{job.error}</p>}
          {job.status === 'cancelled' && <p className="text-sm text-muted">Stopped at row {fmtNumber(job.processedRows)}. Resume continues from there; rows already processed are not repeated.</p>}
        </div>
      </Panel>
      <MetricGrid className="grid-cols-2 md:grid-cols-4 lg:grid-cols-8">
        <Metric label="Individual consumers" value={fmtNumber(c.consumer ?? 0)} />
        <Metric label="Businesses" value={fmtNumber(c.business ?? 0)} />
        <Metric label="Organizations" value={fmtNumber(c.organization ?? 0)} />
        <Metric label="Type unknown" value={fmtNumber(c.unknown ?? 0)} />
        <Metric label="No valid contact" value={fmtNumber(c.invalidContact ?? 0)} />
        <Metric label="Do Not Contact" value={fmtNumber(c.dnc ?? 0)} />
        <Metric label="Service match" value={fmtNumber(c.serviceMatch ?? 0)} />
        <Metric label="Authorization documented" value={fmtNumber(c.provenanceOk ?? 0)} />
      </MetricGrid>
      <p className="text-xs text-muted">Counts update after every batch and are stored in the database, so they survive a restart. Duplicates and suppression are checked once every row is in.</p>
    </div>
  );
}

// ───────── Results ─────────

/** The five result files, what each engine produced, and why records did or did not qualify. */
function Results({ job }: { job: JobDetail }) {
  const f = job.funnel!;
  const s = f.stats;
  const { workspace } = useMe();
  const toast = useToast();
  const canExport = useCan('refinery.export');
  const pii = useCan('customers.view_pii');
  const create = useApiMutation((kind: RefineryExportKind) => api.post(`/refinery/jobs/${job.id}/exports`, { kind, format: 'xlsx' }), ['/refinery']);
  const latest = (kind: string) => job.exports.find((e) => e.kind === kind && e.format === 'xlsx' && e.status !== 'expired');
  const ready = job.status === 'completed';
  const status = (kind: RefineryExportKind): ReactNode => {
    const info = REFINERY_EXPORTS[kind];
    if (kind === 'qualified' && f.selected === 0) return <span className="text-xs text-muted">No qualified leads in this run</span>;
    if (kind === 'qualified' && !job.attestedAt) return <span className="inline-flex items-center gap-1 text-xs text-muted"><Lock className="size-3.5" aria-hidden />Locked until the data source is declared</span>;
    if (!canExport) return <span className="text-xs text-muted">Needs export permission</span>;
    if (info.pii && !pii) return <span className="text-xs text-muted">Needs permission to view personal data</span>;
    const e = latest(kind);
    if (e?.status === 'ready')
      return (
        <a className="inline-flex h-7 items-center gap-1.5 rounded border border-line-strong px-2 text-xs font-medium hover:bg-subtle" href={`/api/v1/refinery/exports/${e.id}/download`}>
          <Download className="size-3.5" aria-hidden />
          Download{info.pii && e.rowCount != null ? ` · ${fmtNumber(e.rowCount)} ${e.rowCount === 1 ? 'row' : 'rows'}` : ''}
        </a>
      );
    if (e?.status === 'queued' || (!e && !ready)) return <span className="text-xs text-muted">Generating…</span>;
    return (
      <span className="inline-flex items-center gap-2">
        {e?.error && <span className="text-xs text-error-fg">{e.error}</span>}
        <Button size="sm" loading={create.isPending} disabled={!ready} onClick={() => create.mutate(kind, { onSuccess: () => toast('Generating the file'), onError: (err) => toast(err.message, 'error') })}>
          {e ? 'Try again' : 'Generate'}
        </Button>
      </span>
    );
  };
  return (
    <div className="mb-4 grid gap-4 xl:grid-cols-[1.25fr_1fr]">
      <div className="flex flex-col gap-4">
        <Panel title="Download results" bodyClass="p-0">
          <ul>
            {REFINERY_EXPORT_KINDS.map((k) => (
              <li key={k} className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-3 py-2.5 last:border-0">
                <div className="flex min-w-0 items-start gap-2.5">
                  <FileSpreadsheet className={cx('mt-0.5 size-4 shrink-0', REFINERY_EXPORTS[k].pii ? 'text-warning' : 'text-muted')} aria-hidden />
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {REFINERY_EXPORTS[k].file}.xlsx {REFINERY_EXPORTS[k].pii && <Badge tone="warning">Contact details</Badge>}
                    </p>
                    <p className="text-xs text-muted">{REFINERY_EXPORTS[k].detail}</p>
                  </div>
                </div>
                {status(k)}
              </li>
            ))}
          </ul>
          <p className="border-t border-line px-3 py-2 text-xs text-muted">Files are made automatically when a run finishes, stored encrypted, expire after 24 hours and every download is audited. Spreadsheet formulas in source data are neutralized.</p>
        </Panel>
        <Panel title="Refined database (engine A)">
          <MetricGrid className="grid-cols-2 sm:grid-cols-4">
            <Metric label="Records read" value={fmtNumber(f.total)} />
            <Metric label="Refined records" value={fmtNumber(s.refined ?? f.total)} />
            <Metric label="Exact duplicates" value={fmtNumber(s.duplicateExact ?? 0)} hint="Removed" />
            <Metric label="Empty records" value={fmtNumber(s.emptyRecords ?? 0)} hint="Removed" />
            <Metric label="Shared phone/email" value={fmtNumber((s.duplicatePhone ?? 0) + (s.duplicateEmail ?? 0))} hint="Kept, flagged" />
            <Metric label="Businesses, orgs" value={fmtNumber((s.business ?? 0) + (s.organization ?? 0))} />
            <Metric label="Type unknown" value={fmtNumber(s.unknown ?? 0)} hint="Not assumed consumers" />
            <Metric label="Consumers" value={fmtNumber(s.consumer ?? 0)} />
          </MetricGrid>
        </Panel>
      </div>
      <div className="flex flex-col gap-4">
        <Panel title="Qualified leads (engine B)">
          <div className="flex flex-col gap-3">
            <p className="text-sm">
              <span className="text-2xl font-semibold num">{fmtNumber(f.selected)}</span> <span className="text-muted">of {fmtNumber(f.requested)} requested</span>
              {f.qualified > f.selected && <span className="text-muted"> · {fmtNumber(f.qualified)} qualified, the highest scores were kept</span>}
            </p>
            {f.selected < f.requested && <p className="text-xs text-muted">The list is never filled with weaker or invented records: only records that document every requirement below are included.</p>}
            {f.evidence && (
              <ul className="flex flex-col gap-1.5" aria-label="Qualification requirements">
                {f.evidence.map((e) => {
                  const absent = e.missing.length > 0;
                  return (
                    <li key={e.key} className="flex gap-2 text-sm">
                      {absent || e.met === 0 ? <XCircle className="mt-0.5 size-4 shrink-0 text-error" aria-label="Not met" /> : <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-label="Met" />}
                      <span>
                        {e.label}
                        <span className="block text-xs text-muted">{absent ? `This file has no ${e.missing.map((m) => REFINERY_FIELDS[m].toLowerCase()).join(e.needs === 'any' ? ' or ' : ', ')} column` : `${fmtNumber(e.met)} ${e.met === 1 ? 'record shows' : 'records show'} this`}</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Panel>
        <Declaration job={job} tz={workspace.timezone} />
      </div>
    </div>
  );
}

/** The administrator's statement of where the data came from. It is never made automatically. */
function Declaration({ job, tz }: { job: JobDetail; tz: string }) {
  const canManage = useCan('refinery.manage');
  const toast = useToast();
  const [provenance, setProvenance] = useState('');
  const [attested, setAttested] = useState(false);
  const declare = useApiMutation((b: { provenance: string; attested: true }) => api.post(`/refinery/jobs/${job.id}/declaration`, b), ['/refinery']);
  if (job.attestedAt)
    return (
      <Panel title="Data source declared">
        <KeyValue
          items={[
            ['Declared', fmtDateTime(job.attestedAt, tz)],
            ['Source', job.provenance],
          ]}
        />
      </Panel>
    );
  if (!canManage) return null;
  return (
    <Panel title="Declare the data source">
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">Qualified leads stay out of downloads and GoHighLevel until an administrator states where this database came from and confirms the business may use it. The software does not make this statement for you.</p>
        <Field label="Where did this database come from?" hint="For example: inquiries from our website form and inbound calls, January to November 2026." required>
          <Textarea rows={3} value={provenance} onChange={(e) => setProvenance(e.target.value)} />
        </Field>
        <Checkbox label="I confirm this business is authorized to use this data for this purpose, and the description above is accurate." checked={attested} onChange={setAttested} />
        <FormError error={declare.error} />
        <Button
          className="self-start"
          disabled={provenance.trim().length < 20 || !attested}
          loading={declare.isPending}
          onClick={() => declare.mutate({ provenance: provenance.trim(), attested: true }, { onSuccess: () => toast('Declaration recorded') })}
        >
          Record declaration
        </Button>
      </div>
    </Panel>
  );
}

const STAT_LABELS: [string, string][] = [
  ['consumer', 'Individual consumers'],
  ['business', 'Businesses'],
  ['organization', 'Organizations'],
  ['unknown', 'Record type unknown'],
  ['phoneValid', 'Valid phone'],
  ['emailValid', 'Valid email'],
  ['duplicateExact', 'Exact duplicate rows'],
  ['duplicatePhone', 'Duplicate by phone'],
  ['duplicateEmail', 'Duplicate by email'],
  ['crmMatched', 'Already in the CRM'],
  ['dncInFile', 'Do Not Contact in file'],
  ['suppressedInCrm', 'Suppressed in the CRM'],
  ['inArea', 'In target area'],
  ['serviceMatch', 'Service we offer'],
  ['provenanceDocumented', 'Permission documented'],
  ['authApproved', 'Approved in review'],
];

function FunnelView({ funnel, job }: { funnel: Funnel; job?: JobDetail }) {
  const { issues } = funnel;
  return (
    <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
      <Panel title="Where every record went" bodyClass="p-0">
        <p className="px-3 pt-3 text-xs text-muted">Each record is counted once, under the first reason that applies, so these add up to the total.</p>
        <table className="mt-2 w-full text-sm">
          <thead>
            <tr className="border-y border-line bg-subtle/60 text-left text-xs text-muted">
              <th scope="col" className="px-3 py-1.5 font-medium">
                Step
              </th>
              <th scope="col" className="px-3 py-1.5 text-right font-medium">
                Removed
              </th>
              <th scope="col" className="px-3 py-1.5 text-right font-medium">
                Remaining
              </th>
              <th scope="col" className="w-1/3 px-3 py-1.5" />
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-line">
              <td className="px-3 py-1.5 font-medium">Records processed</td>
              <td />
              <td className="px-3 py-1.5 text-right num">{fmtNumber(funnel.total)}</td>
              <td className="px-3">
                <Bar value={1} />
              </td>
            </tr>
            {funnel.stages.map((s) => (
              <tr key={s.key} className={cx('border-b border-line', s.removed === 0 && 'text-muted')}>
                <td className="px-3 py-1.5">{OUTCOME_LABEL[s.key]}</td>
                <td className="px-3 py-1.5 text-right num">{s.removed ? `−${fmtNumber(s.removed)}` : '0'}</td>
                <td className="px-3 py-1.5 text-right num">{fmtNumber(s.remaining)}</td>
                <td className="px-3">
                  <Bar value={s.remaining / Math.max(1, funnel.total)} />
                </td>
              </tr>
            ))}
            <tr className="border-b border-line font-medium">
              <td className="px-3 py-1.5">Qualified</td>
              <td />
              <td className="px-3 py-1.5 text-right num">{fmtNumber(funnel.qualified)}</td>
              <td className="px-3">
                <Bar value={funnel.qualified / Math.max(1, funnel.total)} tone="success" />
              </td>
            </tr>
            <tr className="font-medium">
              <td className="px-3 py-1.5">Selected (top {fmtNumber(funnel.requested)})</td>
              <td />
              <td className="px-3 py-1.5 text-right num">{fmtNumber(funnel.selected)}</td>
              <td className="px-3">
                <Bar value={funnel.selected / Math.max(1, funnel.total)} tone="success" />
              </td>
            </tr>
          </tbody>
        </table>
      </Panel>
      <div className="flex flex-col gap-4">
        <Panel title="Statistics (records can count in several)">
          <BarList items={STAT_LABELS.map(([k, label]) => ({ key: k, label, value: funnel.stats[k] ?? 0 }))} />
        </Panel>
        <Panel title="Data quality">
          {Object.keys(issues).length === 0 ? (
            <p className="text-sm text-muted">No data issues found.</p>
          ) : (
            <BarList items={Object.entries(issues).map(([k, v]) => ({ key: k, label: ISSUE_LABELS[k] ?? k, value: v, tone: 'error' as const }))} />
          )}
        </Panel>
        {job && (
          <Panel title="Run details">
            <KeyValue
              items={[
                ['Sheets', job.sheets.join(', ')],
                ['Area', `${job.rules.country} · ${job.rules.states.join(', ') || 'any state'}${job.rules.cities.length ? ` · ${job.rules.cities.join(', ')}` : ''}`],
                ['Services', job.rules.serviceCategories.length === 10 ? 'All ten' : job.rules.serviceCategories.map((s) => SERVICE_LABEL[s]).join(', ')],
                ['Inquiry dates', job.rules.inquiryFrom || job.rules.inquiryTo ? `${job.rules.inquiryFrom ?? 'any'} – ${job.rules.inquiryTo ?? 'any'}` : 'Any date'],
                ['Minimum score', job.rules.minScore],
                ['Recency window', `${job.rules.recentDays} days before ${job.referenceTime.slice(0, 10)}`],
                ['Data source', job.provenance ?? 'Not declared'],
                ['Processing time', job.startedAt && job.finishedAt ? fmtDuration(new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime()) : '—'],
              ]}
            />
          </Panel>
        )}
      </div>
    </div>
  );
}

const ISSUE_LABELS: Record<string, string> = {
  phone_missing: 'No phone number',
  phone_invalid: 'Phone number not valid',
  email_missing: 'No email address',
  email_invalid: 'Email address not valid',
  name_missing: 'No name',
  state_invalid: 'State not recognized',
  country_invalid: 'Country not recognized',
  country_inferred: 'Country assumed from a US state',
  zip_invalid: 'ZIP code not valid',
  zip_padded: 'ZIP code lost its leading zero',
  date_invalid: 'Inquiry date not recognized',
  date_future: 'Inquiry date in the future',
  consent_date_invalid: 'Consent date not recognized',
  consent_date_future: 'Consent date in the future',
  dnc_unrecognized: 'Do Not Contact value unclear (treated as DNC)',
  status_negative: 'Status says no contact wanted',
  permission_revoked: 'Permission declined',
  name_multiple: 'Several people in one name; first kept',
  name_reordered: 'Name written "Last, First"',
  location_from_address: 'City, state or ZIP taken from the address',
  zip_state_mismatch: 'ZIP code not in the state',
  website_invalid: 'Website not a valid domain',
  record_empty: 'Empty record (left out)',
  column_count_mismatch: 'More cells than columns',
};

const Bar = ({ value, tone }: { value: number; tone?: 'success' }) => (
  <span className="block h-1.5 rounded-sm bg-subtle" aria-hidden>
    <span className={cx('block h-full rounded-sm', tone === 'success' ? 'bg-success' : 'bg-primary/70')} style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
  </span>
);

// ───────── Records ─────────

type Row = RefineryRecord & { id: string };
type Query = { view: string; q?: string; outcome?: string; band?: string; service?: string; sort?: string; dir?: 'asc' | 'desc'; page: number; pageSize: number };

function useRecords(jobId: string, query: Query) {
  const q = useApiQuery<Page<RefineryRecord> & { masked: boolean }>(`/refinery/jobs/${jobId}/records${qs(query)}`);
  return { ...q, rows: q.data?.items.map((r) => ({ ...r, id: String(r.rowNumber) })) as Row[] | undefined };
}

const name = (r: RefineryRecord) => [r.firstName, r.lastName].filter(Boolean).join(' ') || '—';
const channelBadges = (r: RefineryRecord) =>
  r.channels.length ? (
    <span className="flex gap-1">
      {r.channels.map((c) => (
        <Badge key={c} tone="success">
          {c === 'phone' ? 'Phone' : 'Email'}
        </Badge>
      ))}
    </span>
  ) : (
    <Badge>None</Badge>
  );

function baseColumns(tz: string): Record<string, Column<Row>> {
  return {
    rank: { key: 'rank', header: 'Rank', sort: 'rank', align: 'right', render: (r) => r.rank ?? '—' },
    name: { key: 'name', header: 'Name', render: (r) => <span className="font-medium">{name(r)}</span> },
    phone: { key: 'phone', header: 'Phone', render: (r) => <span className="num">{r.phone ?? '—'}</span> },
    email: { key: 'email', header: 'Email', render: (r) => r.email ?? '—' },
    location: { key: 'location', header: 'Location', sort: 'city', render: (r) => [r.city, r.state].filter(Boolean).join(', ') || '—' },
    service: { key: 'service', header: 'Service', render: (r) => (r.serviceCategory ? SERVICE_LABEL[r.serviceCategory] : '—') },
    score: {
      key: 'score',
      header: 'Score',
      sort: 'score',
      align: 'right',
      render: (r) => (
        <span className="inline-flex items-center gap-1.5">
          <span className="num">{r.score}</span>
          <Badge tone={BAND_TONE[r.band]}>{BAND_LABEL[r.band]}</Badge>
        </span>
      ),
    },
    date: { key: 'date', header: 'Inquiry date', sort: 'sourceDate', render: (r) => fmtDate(r.sourceDate, tz) },
    channels: { key: 'channels', header: 'May contact by', render: channelBadges },
    crm: { key: 'crm', header: 'In CRM', render: (r) => (r.crmMatch ? <Badge tone="primary">Existing</Badge> : '—'), optional: true },
    source: { key: 'source', header: 'Lead source', render: (r) => r.leadSource ?? '—', optional: true },
    consent: { key: 'consent', header: 'Consent source', render: (r) => r.consentSource ?? '—', optional: true },
    row: { key: 'row', header: 'Source row', sort: 'rowNumber', render: (r) => <span className="text-muted num">{`${r.sheet} #${r.sourceRow}`}</span>, optional: true },
    ghl: { key: 'ghl', header: 'GoHighLevel', render: (r) => (r.ghlStatus ? <Badge tone={r.ghlStatus === 'created' ? 'success' : r.ghlStatus === 'failed' ? 'error' : 'neutral'}>{r.ghlStatus}</Badge> : '—'), optional: true },
    outcome: { key: 'outcome', header: 'Outcome', render: (r) => OUTCOME_LABEL[r.outcome] ?? r.outcome },
    classReason: { key: 'classReason', header: 'Why', render: (r) => <span className="text-muted">{r.classReason}</span> },
    provenance: { key: 'provenance', header: 'What is missing', render: (r) => <span className="text-muted">{r.authDecision === 'rejected' ? 'Rejected in review' : r.provenanceIssue}</span> },
    company: { key: 'company', header: 'Company', render: (r) => r.companyName ?? '—' },
  };
}

function Toolbar({ query, set, children }: { query: Query; set: (p: Partial<Query>) => void; children?: ReactNode }) {
  const [text, setText] = useState(query.q ?? '');
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      <form
        className="relative"
        onSubmit={(e) => {
          e.preventDefault();
          set({ q: text || undefined, page: 1 });
        }}
      >
        <Search className="pointer-events-none absolute top-2 left-2 size-4 text-muted" aria-hidden />
        <Input aria-label="Search records" placeholder="Name, city, record ID" className="w-64 pl-7" value={text} onChange={(e) => setText(e.target.value)} />
      </form>
      {children}
    </div>
  );
}

function RecordList({ job, initial, cols, selectable, actions, filters, emptyText, masked = true }: { job: JobDetail; initial: Query; cols: (keyof ReturnType<typeof baseColumns>)[]; selectable?: boolean; actions?: (rows: number[], clear: () => void) => ReactNode; filters?: (q: Query, set: (p: Partial<Query>) => void) => ReactNode; emptyText: string; masked?: boolean }) {
  const { workspace } = useMe();
  const [query, setQuery] = useState<Query>(initial);
  const set = (p: Partial<Query>) => setQuery((q) => ({ ...q, ...p }));
  const r = useRecords(job.id, query);
  const [open, setOpen] = useState<number | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const all = baseColumns(workspace.timezone);
  return (
    <>
      <Toolbar query={query} set={set}>
        {filters?.(query, set)}
        {selectable && selected.size > 0 && actions && (
          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm text-muted">{selected.size} selected</span>
            {actions(
              [...selected].map(Number),
              () => setSelected(new Set()),
            )}
          </div>
        )}
      </Toolbar>
      {masked && r.data?.masked && <p className="mb-2 text-xs text-muted">Contact details are masked for your role.</p>}
      <DataTable<Row>
        label="Records"
        storageKey={`refinery-${initial.view}`}
        rows={r.rows}
        total={r.data?.total}
        page={query.page}
        pageSize={query.pageSize}
        sort={query.sort}
        dir={query.dir}
        onSort={(sort, dir) => set({ sort, dir, page: 1 })}
        onPage={(page) => set({ page })}
        onRowClick={(row) => setOpen(row.rowNumber)}
        selectable={selectable}
        selected={selected}
        onSelect={setSelected}
        loading={r.isPending}
        error={r.error}
        retry={() => r.refetch()}
        empty={<EmptyState title={query.q ? 'No matching records' : emptyText} />}
        columns={cols.map((c) => all[c]!)}
      />
      <RecordDrawer jobId={job.id} row={open} onClose={() => setOpen(null)} />
    </>
  );
}

function Qualified({ job }: { job: JobDetail }) {
  return (
    <RecordList
      job={job}
      initial={{ view: 'selected', page: 1, pageSize: 50 }}
      cols={['rank', 'name', 'phone', 'email', 'location', 'service', 'score', 'date', 'channels', 'crm', 'source', 'consent', 'row', 'ghl']}
      emptyText="No records qualified under these rules"
      filters={(q, set) => (
        <>
          <Select aria-label="Which leads" className="w-44" value={q.view} onChange={(e) => set({ view: e.target.value, page: 1 })} options={[{ value: 'selected', label: `Selected (top ${job.rules.limit})` }, { value: 'qualified', label: 'All qualified' }]} />
          <Select aria-label="Score band" className="w-40" value={q.band ?? ''} onChange={(e) => set({ band: e.target.value || undefined, page: 1 })} options={[{ value: '', label: 'Any band' }, { value: 'high_intent', label: 'High intent' }, { value: 'qualified', label: 'Qualified' }]} />
          <Select aria-label="Service" className="w-52" value={q.service ?? ''} onChange={(e) => set({ service: e.target.value || undefined, page: 1 })} options={[{ value: '', label: 'Any service' }, ...Object.entries(REFINERY_SERVICES).map(([value, label]) => ({ value, label }))]} />
        </>
      )}
    />
  );
}

function ClassReview({ job }: { job: JobDetail }) {
  const toast = useToast();
  const canManage = useCan('refinery.manage');
  const decide = useApiMutation((b: { rows: number[]; decision: string }) => api.post<{ updated: number }>(`/refinery/jobs/${job.id}/review/classification`, b), ['/refinery']);
  return (
    <>
      <p className="mb-3 text-sm text-muted">These records do not say clearly whether they are a person, a business or an organization. They are never treated as consumers until someone decides. Decisions re-run the selection automatically.</p>
      <RecordList
        job={job}
        initial={{ view: 'review_class', page: 1, pageSize: 50 }}
        cols={['name', 'company', 'location', 'service', 'classReason', 'row']}
        selectable={canManage}
        emptyText="Nothing to review"
        actions={(rows, clear) =>
          (['consumer', 'business', 'organization'] as const).map((d) => (
            <Button key={d} size="sm" variant={d === 'consumer' ? 'primary' : 'secondary'} loading={decide.isPending} onClick={() => decide.mutate({ rows, decision: d }, { onSuccess: (r) => {
                      toast(`${recordCount(r.updated)} marked as ${RECORD_CLASSES[d].toLowerCase()}`);
                      clear();
                    },
                  })}>
              {RECORD_CLASSES[d]}
            </Button>
          ))
        }
      />
    </>
  );
}

function AuthReview({ job }: { job: JobDetail }) {
  const toast = useToast();
  const canManage = useCan('refinery.manage');
  const [dialog, setDialog] = useState<{ rows: number[]; decision: 'approved' | 'rejected'; clear: () => void } | null>(null);
  const [channels, setChannels] = useState<string[]>([]);
  const [basis, setBasis] = useState('');
  const decide = useApiMutation((b: { rows: number[]; decision: string; channels: string[]; basis: string }) => api.post<{ updated: number }>(`/refinery/jobs/${job.id}/review/authorization`, b), ['/refinery']);
  return (
    <>
      <p className="mb-3 text-sm text-muted">These records have no documented, channel-specific permission to be contacted (for example a purchased list, a bare "yes", or no consent date). Approve only when you have verified evidence outside this file. Records on Do Not Contact or suppression lists never appear here.</p>
      <RecordList
        job={job}
        initial={{ view: 'review_auth', page: 1, pageSize: 50 }}
        cols={['name', 'location', 'service', 'score', 'provenance', 'source', 'consent', 'row']}
        selectable={canManage}
        emptyText="Nothing waiting for authorization"
        actions={(rows, clear) => (
          <>
            <Button size="sm" variant="primary" onClick={() => setDialog({ rows, decision: 'approved', clear })}>
              Approve…
            </Button>
            <Button size="sm" onClick={() => setDialog({ rows, decision: 'rejected', clear })}>
              Reject…
            </Button>
          </>
        )}
      />
      <Dialog
        open={!!dialog}
        onClose={() => setDialog(null)}
        title={dialog?.decision === 'approved' ? `Approve contact authorization for ${recordCount(dialog.rows.length)}` : `Reject ${recordCount(dialog?.rows.length ?? 0)}`}
        description="Your name, the time and the basis you enter are recorded in the audit log."
        footer={
          <>
            <Button onClick={() => setDialog(null)}>Cancel</Button>
            <Button
              variant="primary"
              loading={decide.isPending}
              disabled={basis.trim().length < 20 || (dialog?.decision === 'approved' && channels.length === 0)}
              onClick={() =>
                dialog &&
                decide.mutate(
                  { rows: dialog.rows, decision: dialog.decision, channels: dialog.decision === 'approved' ? channels : [], basis: basis.trim() },
                  {
                    onSuccess: (r) => {
                      toast(`${recordCount(r.updated)} ${dialog.decision}`);
                      dialog.clear();
                      setDialog(null);
                      setBasis('');
                      setChannels([]);
                    },
                  },
                )
              }
            >
              {dialog?.decision === 'approved' ? 'Approve' : 'Reject'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {dialog?.decision === 'approved' && (
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Channels the people agreed to</legend>
              <div className="flex gap-4">
                {(['phone', 'email'] as const).map((c) => (
                  <Checkbox key={c} label={c === 'phone' ? 'Phone calls' : 'Email'} checked={channels.includes(c)} onChange={(on) => setChannels(on ? [...channels, c] : channels.filter((x) => x !== c))} />
                ))}
              </div>
              <p className="mt-1 text-xs text-muted">A channel is only approved where the record has a valid value for it. Text messages are never approved here.</p>
            </fieldset>
          )}
          <Field label="Basis" hint="What evidence did you check? At least 20 characters." required>
            <Textarea value={basis} onChange={(e) => setBasis(e.target.value)} />
          </Field>
          <FormError error={decide.error} />
        </div>
      </Dialog>
    </>
  );
}

function Excluded({ job }: { job: JobDetail }) {
  const f = job.funnel!;
  const options = Object.entries(REFINERY_OUTCOMES)
    .filter(([k]) => k !== 'qualified')
    .map(([value, label]) => ({ value, label: `${label} (${fmtNumber(f.outcomes[value as keyof typeof f.outcomes])})` }));
  return (
    <RecordList
      job={job}
      initial={{ view: 'excluded', page: 1, pageSize: 50 }}
      cols={['name', 'location', 'service', 'score', 'outcome', 'row']}
      emptyText="No excluded records"
      filters={(q, set) => <Select aria-label="Exclusion reason" className="w-80" value={q.outcome ?? ''} onChange={(e) => set({ outcome: e.target.value || undefined, page: 1 })} options={[{ value: '', label: 'All exclusions' }, ...options]} />}
    />
  );
}

type Explanation = {
  record: RefineryRecord;
  outcomeLabel: string;
  checks: { key: string; label: string; ok: boolean; detail: string }[];
  factors: { factor: string; label: string; points: number; max: number; met: boolean; reason: string }[];
  scoringVersion: number;
  scoredAt: string | null;
  issues: string[];
};

function RecordDrawer({ jobId, row, onClose }: { jobId: string; row: number | null; onClose: () => void }) {
  const { workspace } = useMe();
  const q = useApiQuery<Explanation>(row ? `/refinery/jobs/${jobId}/records/${row}` : null);
  return (
    <Drawer open={row !== null} onClose={onClose} title={q.data ? `${name(q.data.record)} · ${q.data.outcomeLabel}` : 'Record'}>
      <Async q={q}>
        {(x) => (
          <div className="flex flex-col gap-5">
            <section>
              <h3 className="mb-2 text-sm font-semibold">
                Score {x.record.score} · <span className="font-normal text-muted">{BAND_LABEL[x.record.band]}</span>
              </h3>
              <ul className="flex flex-col gap-1.5">
                {x.factors.map((f) => (
                  <li key={f.factor} className="grid grid-cols-[1fr_auto] gap-x-3 text-sm">
                    <span className={cx(!f.met && 'text-muted')}>{f.label}</span>
                    <span className={cx('text-right num', f.met ? 'font-medium' : 'text-muted')}>
                      {f.points} / {f.max}
                    </span>
                    <span className="col-span-2 text-xs text-muted">{f.reason}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-2xs text-muted">
                Scoring model v{x.scoringVersion}
                {x.scoredAt ? `, scored ${fmtDateTime(x.scoredAt, workspace.timezone)}` : ''}. Age, retirement, technical skill and similar traits are never used.
              </p>
            </section>
            <section>
              <h3 className="mb-2 text-sm font-semibold">Checks</h3>
              <ul className="flex flex-col gap-1.5">
                {x.checks.map((c) => (
                  <li key={c.key} className="flex gap-2 text-sm">
                    {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-label="Passed" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-error" aria-label="Failed" />}
                    <span>
                      {c.label}
                      <span className="block text-xs text-muted">{c.detail}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
            <section>
              <h3 className="mb-2 text-sm font-semibold">Record</h3>
              <KeyValue
                items={[
                  ['Phone', x.record.phone],
                  ['Email', x.record.email],
                  ['Location', [x.record.city, x.record.state, x.record.zip].filter(Boolean).join(', ')],
                  ['Request', x.record.serviceText],
                  ['Inquiry status', x.record.inquiryStatus],
                  ['Lead source', x.record.leadSource],
                  ['Inquiry date', fmtDate(x.record.sourceDate, workspace.timezone)],
                  ['Consent', x.record.consentAt ? `${fmtDateTime(x.record.consentAt, workspace.timezone)} via ${x.record.consentSource ?? 'unknown'}` : null],
                  ['May contact by', channelBadges(x.record)],
                  ['Source', `${x.record.sheet}, row ${x.record.sourceRow}${x.record.externalId ? ` (ID ${x.record.externalId})` : ''}`],
                ]}
              />
            </section>
            {x.issues.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-semibold">Data issues</h3>
                <ul className="list-disc pl-4 text-sm text-muted">
                  {x.issues.map((i) => (
                    <li key={i}>{i}</li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </Async>
    </Drawer>
  );
}

// ───────── Exports ─────────

function Exports({ job }: { job: JobDetail }) {
  const { workspace } = useMe();
  const toast = useToast();
  const pii = useCan('customers.view_pii');
  const create = useApiMutation((b: { kind: string; format: string }) => api.post(`/refinery/jobs/${job.id}/exports`, b), ['/refinery']);
  const make = (kind: string, format: string) => create.mutate({ kind, format }, { onSuccess: () => toast('Export started; it appears below when ready'), onError: (e) => toast(e.message, 'error') });
  const items = REFINERY_EXPORT_KINDS.map((kind) => ({ kind, label: REFINERY_EXPORTS[kind].label, detail: REFINERY_EXPORTS[kind].detail, formats: kind === 'qualified' ? ['xlsx', 'csv'] : ['xlsx'], needsPii: REFINERY_EXPORTS[kind].pii }));
  const ready = job.status === 'completed';
  return (
    <div className="flex flex-col gap-4">
      <Panel title="Generate a file again" bodyClass="p-0">
        {!ready && (
          <p role="status" className="border-b border-line px-3 py-2 text-xs text-muted">
            Exports become available when the job finishes applying review decisions.
          </p>
        )}
        <ul>
          {items.map((i) => (
            <li key={i.kind} className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-3 py-2.5 last:border-0">
              <div className="min-w-0">
                <p className="text-sm font-medium">{i.label}</p>
                <p className="text-xs text-muted">{i.detail}</p>
              </div>
              <div className="flex gap-1.5">
                {i.needsPii && !pii ? (
                  <span className="text-xs text-muted">Needs permission to view personal data</span>
                ) : i.kind === 'qualified' && !job.attestedAt ? (
                  <span className="text-xs text-muted">Locked until the data source is declared</span>
                ) : (
                  i.formats.map((f) => (
                    <Button key={f} size="sm" icon={<Download className="size-3.5" />} loading={create.isPending} disabled={!ready} onClick={() => make(i.kind, f)}>
                      {f.toUpperCase()}
                    </Button>
                  ))
                )}
              </div>
            </li>
          ))}
        </ul>
      </Panel>
      <ExportTable q={{ data: job.exports, isPending: false, error: null, refetch: () => undefined }} tz={workspace.timezone} />
      <p className="text-xs text-muted">Exports are generated in the background, stored encrypted, expire after 24 hours, and every download is audited. Spreadsheet formulas in source data are neutralized.</p>
    </div>
  );
}

// ───────── GoHighLevel ─────────

type GhlPreview = {
  connection: { status: string; writesEnabled: boolean; outboundContacts: boolean } | null;
  selected: number;
  alreadySynced: number;
  noAuthorizedChannel: number;
  linkedInCrm: number;
  toSend: number;
  sample: Record<string, unknown> | null;
  workflows: { id: string; name: string; status?: string }[] | null;
  workflowsNote: string;
  customFields: { id: string; name: string }[];
  warnings: string[];
};

const GHL_FIELDS: Record<string, string> = { score: 'Refinery score', band: 'Score band', service: 'Requested service', inquiryDate: 'Inquiry date', leadSource: 'Lead source', consentSource: 'Consent source' };
const SYNC_TONE: Record<RefinerySync['status'], Tone> = { queued: 'neutral', running: 'primary', completed: 'success', held: 'warning', failed: 'error' };

function GhlSync({ job }: { job: JobDetail }) {
  const { workspace } = useMe();
  const toast = useToast();
  const p = useApiQuery<GhlPreview>(`/refinery/jobs/${job.id}/ghl/preview`);
  const [tag, setTag] = useState('everthere-refined-lead');
  const [fieldMap, setFieldMap] = useState<Record<string, string>>({});
  const [reviewed, setReviewed] = useState(false);
  const [noOutreach, setNoOutreach] = useState(false);
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState(false);
  const sync = useApiMutation((b: unknown) => api.post<RefinerySync>(`/refinery/jobs/${job.id}/ghl/sync`, b), ['/refinery']);
  const retry = useApiMutation((id: string) => api.post(`/refinery/syncs/${id}/retry`), ['/refinery']);
  const running = job.syncs.some((s) => s.status === 'queued' || s.status === 'running');
  const ghlToCrm = Object.fromEntries(Object.entries(fieldMap).filter(([, v]) => v).map(([field, ghlId]) => [ghlId, field]));
  return (
    <div className="flex flex-col gap-4">
      <Async q={p}>
        {(d) =>
          !job.attestedAt ? (
            <EmptyState title="Declare the data source first">Leads can be sent to GoHighLevel only after an administrator declares where this database came from, in the panel above.</EmptyState>
          ) : !d.connection ? (
            <EmptyState title="GoHighLevel is not connected" action={<Link className="text-sm font-medium text-primary hover:underline" to="/integrations">Set up the connection</Link>}>
              Selected leads can be pushed to GoHighLevel as contacts once a connection is configured and tested.
            </EmptyState>
          ) : (
            <div className="grid gap-4 lg:grid-cols-[1fr_24rem]">
              <Panel title="Push selected leads as GoHighLevel contacts">
                <div className="flex flex-col gap-3">
                  <MetricGrid className="grid-cols-2 md:grid-cols-4">
                    <Metric label="Selected" value={fmtNumber(d.selected)} />
                    <Metric label="Already pushed" value={fmtNumber(d.alreadySynced)} />
                    <Metric label="Linked in CRM" value={fmtNumber(d.linkedInCrm)} hint="Recorded, not changed" />
                    <Metric label="To send" value={fmtNumber(d.toSend)} />
                  </MetricGrid>
                  {(!d.connection.writesEnabled || !d.connection.outboundContacts) && (
                    <p className="flex gap-2 rounded border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning-fg">
                      <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
                      {!d.connection.writesEnabled ? 'Writes to GoHighLevel are disabled in this environment, so an approved push will be held and nothing is sent.' : 'Outbound contact sync is turned off in the GoHighLevel settings; an approved push will be held.'}
                    </p>
                  )}
                  <ul className="flex flex-col gap-1 text-sm text-muted">
                    {d.warnings.map((w) => (
                      <li key={w}>· {w}</li>
                    ))}
                    <li>· Existing GoHighLevel contacts (found by phone or email) are recorded and left unchanged.</li>
                    <li>· Suppression and Do Not Contact are checked again immediately before each contact is sent.</li>
                  </ul>
                  <Field label="Tag added to new contacts">
                    <Input value={tag} onChange={(e) => setTag(e.target.value)} />
                  </Field>
                  {d.customFields.length > 0 && (
                    <fieldset>
                      <legend className="mb-1.5 text-sm font-medium">Custom fields (optional)</legend>
                      <div className="grid grid-cols-2 gap-2">
                        {Object.entries(GHL_FIELDS).map(([k, label]) => (
                          <Field key={k} label={label}>
                            <Select value={fieldMap[k] ?? ''} onChange={(e) => setFieldMap({ ...fieldMap, [k]: e.target.value })} options={[{ value: '', label: 'Do not send' }, ...d.customFields.map((f) => ({ value: f.id, label: f.name }))]} />
                          </Field>
                        ))}
                      </div>
                    </fieldset>
                  )}
                </div>
              </Panel>
              <Panel title="Automation check">
                <div className="flex flex-col gap-3 text-sm">
                  <p className="text-muted">{d.workflowsNote}</p>
                  {d.workflows && (
                    <ul className="max-h-48 overflow-y-auto rounded border border-line">
                      {d.workflows.length === 0 ? (
                        <li className="px-2 py-1.5 text-muted">No workflows in this location.</li>
                      ) : (
                        d.workflows.map((w) => (
                          <li key={w.id} className="flex justify-between border-b border-line px-2 py-1.5 last:border-0">
                            <span>{w.name}</span>
                            <Badge tone={w.status === 'published' ? 'warning' : 'neutral'}>{w.status ?? 'unknown'}</Badge>
                          </li>
                        ))
                      )}
                    </ul>
                  )}
                  <Checkbox label="I reviewed every published workflow's triggers in GoHighLevel." checked={reviewed} onChange={setReviewed} />
                  <Checkbox label={`No workflow will call, text or email these contacts because they were created or tagged "${tag}".`} checked={noOutreach} onChange={setNoOutreach} />
                  <Field label="What you checked" required>
                    <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
                  </Field>
                  <Button variant="primary" disabled={!reviewed || !noOutreach || note.trim().length < 10 || running || d.toSend === 0} onClick={() => setConfirm(true)}>
                    Approve and push {fmtNumber(d.toSend)} contacts
                  </Button>
                </div>
              </Panel>
            </div>
          )
        }
      </Async>
      <Panel title="Sync history" bodyClass="p-0">
        {job.syncs.length === 0 ? (
          <EmptyState title="Nothing pushed yet" />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line bg-subtle/60 text-left text-xs text-muted">
                {['Approved', 'Status', 'Tag', 'Total', 'Created', 'Existing', 'Skipped', 'Failed', ''].map((h) => (
                  <th key={h} scope="col" className="px-3 py-2 font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {job.syncs.map((s) => (
                <tr key={s.id} className="border-b border-line last:border-0">
                  <td className="px-3 py-2">{fmtDateTime(s.createdAt, workspace.timezone)}</td>
                  <td className="px-3 py-2">
                    <StatusBadge tone={SYNC_TONE[s.status]}>{s.status}</StatusBadge>
                    {s.error && <span className="block text-xs text-muted">{s.error}</span>}
                  </td>
                  <td className="px-3 py-2">{s.tag}</td>
                  {[s.total, s.created, s.existing, s.skipped, s.failed].map((n, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed set of count columns.
                    <td key={i} className="px-3 py-2 text-right num">
                      {fmtNumber(n)}
                    </td>
                  ))}
                  <td className="px-3 py-2 text-right">
                    {(s.failed > 0 || s.status === 'held') && (
                      <Button size="sm" loading={retry.isPending} onClick={() => retry.mutate(s.id, { onSuccess: () => toast('Retry queued'), onError: (e) => toast(e.message, 'error') })}>
                        Retry
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Push contacts to GoHighLevel?"
        body={
          <p>
            Contacts are created with the tag <strong>{tag}</strong>, only the channels each person authorized, and text messages set to Do Not Disturb. No call or message is started by this CRM. Your approval and note are recorded in the audit log.
          </p>
        }
        confirmLabel="Approve and push"
        loading={sync.isPending}
        error={sync.error}
        onConfirm={() =>
          sync.mutate(
            { tag, fieldMap: ghlToCrm, workflowsReviewed: true, noAutomatedOutreach: true, note: note.trim() },
            {
              onSuccess: (s) => {
                toast(`${fmtNumber(s.total)} contacts queued`);
                setConfirm(false);
              },
            },
          )
        }
      />
      <p className="text-xs text-muted">The contact search and workflow list endpoints are documented by GoHighLevel but have not yet been exercised against a live location from this CRM.</p>
    </div>
  );
}
