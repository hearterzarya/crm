import { Download } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { DateRangePicker, useDateRange } from '../components/DateRange';
import { Async, EmptyState, PageHeader, Panel, Select, cx } from '../components/ui';
import { qs, useApiQuery } from '../lib/api';
import { useCan } from '../lib/session';

type Report = { key: string; title: string };
type Table = { title: string; subtitle?: string; columns: { key: string; label: string }[]; rows: Record<string, unknown>[] };
type Source = { id: string; name: string };
type Campaign = { id: string; name: string };

const cell = (v: unknown) => (v == null || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v));
const isNumeric = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^[−-]?\$?[\d,.]+%?$/.test(v));

export function ReportsPage() {
  const [sp, setSp] = useSearchParams();
  const range = useDateRange('30d');
  const canExport = useCan('reports.export');
  const canSeeSources = useCan('campaigns.view');
  const reports = useApiQuery<Report[]>('/reports');
  const key = sp.get('report') ?? reports.data?.[0]?.key ?? '';
  const sourceId = sp.get('sourceId') ?? '';
  const campaignId = sp.get('campaignId') ?? '';
  const filterable = key === 'acquisition';
  const params = { from: range.from, to: range.to, ...(filterable ? { sourceId, campaignId } : {}) };
  const report = useApiQuery<Table>(key ? `/reports/${key}${qs(params)}` : null);
  const sources = useApiQuery<Source[]>(filterable && canSeeSources ? '/sources' : null).data ?? [];
  const campaigns = useApiQuery<Campaign[]>(filterable && canSeeSources ? '/campaigns' : null).data ?? [];
  const set = (k: string, v: string) =>
    setSp(
      (prev) => {
        const next = new URLSearchParams(prev);
        v ? next.set(k, v) : next.delete(k);
        return next;
      },
      { replace: true },
    );
  return (
    <>
      <PageHeader title="Reports and analytics" description="Every figure comes from recorded data in the selected period. Missing inputs show as Not available rather than an estimate." />
      <div className="grid gap-4 lg:grid-cols-[14rem_1fr]">
        <nav aria-label="Reports">
          <Async q={reports} rows={8}>
            {(list) => (
              <ul className="flex flex-col gap-0.5">
                {list.map((r) => (
                  <li key={r.key}>
                    <button
                      type="button"
                      aria-current={r.key === key ? 'page' : undefined}
                      onClick={() => set('report', r.key)}
                      className={cx('w-full rounded px-2.5 py-1.5 text-left text-sm', r.key === key ? 'bg-primary-soft font-medium text-primary' : 'text-muted hover:bg-subtle hover:text-text')}
                    >
                      {r.title}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Async>
        </nav>
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <DateRangePicker range={range} />
            {filterable && canSeeSources && (
              <>
                <Select aria-label="Source" value={sourceId} onChange={(e) => set('sourceId', e.target.value)} placeholder="All sources" options={sources.map((s) => ({ value: s.id, label: s.name }))} className="w-44" />
                <Select aria-label="Campaign" value={campaignId} onChange={(e) => set('campaignId', e.target.value)} placeholder="All campaigns" options={campaigns.map((c) => ({ value: c.id, label: c.name }))} className="w-44" />
              </>
            )}
          </div>
          {key && (
            <Panel
              title={
                <div>
                  <h2 className="text-sm">{report.data?.title ?? 'Report'}</h2>
                  {report.data?.subtitle && <p className="text-xs text-muted">{report.data.subtitle}</p>}
                </div>
              }
              actions={
                canExport &&
                (['csv', 'xlsx', 'pdf'] as const).map((f) => (
                  <a key={f} href={`/api/v1/reports/${key}${qs({ ...params, format: f })}`} className="inline-flex h-7 items-center gap-1 rounded border border-line-strong px-2 text-xs font-medium hover:bg-subtle" download>
                    <Download className="size-3.5" aria-hidden />
                    {f.toUpperCase()}
                  </a>
                ))
              }
              bodyClass="p-0"
            >
              <Async q={report}>
                {(t) =>
                  t.rows.length === 0 ? (
                    <EmptyState title="No data in this period" />
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-line text-left text-xs text-muted">
                            {t.columns.map((c) => (
                              <th key={c.key} scope="col" className="px-3 py-2 font-medium whitespace-nowrap">
                                {c.label}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line">
                          {t.rows.map((r, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: report rows have no identity of their own and are never reordered client-side.
                            <tr key={i}>
                              {t.columns.map((c, j) => (
                                <td key={c.key} className={cx('px-3 py-1.5 align-top', isNumeric(r[c.key]) && j > 0 && 'text-right num', j === 0 && 'font-medium', c.key === 'definition' && 'max-w-md text-xs text-muted')}>
                                  {cell(r[c.key])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                }
              </Async>
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}
