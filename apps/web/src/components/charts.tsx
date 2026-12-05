import type { ReactNode } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { cx, EmptyState } from './ui';

type Point = { day: string; value: number };

/** Daily series. Values are already bucketed by the API in the business time zone. */
export function TrendChart({ data, format, label, height = 200 }: { data: Point[] | null; format: (v: number) => string; label: string; height?: number }) {
  if (!data) return <EmptyState title="Not available">You do not have access to this metric.</EmptyState>;
  if (data.every((d) => d.value === 0)) return <EmptyState title="No activity in this period" />;
  const total = data.reduce((s, d) => s + d.value, 0);
  return (
    <figure aria-label={`${label}: ${format(total)} total over ${data.length} days`}>
      <ResponsiveContainer width="100%" height={height}>
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border)" vertical={false} />
          <XAxis dataKey="day" tickFormatter={(d: string) => d.slice(5)} tick={{ fill: 'var(--muted)', fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={24} />
          <YAxis tickFormatter={(v: number) => format(v)} tick={{ fill: 'var(--muted)', fontSize: 11 }} axisLine={false} tickLine={false} width={64} />
          <Tooltip
            formatter={(v) => [format(Number(v)), label]}
            contentStyle={{ background: 'var(--elevated)', border: '1px solid var(--border)', borderRadius: 4, fontSize: 12, color: 'var(--text)' }}
            labelStyle={{ color: 'var(--muted)' }}
          />
          <Area type="monotone" dataKey="value" stroke="var(--primary)" strokeWidth={1.5} fill="var(--primary-soft)" isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
      <table className="sr-only">
        <caption>{label} by day</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.day}>
              <th scope="row">{d.day}</th>
              <td>{format(d.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** Ranked horizontal bars: readable, accessible and needs only one accent colour. */
export function BarList({ items, format = (v) => v.toLocaleString(), empty = 'No data in this period' }: { items: { label: ReactNode; value: number; key: string; tone?: 'error' | 'success' }[]; format?: (v: number) => string; empty?: string }) {
  if (!items.length || items.every((i) => i.value === 0)) return <EmptyState title={empty} />;
  const max = Math.max(...items.map((i) => i.value));
  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((i) => (
        <li key={i.key} className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3 text-sm">
          <span className="truncate text-muted">{i.label}</span>
          <span className="h-2 rounded-sm bg-subtle" aria-hidden>
            <span className={cx('block h-full rounded-sm', i.tone === 'error' ? 'bg-error' : i.tone === 'success' ? 'bg-success' : 'bg-primary')} style={{ width: `${max ? (i.value / max) * 100 : 0}%` }} />
          </span>
          <span className="text-right num">{format(i.value)}</span>
        </li>
      ))}
    </ul>
  );
}

export function Metric({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'warning' | 'error' }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 bg-surface px-3 py-2.5">
      <span className="truncate text-xs text-muted">{label}</span>
      <span className={cx('truncate text-xl font-semibold tracking-tight num', tone === 'warning' && 'text-warning-fg', tone === 'error' && 'text-error-fg')}>{value}</span>
      {hint && <span className="truncate text-2xs text-muted">{hint}</span>}
    </div>
  );
}

/** A hairline grid of metrics: one bordered block instead of a field of floating cards. */
export const MetricGrid = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cx('grid gap-px overflow-hidden rounded-md border border-line bg-line', className)}>{children}</div>
);
