import { useSearchParams } from 'react-router';
import { PRESETS, rangeFor, type Preset, type Range } from '../lib/format';
import { useMe } from '../lib/session';
import { Input, Select } from './ui';

/** Global date filter: whole days in the business time zone, kept in the URL so every widget reads the same range. */
export function useDateRange(defaultPreset: Preset = '30d'): Range & { preset: Preset; set: (p: Preset, custom?: { fromDay: string; toDay: string }) => void } {
  const { workspace } = useMe();
  const [sp, setSp] = useSearchParams();
  const preset = (sp.get('range') as Preset) || defaultPreset;
  const custom = preset === 'custom' && sp.get('fromDay') && sp.get('toDay') ? { fromDay: sp.get('fromDay')!, toDay: sp.get('toDay')! } : undefined;
  const range = rangeFor(preset === 'custom' && !custom ? defaultPreset : preset, workspace.timezone, custom);
  const set = (p: Preset, c?: { fromDay: string; toDay: string }) =>
    setSp(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('range', p);
        if (p === 'custom') {
          const v = c ?? { fromDay: range.fromDay, toDay: range.toDay };
          next.set('fromDay', v.fromDay);
          next.set('toDay', v.toDay);
        } else {
          next.delete('fromDay');
          next.delete('toDay');
        }
        next.delete('page');
        return next;
      },
      { replace: true },
    );
  return { ...range, preset, set };
}

export function DateRangePicker({ range }: { range: ReturnType<typeof useDateRange> }) {
  const { workspace } = useMe();
  return (
    <fieldset className="flex min-w-0 flex-wrap items-center gap-2" aria-label="Date range">
      <Select aria-label="Date range" value={range.preset} onChange={(e) => range.set(e.target.value as Preset)} options={PRESETS.map((p) => ({ value: p.key, label: p.label }))} className="w-36" />
      {range.preset === 'custom' && (
        <>
          <Input type="date" aria-label="From" value={range.fromDay} max={range.toDay} onChange={(e) => e.target.value && range.set('custom', { fromDay: e.target.value, toDay: range.toDay })} className="w-36" />
          <span className="text-muted">–</span>
          <Input type="date" aria-label="To" value={range.toDay} min={range.fromDay} onChange={(e) => e.target.value && range.set('custom', { fromDay: range.fromDay, toDay: e.target.value })} className="w-36" />
        </>
      )}
      <span className="text-xs text-muted">{workspace.timezone.replace('_', ' ')}</span>
    </fieldset>
  );
}
