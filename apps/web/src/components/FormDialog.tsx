import { parseMoney } from '@everthere/shared';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, useApiMutation } from '../lib/api';
import { fromLocalInput, toLocalInput } from '../lib/format';
import { useMe } from '../lib/session';
import { AgentSelect, CustomerPicker } from './domain';
import { Button, Checkbox, cx, Dialog, Field, FormError, Input, Select, Textarea } from './ui';

export type FieldSpec = {
  name: string;
  label: string;
  type?: 'text' | 'textarea' | 'select' | 'number' | 'money' | 'datetime' | 'date' | 'checkbox' | 'agent' | 'customer' | 'email' | 'password' | 'url';
  options?: { value: string; label: string }[];
  placeholder?: string;
  required?: boolean;
  hint?: ReactNode;
  wide?: boolean;
  /** Hide the field unless this returns true for the current values. */
  when?: (v: Values) => boolean;
};
export type Values = Record<string, string | boolean>;

/**
 * Declarative form in a dialog. Values are strings in the form; `money` becomes integer cents,
 * `datetime` is entered in the business time zone and sent as a UTC instant, empty strings are omitted.
 */
export function FormDialog<R>({
  open,
  onClose,
  title,
  description,
  fields,
  initial,
  submit,
  submitLabel = 'Save',
  invalidates,
  onDone,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  fields: FieldSpec[];
  initial?: Values;
  submit: (body: Record<string, unknown>) => Promise<R>;
  submitLabel?: string;
  invalidates: string[];
  onDone?: (r: R) => void;
  children?: ReactNode;
}) {
  const { workspace } = useMe();
  const blank = () => Object.fromEntries(fields.map((f) => [f.name, initial?.[f.name] ?? (f.type === 'checkbox' ? false : '')]));
  const [v, setV] = useState<Values>(blank);
  const [localError, setLocalError] = useState<ApiError | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the dialog opens, not whenever the parent re-renders with new field arrays.
  useEffect(() => {
    if (open) {
      setV(blank());
      setLocalError(null);
    }
  }, [open]);
  const m = useApiMutation((body: Record<string, unknown>) => submit(body), invalidates);
  const error = localError ?? m.error;
  const visible = fields.filter((f) => !f.when || f.when(v));
  // Field errors show under their field; anything else (or errors for hidden fields) shows in the summary.
  const unmapped = error && (!error.details.fields || error.details.fields.some((fe) => !visible.some((f) => f.name === fe.path)));

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    const fieldErrors: { path: string; message: string }[] = [];
    for (const f of visible) {
      const raw = v[f.name];
      if (f.type === 'checkbox') {
        body[f.name] = raw;
        continue;
      }
      const s = String(raw ?? '').trim();
      if (!s) {
        if (f.required) fieldErrors.push({ path: f.name, message: 'Required' });
        continue;
      }
      if (f.type === 'money') {
        const minor = parseMoney(s);
        if (minor === null) fieldErrors.push({ path: f.name, message: 'Enter an amount like 149.00' });
        else body[f.name] = minor;
      } else if (f.type === 'number') body[f.name] = Number(s);
      else if (f.type === 'datetime') {
        const at = fromLocalInput(s, workspace.timezone);
        if (!at) fieldErrors.push({ path: f.name, message: 'That time does not exist in this time zone (daylight saving change)' });
        else body[f.name] = at.toISOString();
      } else body[f.name] = s;
    }
    if (fieldErrors.length) {
      setLocalError(new ApiError(422, 'validation_failed', 'Some fields need attention', { fields: fieldErrors }));
      return;
    }
    setLocalError(null);
    m.mutate(body, {
      onSuccess: (r) => {
        onDone?.(r);
        onClose();
      },
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      wide={fields.length > 6}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={`form-${title}`} variant="primary" loading={m.isPending}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={`form-${title}`} onSubmit={onSubmit} noValidate className={cx('grid gap-3', fields.length > 6 && 'sm:grid-cols-2')}>
        {visible.map((f) => {
          const set = (val: string | boolean) => setV((x) => ({ ...x, [f.name]: val }));
          const val = v[f.name];
          if (f.type === 'checkbox')
            return (
              <div key={f.name} className={cx('flex items-center', f.wide && 'sm:col-span-2')}>
                <Checkbox label={f.label} checked={!!val} onChange={set} />
              </div>
            );
          const control =
            f.type === 'textarea' ? (
              <Textarea value={String(val)} onChange={(e) => set(e.target.value)} placeholder={f.placeholder} />
            ) : f.type === 'select' ? (
              <Select value={String(val)} onChange={(e) => set(e.target.value)} options={f.options ?? []} placeholder={f.required ? undefined : (f.placeholder ?? '—')} />
            ) : f.type === 'customer' ? (
              <CustomerPicker value={String(val)} onChange={set} />
            ) : f.type === 'agent' ? (
              <AgentSelect value={String(val)} onChange={set} placeholder={f.placeholder ?? 'Unassigned'} />
            ) : (
              <Input
                type={f.type === 'datetime' ? 'datetime-local' : f.type === 'money' ? 'text' : (f.type ?? 'text')}
                inputMode={f.type === 'money' ? 'decimal' : undefined}
                value={String(val)}
                onChange={(e) => set(e.target.value)}
                placeholder={f.placeholder ?? (f.type === 'money' ? '0.00' : undefined)}
                autoComplete="off"
              />
            );
          return (
            <Field key={f.name} label={f.type === 'datetime' ? `${f.label} (${workspace.timezone})` : f.label} required={f.required} hint={f.hint} error={error?.fieldError(f.name)} className={cx(f.wide && 'sm:col-span-2')}>
              {control}
            </Field>
          );
        })}
        {children && <div className="sm:col-span-2">{children}</div>}
        <div className="sm:col-span-2">
          <FormError error={unmapped ? error : null} />
        </div>
      </form>
    </Dialog>
  );
}

export const nowLocal = (tz: string) => toLocalInput(new Date(), tz);
