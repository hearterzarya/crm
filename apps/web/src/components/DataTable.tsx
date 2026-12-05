import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Columns3 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { Button, Checkbox, cx, EmptyState, ErrorState, IconButton, Loading } from './ui';

export type Column<T> = {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  /** Server sort key; omit for unsortable columns. */
  sort?: string;
  align?: 'right';
  /** Hidden until the user turns it on. */
  optional?: boolean;
  className?: string;
};

/** List state (page, sort, filters) lives in the URL so views can be bookmarked and shared. */
export function useListState(defaults: Record<string, string> = {}) {
  const [sp, setSp] = useSearchParams();
  const get = (k: string) => sp.get(k) ?? defaults[k] ?? '';
  const set = (patch: Record<string, string | null>, resetPage = true) =>
    setSp(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
        if (resetPage && !('page' in patch)) next.delete('page');
        return next;
      },
      { replace: true },
    );
  const params = Object.fromEntries([...Object.entries(defaults), ...sp.entries()]);
  return { get, set, params, page: Number(get('page') || 1) };
}

export function DataTable<T extends { id: string }>({
  columns,
  rows,
  total,
  page,
  pageSize = 25,
  sort,
  dir,
  onSort,
  onPage,
  onRowClick,
  selectable,
  selected,
  onSelect,
  loading,
  error,
  retry,
  empty,
  storageKey,
  label,
}: {
  columns: Column<T>[];
  rows: T[] | undefined;
  total?: number;
  page?: number;
  pageSize?: number;
  sort?: string;
  dir?: 'asc' | 'desc';
  onSort?: (sort: string, dir: 'asc' | 'desc') => void;
  onPage?: (page: number) => void;
  onRowClick?: (row: T) => void;
  selectable?: boolean;
  selected?: Set<string>;
  onSelect?: (ids: Set<string>) => void;
  loading?: boolean;
  error?: unknown;
  retry?: () => void;
  empty: ReactNode;
  storageKey?: string;
  label: string;
}) {
  const [visible, setVisible] = useState<Set<string>>(() => {
    const saved = storageKey ? localStorage.getItem(`cols:${storageKey}`) : null;
    return new Set(saved ? (JSON.parse(saved) as string[]) : columns.filter((c) => !c.optional).map((c) => c.key));
  });
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);
  const toggleCol = (key: string, on: boolean) => {
    const next = new Set(visible);
    on ? next.add(key) : next.delete(key);
    setVisible(next);
    if (storageKey) localStorage.setItem(`cols:${storageKey}`, JSON.stringify([...next]));
  };
  const cols = columns.filter((c) => visible.has(c.key));
  const pages = total !== undefined ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const allIds = rows?.map((r) => r.id) ?? [];
  const allSelected = !!selected && allIds.length > 0 && allIds.every((id) => selected.has(id));

  return (
    <div className="rounded-md border border-line bg-surface">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm" aria-label={label} aria-busy={loading || undefined}>
          <thead>
            <tr className="border-b border-line bg-subtle/60 text-left text-xs text-muted">
              {selectable && (
                <th scope="col" className="w-9 px-3 py-2">
                  <input type="checkbox" aria-label="Select all on this page" className="size-4 accent-[var(--primary)]" checked={allSelected} onChange={(e) => onSelect?.(new Set(e.target.checked ? allIds : []))} />
                </th>
              )}
              {cols.map((c) => {
                const active = c.sort && sort === c.sort;
                return (
                  <th key={c.key} scope="col" aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined} className={cx('px-3 py-2 font-medium whitespace-nowrap', c.align === 'right' && 'text-right')}>
                    {c.sort && onSort ? (
                      <button type="button" className="inline-flex items-center gap-1 hover:text-text" onClick={() => onSort(c.sort!, active && dir === 'desc' ? 'asc' : 'desc')}>
                        {c.header}
                        {active && (dir === 'asc' ? <ArrowUp className="size-3" aria-hidden /> : <ArrowDown className="size-3" aria-hidden />)}
                      </button>
                    ) : (
                      c.header
                    )}
                  </th>
                );
              })}
              <th scope="col" className="w-9 px-1 text-right">
                <div ref={menuRef} className="relative">
                  <IconButton label="Choose columns" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
                    <Columns3 className="size-4" />
                  </IconButton>
                  {menu && (
                    <div className="absolute right-0 z-20 mt-1 flex w-48 flex-col gap-1.5 rounded border border-line bg-elevated p-2 text-left font-normal text-text shadow-lg">
                      {columns.map((c) => (
                        <Checkbox key={c.key} label={c.header} checked={visible.has(c.key)} onChange={(on) => toggleCol(c.key, on)} />
                      ))}
                    </div>
                  )}
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((r) => (
              <tr
                key={r.id}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                onKeyDown={onRowClick ? (e) => e.key === 'Enter' && e.target === e.currentTarget && onRowClick(r) : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                className={cx('border-b border-line last:border-0', onRowClick && 'cursor-pointer hover:bg-subtle/70 focus-visible:bg-subtle', selected?.has(r.id) && 'bg-primary-soft/50')}
              >
                {selectable && (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: only keeps a checkbox click from opening the row; the checkbox itself is keyboard-operable.
                  <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label="Select row"
                      className="size-4 accent-[var(--primary)]"
                      checked={selected?.has(r.id) ?? false}
                      onChange={(e) => {
                        const next = new Set(selected);
                        e.target.checked ? next.add(r.id) : next.delete(r.id);
                        onSelect?.(next);
                      }}
                    />
                  </td>
                )}
                {cols.map((c) => (
                  <td key={c.key} className={cx('px-3 py-2 align-middle', c.align === 'right' && 'text-right num', c.className)}>
                    {c.render(r)}
                  </td>
                ))}
                <td />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error ? <ErrorState error={error} retry={retry} /> : loading && !rows ? <Loading /> : rows && rows.length === 0 ? empty : null}
      {onPage && total !== undefined && total > 0 && (
        <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-xs text-muted">
          <span className="num">
            {((page ?? 1) - 1) * pageSize + 1}–{Math.min((page ?? 1) * pageSize, total)} of {total.toLocaleString()}
          </span>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" disabled={(page ?? 1) <= 1} onClick={() => onPage((page ?? 1) - 1)} icon={<ChevronLeft className="size-3.5" />} aria-label="Previous page" />
            <span className="num">
              {page} / {pages}
            </span>
            <Button size="sm" variant="ghost" disabled={(page ?? 1) >= pages} onClick={() => onPage((page ?? 1) + 1)} icon={<ChevronRight className="size-3.5" />} aria-label="Next page" />
          </div>
        </div>
      )}
    </div>
  );
}

export const NoResults = ({ filtered, children }: { filtered: boolean; children: ReactNode }) =>
  filtered ? <EmptyState title="No matching records">Try removing a filter or widening the date range.</EmptyState> : children;
