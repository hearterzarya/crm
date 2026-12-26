import { REFINERY_FIELDS, REFINERY_SCORING, REFINERY_SERVICES, refineryRules, type RefineryField, type RefineryRules } from '@everthere/shared';
import { AlertTriangle, ChevronDown, FileSpreadsheet, Lock, Sparkles, Trash2, Upload as UploadIcon } from 'lucide-react';
import { type DragEvent, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { DataTable } from '../components/DataTable';
import { type ColumnProfile, ExportTable, fmtBytes, JOB_LABEL, JOB_TONE, type JobSummary, Progress, type RefineryExport, RUNNING, type SheetInfo, Stepper, type Upload, type UploadSummary, uploadFile } from '../components/refinery';
import { Async, Badge, Button, Checkbox, ConfirmDialog, cx, EmptyState, Field, FormError, Input, PageHeader, Panel, Select, StatusBadge, Tabs, useToast } from '../components/ui';
import { api, type ApiError, useApiMutation, useApiQuery } from '../lib/api';
import { fmtDateTime, fmtNumber } from '../lib/format';
import { useCan, useMe } from '../lib/session';

type Meta = { defaults: RefineryRules; limits: { maxUploadBytes: number; retentionDays: number } };
type Tab = 'runs' | 'uploads' | 'exports';

export function RefineryPage() {
  const [sp, setSp] = useSearchParams();
  const canManage = useCan('refinery.manage');
  const canExport = useCan('refinery.export');
  if (sp.get('new') && canManage) return <NewRefinement />;
  const tab = (sp.get('tab') as Tab) || 'runs';
  return (
    <>
      <PageHeader
        title="Smart Lead Refinery"
        description="Upload a database and press Refine: it is cleaned, de-duplicated and checked for sales-ready consumer leads automatically, then delivered as spreadsheets. Processing is local; no record is sent to outside services."
        actions={
          canManage && (
            <Button variant="primary" icon={<UploadIcon className="size-3.5" />} onClick={() => setSp({ new: '1' })}>
              Upload database
            </Button>
          )
        }
      />
      <Tabs<Tab>
        tabs={[
          { key: 'runs', label: 'Processing jobs' },
          { key: 'uploads', label: 'Uploaded databases' },
          ...(canExport ? [{ key: 'exports' as const, label: 'Export history' }] : []),
        ]}
        value={tab}
        onChange={(t) => setSp({ tab: t })}
      />
      <div className="mt-3">
        {tab === 'runs' && <Runs />}
        {tab === 'uploads' && <Uploads />}
        {tab === 'exports' && <ExportHistory />}
      </div>
    </>
  );
}

function Runs() {
  const { workspace } = useMe();
  const navigate = useNavigate();
  const q = useApiQuery<JobSummary[]>('/refinery/jobs', { refetchInterval: 4000 });
  return (
    <DataTable<JobSummary>
      label="Refinement jobs"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      retry={() => q.refetch()}
      onRowClick={(j) => navigate(`/refinery/${j.id}`)}
      empty={<EmptyState title="No refinement runs yet">Upload a CSV or Excel database to start. Nothing is contacted or synced until you approve it.</EmptyState>}
      columns={[
        { key: 'file', header: 'Database', render: (j) => <span className="font-medium">{j.upload.fileName}</span> },
        { key: 'status', header: 'Status', render: (j) => <StatusBadge tone={JOB_TONE[j.status]}>{JOB_LABEL[j.status]}</StatusBadge> },
        {
          key: 'progress',
          header: 'Rows',
          align: 'right',
          render: (j) => (RUNNING.includes(j.status) ? `${fmtNumber(j.processedRows)} / ${fmtNumber(j.totalRows)}` : fmtNumber(j.funnel?.total ?? j.processedRows)),
        },
        { key: 'qualified', header: 'Qualified', align: 'right', render: (j) => (j.funnel ? fmtNumber(j.funnel.qualified) : '—') },
        { key: 'refined', header: 'Refined', align: 'right', render: (j) => (j.funnel?.stats.refined != null ? fmtNumber(j.funnel.stats.refined) : '—') },
        { key: 'selected', header: 'Selected / requested', align: 'right', render: (j) => (j.funnel ? `${fmtNumber(j.funnel.selected)} / ${fmtNumber(j.funnel.requested)}` : '—') },
        { key: 'area', header: 'Area', render: (j) => j.rules.states.join(', ') || 'Any state' },
        { key: 'created', header: 'Started', render: (j) => fmtDateTime(j.createdAt, workspace.timezone) },
      ]}
    />
  );
}

function Uploads() {
  const { workspace } = useMe();
  const toast = useToast();
  const canManage = useCan('refinery.manage');
  const q = useApiQuery<UploadSummary[]>('/refinery/uploads', { refetchInterval: 5000 });
  const [del, setDel] = useState<UploadSummary | null>(null);
  const remove = useApiMutation((id: string) => api.del(`/refinery/uploads/${id}`), ['/refinery']);
  const [, setSp] = useSearchParams();
  return (
    <>
      <DataTable<UploadSummary>
        label="Uploaded databases"
        rows={q.data}
        loading={q.isPending}
        error={q.error}
        retry={() => q.refetch()}
        empty={<EmptyState title="No databases uploaded">Uploaded files are stored encrypted and deleted automatically.</EmptyState>}
        columns={[
          { key: 'name', header: 'File', render: (u) => <span className="font-medium">{u.fileName}</span> },
          { key: 'size', header: 'Size', align: 'right', render: (u) => fmtBytes(u.sizeBytes) },
          { key: 'sheets', header: 'Sheets', render: (u) => (u.sheets.length ? u.sheets.map((s) => `${s.name} (${s.rowCount.toLocaleString()})`).join(', ') : '—') },
          { key: 'status', header: 'Status', render: (u) => <StatusBadge tone={u.status === 'ready' ? 'success' : u.status === 'failed' ? 'error' : u.status === 'purged' ? 'neutral' : 'primary'}>{u.status === 'purged' ? 'Deleted' : u.status === 'inspecting' ? 'Reading' : u.status === 'ready' ? 'Ready' : 'Failed'}</StatusBadge> },
          { key: 'uploaded', header: 'Uploaded', render: (u) => fmtDateTime(u.createdAt, workspace.timezone) },
          { key: 'purge', header: 'Deleted automatically', render: (u) => (u.status === 'purged' ? '—' : fmtDateTime(u.purgeAfter, workspace.timezone)) },
          {
            key: 'actions',
            header: '',
            align: 'right',
            render: (u) =>
              canManage && u.status !== 'purged' ? (
                <div className="flex justify-end gap-1">
                  {u.status === 'ready' && (
                    <Button size="sm" onClick={() => setSp({ new: '1', upload: u.id })}>
                      Refine
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`Delete ${u.fileName}`} onClick={() => setDel(u)} />
                </div>
              ) : null,
          },
        ]}
      />
      <ConfirmDialog
        open={!!del}
        onClose={() => setDel(null)}
        title="Delete this uploaded file?"
        body={<p>The encrypted file and its key are destroyed and cannot be recovered. Finished jobs keep their results until you delete them.</p>}
        confirmLabel="Delete file"
        danger
        loading={remove.isPending}
        error={remove.error}
        onConfirm={() =>
          del &&
          remove.mutate(del.id, {
            onSuccess: () => {
              toast('File deleted');
              setDel(null);
            },
          })
        }
      />
    </>
  );
}

function ExportHistory() {
  const { workspace } = useMe();
  const q = useApiQuery<RefineryExport[]>('/refinery/exports', { refetchInterval: 5000 });
  return <ExportTable q={q} tz={workspace.timezone} showFile />;
}

// ───────── New refinement: upload, automatic analysis, one click ─────────

type Mapping = Record<string, Partial<Record<RefineryField, string>>>;

/** Qualification evidence a lead list needs; a file without these columns can be cleaned but yields no verified lead. */
const EVIDENCE: { label: string; fields: RefineryField[]; needs: 'any' | 'all' }[] = [
  { label: 'Person or business (record type)', fields: ['recordType', 'consumerCategory'], needs: 'any' },
  { label: 'Service requested', fields: ['serviceRequirement'], needs: 'all' },
  { label: 'Inquiry status or lead source', fields: ['inquiryStatus', 'leadSource'], needs: 'any' },
  { label: 'Contact permission, consent date and source', fields: ['contactPermission', 'consentTimestamp', 'consentSource'], needs: 'all' },
];

function NewRefinement() {
  const [sp, setSp] = useSearchParams();
  const uploadId = sp.get('upload');
  const meta = useApiQuery<Meta>('/refinery/meta');
  const upload = useApiQuery<Upload>(uploadId ? `/refinery/uploads/${uploadId}` : null, { refetchInterval: (q) => (q.state.data?.status === 'inspecting' ? 1500 : false) });
  const u = upload.data;
  return (
    <>
      <PageHeader
        title="Refine a database"
        description={u ? `${u.fileName} · ${fmtBytes(u.sizeBytes)}` : 'Upload a CSV or Excel database. Columns are recognized automatically; you only need to press Refine.'}
        actions={
          <Link to="/refinery" className="inline-flex h-8 items-center gap-1.5 rounded border border-line-strong px-3 text-sm font-medium hover:bg-subtle">
            Cancel
          </Link>
        }
      />
      <Stepper current={u?.status === 'ready' ? 2 : 1} />
      {!uploadId ? (
        <UploadStep limits={meta.data?.limits} onUploaded={(id) => setSp({ new: '1', upload: id })} />
      ) : !u ? (
        <Async q={upload}>{() => null}</Async>
      ) : u.status === 'inspecting' ? (
        <Panel title="Analyzing every column">
          <div className="flex flex-col gap-2 text-sm text-muted">
            <p>Reading every row of every worksheet to find the header row, recognize each column from its name and content, and measure how complete and consistent it is. Large files take a minute or two.</p>
            <Progress value={0.5} label="Analyzing the file" />
          </div>
        </Panel>
      ) : u.status !== 'ready' ? (
        <Panel title="This file cannot be used">
          <p className="text-sm text-error-fg">{u.error ?? 'The file was deleted.'}</p>
          <Button className="mt-3" onClick={() => setSp({ new: '1' })}>
            Upload another file
          </Button>
        </Panel>
      ) : meta.data ? (
        <Analysis upload={u} defaults={meta.data.defaults} />
      ) : (
        <Async q={meta}>{() => null}</Async>
      )}
    </>
  );
}

function Analysis({ upload, defaults }: { upload: Upload; defaults: RefineryRules }) {
  const navigate = useNavigate();
  const withRows = upload.sheets.filter((s) => s.rowCount > 0);
  const [sheets, setSheets] = useState<string[] | null>(null);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [rules, setRules] = useState<RefineryRules | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const chosen = sheets ?? withRows.map((s) => s.name);
  const effective: Mapping = mapping ?? Object.fromEntries(upload.sheets.map((s) => [s.name, s.autoMapping]));
  const r = rules ?? defaults;
  const start = useApiMutation((b: { uploadId: string; sheets?: string[]; mapping?: Mapping; rules?: RefineryRules }) => api.post<{ id: string }>('/refinery/jobs', b), ['/refinery']);
  // Only what the administrator changed is sent; everything else is the server's automatic choice.
  const refine = () =>
    start.mutate(
      { uploadId: upload.id, ...(sheets ? { sheets } : {}), ...(mapping ? { mapping: Object.fromEntries(chosen.map((s) => [s, mapping[s] ?? {}])) } : {}), ...(rules ? { rules } : {}) },
      { onSuccess: (j) => navigate(`/refinery/${j.id}`) },
    );
  const total = chosen.reduce((a, s) => a + (upload.sheets.find((x) => x.name === s)?.rowCount ?? 0), 0);
  const mapped = (f: RefineryField) => chosen.some((s) => effective[s]?.[f]);
  const missing = EVIDENCE.filter((e) => (e.needs === 'any' ? !e.fields.some(mapped) : !e.fields.every(mapped)));
  const contact = mapped('phone') || mapped('email');
  return (
    <div className="flex flex-col gap-4">
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <p className="text-sm">
              <span className="font-semibold num">{fmtNumber(total)}</span> rows in {chosen.length === 1 ? `sheet "${chosen[0]}"` : `${chosen.length} sheets`} ·{' '}
              <span className="num">{fmtNumber(chosen.reduce((a, s) => a + Object.keys(effective[s] ?? {}).length, 0))}</span> columns recognized
            </p>
            <p className="text-xs text-muted">
              Qualifying: individual consumers · {r.country} · {r.states.join(', ') || 'any state'} · {r.serviceCategories.length === Object.keys(REFINERY_SERVICES).length ? 'all ten technical services' : `${r.serviceCategories.length} services`} · up to {fmtNumber(r.limit)} leads
            </p>
          </div>
          <Button variant="primary" className="h-10 px-5 text-base" icon={<Sparkles className="size-4" />} loading={start.isPending} disabled={!chosen.length} onClick={refine}>
            Refine database
          </Button>
        </div>
        <FormError error={start.error} />
      </Panel>
      {(missing.length > 0 || !contact) && (
        <div role="note" className="flex gap-2 rounded border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning-fg">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div>
            <p className="font-medium">The database will be cleaned in full, but this file cannot prove any record is a sales-ready lead.</p>
            <p className="mt-0.5">
              Missing: {[...(!contact ? ['a phone or email column'] : []), ...missing.map((e) => e.label.toLowerCase())].join('; ')}. Nothing is assumed in their place, so the qualified list will contain only records that document every requirement.
            </p>
          </div>
        </div>
      )}
      {upload.sheets.map((s) =>
        chosen.includes(s.name) ? <ColumnTable key={s.name} sheet={s} mapping={effective[s.name] ?? {}} multi={upload.sheets.length > 1} /> : null,
      )}
      <section className="rounded-md border border-line bg-surface">
        <button type="button" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)} className="flex w-full items-center justify-between px-3 py-2.5 text-left text-sm font-medium hover:bg-subtle">
          <span>
            Advanced settings <span className="font-normal text-muted">· worksheets, column mapping, qualification rules</span>
          </span>
          <ChevronDown className={cx('size-4 text-muted transition-transform', advanced && 'rotate-180')} aria-hidden />
        </button>
        {advanced && (
          <div className="flex flex-col gap-4 border-t border-line p-3">
            {upload.sheets.length > 1 && (
              <fieldset>
                <legend className="mb-1.5 text-sm font-medium">Worksheets to include</legend>
                <div className="flex flex-wrap gap-x-6 gap-y-2">
                  {upload.sheets.map((s) => (
                    <Checkbox
                      key={s.name}
                      label={
                        <span>
                          {s.name} <span className="text-muted num">({fmtNumber(s.rowCount)} rows)</span>
                        </span>
                      }
                      checked={chosen.includes(s.name)}
                      disabled={s.rowCount === 0}
                      onChange={(on) => setSheets(on ? [...chosen, s.name] : chosen.filter((x) => x !== s.name))}
                    />
                  ))}
                </div>
              </fieldset>
            )}
            {chosen.map((name) => {
              const sheet = upload.sheets.find((s) => s.name === name)!;
              return <MappingEditor key={name} sheet={sheet} multi={upload.sheets.length > 1} value={effective[name] ?? {}} onChange={(m) => setMapping({ ...effective, [name]: m })} />;
            })}
            <RulesForm rules={r} onChange={setRules} />
            {(mapping || rules || sheets) && (
              <Button
                size="sm"
                className="self-start"
                onClick={() => {
                  setMapping(null);
                  setRules(null);
                  setSheets(null);
                }}
              >
                Restore automatic settings
              </Button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

const TYPE_LABEL: Record<ColumnProfile['type'], string> = { email: 'Emails', phone: 'Phone numbers', zip: 'ZIP codes', state: 'States', date: 'Dates', url: 'Websites', number: 'Numbers', text: 'Text', empty: 'Empty' };

/** What the analysis found in each column, and what it will be used for. */
function ColumnTable({ sheet, mapping, multi }: { sheet: SheetInfo; mapping: Partial<Record<RefineryField, string>>; multi: boolean }) {
  const usedAs = new Map(Object.entries(mapping).map(([f, h]) => [h, f as RefineryField]));
  return (
    <Panel title={multi ? `Columns in "${sheet.name}"` : 'Columns found'} bodyClass="p-0">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line bg-subtle/60 text-left text-xs text-muted">
              {['Column', 'Used as', 'Content', 'Filled', 'Formats', 'Notes'].map((h) => (
                <th key={h} scope="col" className={cx('px-3 py-2 font-medium', (h === 'Filled' || h === 'Formats') && 'text-right')}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.profile.map((c) => {
              const field = usedAs.get(c.header);
              const note = [c.combined, field && c.field === field ? null : c.note].filter(Boolean).join(' · ');
              return (
                <tr key={c.index} className={cx('border-b border-line last:border-0', !field && 'text-muted')}>
                  <td className="px-3 py-1.5 font-medium text-text">{c.header}</td>
                  <td className="px-3 py-1.5">
                    {field ? (
                      <span className="inline-flex items-center gap-1.5 text-text">
                        {REFINERY_FIELDS[field]}
                        {c.field === field && c.confidence === 'high' ? <Badge tone="success">Automatic</Badge> : <Badge tone="primary">Chosen</Badge>}
                      </span>
                    ) : c.sensitive ? (
                      <Badge tone="warning">Never used</Badge>
                    ) : (
                      'Not used'
                    )}
                  </td>
                  <td className="px-3 py-1.5">{TYPE_LABEL[c.type]}</td>
                  <td className="px-3 py-1.5 text-right num">{Math.round(c.fillRate * 100)}%</td>
                  <td className="px-3 py-1.5 text-right num" title={c.topFormats.join('   ')}>
                    {c.formats}
                  </td>
                  <td className="px-3 py-1.5 text-xs">{note}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sheet.ragged > 0 && <p className="border-t border-line px-3 py-2 text-xs text-muted">{fmtNumber(sheet.ragged)} rows have more cells than the header; the extra cells are ignored and the rows are flagged.</p>}
    </Panel>
  );
}

function MappingEditor({ sheet, multi, value, onChange }: { sheet: SheetInfo; multi: boolean; value: Partial<Record<RefineryField, string>>; onChange: (m: Partial<Record<RefineryField, string>>) => void }) {
  const suggestions = new Map(sheet.suggestions.map((s) => [s.field, s]));
  const options = [{ value: '', label: 'Not used' }, ...sheet.headers.filter((h) => !sheet.ignored.includes(h)).map((h) => ({ value: h, label: h }))];
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">Column mapping{multi ? ` · ${sheet.name}` : ''}</legend>
      <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2 xl:grid-cols-3">
        {(Object.entries(REFINERY_FIELDS) as [RefineryField, string][]).map(([field, label]) => {
          const s = suggestions.get(field);
          return (
            <div key={field} className="grid grid-cols-[9rem_1fr] items-center gap-2">
              <label htmlFor={`map-${sheet.name}-${field}`} className="truncate text-sm">
                {label}
              </label>
              <Select
                id={`map-${sheet.name}-${field}`}
                value={value[field] ?? ''}
                onChange={(e) => onChange({ ...value, [field]: e.target.value || undefined })}
                options={s && s.confidence === 'medium' && value[field] !== s.header ? [...options.slice(0, 1), { value: s.header, label: `${s.header} (suggested)` }, ...options.slice(1).filter((o) => o.value !== s.header)] : options}
              />
            </div>
          );
        })}
      </div>
      <p className="mt-1.5 text-xs text-muted">Columns are applied automatically only when both the header and the content agree. Suggestions marked here were not applied because the evidence was weaker or two columns fit equally well.</p>
    </fieldset>
  );
}

function UploadStep(
{ limits, onUploaded }: { limits?: Meta['limits']; onUploaded: (id: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [over, setOver] = useState(false);
  const maxBytes = limits?.maxUploadBytes ?? 300 * 1024 * 1024;
  const send = async (file: File) => {
    setError(null);
    if (!/\.(csv|xlsx)$/i.test(file.name)) return setError(new Error('Choose a .csv or .xlsx file.'));
    if (file.size > maxBytes) return setError(new Error(`The file is ${fmtBytes(file.size)}; the limit is ${fmtBytes(maxBytes)}.`));
    setProgress(0);
    try {
      const u = await uploadFile(file, setProgress);
      if (u.duplicate) toast('This file was already uploaded; using the earlier copy');
      onUploaded(u.id);
    } catch (e) {
      setError(e);
      setProgress(null);
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) void send(f);
  };
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
      <Panel title="Upload a database">
        <section
          aria-label="Drop a file here"
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
          className={cx('flex flex-col items-center justify-center gap-3 rounded-md border border-dashed px-6 py-12 text-center', over ? 'border-primary bg-primary-soft/40' : 'border-line-strong')}
        >
          <FileSpreadsheet className="size-6 text-muted" aria-hidden />
          <div>
            <p className="text-sm font-medium">Drop a CSV or Excel workbook here</p>
            <p className="text-xs text-muted">Up to {fmtBytes(maxBytes)} · every worksheet is read · the file is streamed, never loaded whole</p>
          </div>
          <input
            ref={input}
            type="file"
            accept=".csv,.xlsx"
            className="sr-only"
            aria-label="Choose a CSV or XLSX file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void send(f);
            }}
          />
          <Button variant="primary" icon={<UploadIcon className="size-3.5" />} disabled={progress !== null} onClick={() => input.current?.click()}>
            Choose file
          </Button>
          {progress !== null && (
            <div className="flex w-full max-w-sm flex-col gap-1">
              <Progress value={progress} label="Upload progress" />
              <span className="text-xs text-muted num">{progress < 1 ? `Uploading ${Math.round(progress * 100)}%` : 'Encrypting and checking the file…'}</span>
            </div>
          )}
          <FormError error={error} />
        </section>
      </Panel>
      <Panel title="How your data is handled">
        <ul className="flex flex-col gap-2.5 text-sm text-muted">
          <li className="flex gap-2">
            <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Stored encrypted with its own key. Deleting it destroys the key.
          </li>
          <li className="flex gap-2">
            <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Deleted automatically after {limits?.retentionDays ?? 14} days.
          </li>
          <li className="flex gap-2">
            <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            Never sent to AI services or enrichment providers. Records do not appear in application logs.
          </li>
          <li className="flex gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
            Columns such as age, date of birth, income or health are ignored and not stored.
          </li>
        </ul>
      </Panel>
    </div>
  );
}

const LIMITS = [100, 500, 1000, 2000];
const list = (v: string) =>
  v
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** The qualification rules. Changes apply to this run; "Save as default" makes them the automatic choice. */
function RulesForm({ rules, onChange }: { rules: RefineryRules; onChange: (r: RefineryRules) => void }) {
  const toast = useToast();
  const [statesText, setStatesText] = useState(rules.states.join(', '));
  const [citiesText, setCitiesText] = useState(rules.cities.join(', '));
  const [sourcesText, setSourcesText] = useState(rules.leadSources.join(', '));
  const custom = !LIMITS.includes(rules.limit);
  const merged = useMemo(() => refineryRules.safeParse(rules), [rules]);
  const save = useApiMutation((r: RefineryRules) => api.put('/refinery/rules', r), ['/refinery/meta']);
  const err = merged.success ? null : merged.error.issues[0];
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Who qualifies" className="shadow-none">
          <div className="flex flex-col gap-3">
            <Field label="Record type">
              <Input value="Individual consumers only" readOnly disabled />
            </Field>
            <div className="grid grid-cols-[6rem_1fr] gap-3">
              <Field label="Country">
                <Input value={rules.country} maxLength={2} onChange={(e) => onChange({ ...rules, country: e.target.value.toUpperCase() })} />
              </Field>
              <Field label="States" hint="Two-letter codes, comma separated. Empty means any state.">
                <Input value={statesText} onChange={(e) => {
                    setStatesText(e.target.value);
                    onChange({ ...rules, states: list(e.target.value).map((x) => x.toUpperCase()) });
                  }} />
              </Field>
            </div>
            <Field label="Cities" hint="Optional. Comma separated.">
              <Input value={citiesText} onChange={(e) => {
                  setCitiesText(e.target.value);
                  onChange({ ...rules, cities: list(e.target.value) });
                }} />
            </Field>
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Services</legend>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                {Object.entries(REFINERY_SERVICES).map(([k, label]) => (
                  <Checkbox
                    key={k}
                    label={label}
                    checked={rules.serviceCategories.includes(k as never)}
                    onChange={(on) => onChange({ ...rules, serviceCategories: on ? [...rules.serviceCategories, k as never] : rules.serviceCategories.filter((s) => s !== k) })}
                  />
                ))}
              </div>
            </fieldset>
          </div>
        </Panel>
        <Panel title="Inquiry and selection" className="shadow-none">
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Inquiries from">
                <Input type="date" value={rules.inquiryFrom ?? ''} onChange={(e) => onChange({ ...rules, inquiryFrom: e.target.value || null })} />
              </Field>
              <Field label="Inquiries to">
                <Input type="date" value={rules.inquiryTo ?? ''} onChange={(e) => onChange({ ...rules, inquiryTo: e.target.value || null })} />
              </Field>
            </div>
            <Field label="Lead sources" hint="Optional. Keeps records whose source contains one of these words.">
              <Input value={sourcesText} onChange={(e) => {
                  setSourcesText(e.target.value);
                  onChange({ ...rules, leadSources: list(e.target.value) });
                }} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Recent inquiry window (days)">
                <Input type="number" min={1} max={730} value={rules.recentDays} onChange={(e) => onChange({ ...rules, recentDays: Number(e.target.value) })} />
              </Field>
              <Field label="Minimum score" hint={rules.minScore < REFINERY_SCORING.bands.qualified ? 'Below the Qualified band: records will need further review before contact.' : `Qualified is ${REFINERY_SCORING.bands.qualified}+, High intent ${REFINERY_SCORING.bands.highIntent}+.`}>
                <Input type="number" min={0} max={100} value={rules.minScore} onChange={(e) => onChange({ ...rules, minScore: Number(e.target.value) })} />
              </Field>
            </div>
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium">Maximum leads</legend>
              <div className="flex flex-wrap items-center gap-1.5">
                {LIMITS.map((n) => (
                  <Button key={n} size="sm" variant={rules.limit === n ? 'primary' : 'secondary'} aria-pressed={rules.limit === n} onClick={() => onChange({ ...rules, limit: n })}>
                    {n.toLocaleString()}
                  </Button>
                ))}
                <Input aria-label="Custom maximum" type="number" min={1} max={10000} className="w-28" value={custom ? rules.limit : ''} placeholder="Custom" onChange={(e) => onChange({ ...rules, limit: Number(e.target.value) || 1 })} />
              </div>
              <p className="mt-1.5 text-xs text-muted">This is a ceiling. If fewer records qualify, you get fewer; the list is never filled with weaker records.</p>
            </fieldset>
          </div>
        </Panel>
      </div>
      {err && <p className="text-sm text-error-fg">{err.path.join('.')}: {err.message}</p>}
      <Button
        size="sm"
        className="self-start"
        disabled={!merged.success}
        loading={save.isPending}
        onClick={() => merged.success && save.mutate(merged.data, { onSuccess: () => toast('Saved as the default rules'), onError: (e: ApiError) => toast(e.message, 'error') })}
      >
        Save rules as default
      </Button>
    </div>
  );
}

