import { AlertTriangle, Inbox, Loader2, X } from 'lucide-react';
import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { ApiError } from '../lib/api';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

// ─── Buttons ───
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-primary text-on-primary hover:bg-primary-hover border-transparent',
  secondary: 'bg-surface text-text border-line-strong hover:bg-subtle',
  ghost: 'bg-transparent text-text border-transparent hover:bg-subtle',
  danger: 'bg-error text-white border-transparent hover:opacity-90',
};

export function Button({ variant = 'secondary', size = 'md', loading, icon, children, className, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md'; loading?: boolean; icon?: ReactNode }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded border font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-7 px-2 text-xs' : 'h-8 px-3 text-sm',
        VARIANTS[variant],
        className,
      )}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

export function IconButton({ label, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button type="button" aria-label={label} title={label} {...rest} className={cx('inline-flex size-8 items-center justify-center rounded text-muted hover:bg-subtle hover:text-text disabled:opacity-40', className)}>
      {children}
    </button>
  );
}

// ─── Form controls ───
const control = 'rounded border border-line-strong bg-surface px-2.5 text-sm text-text placeholder:text-muted/80 focus:border-primary focus:outline-none focus-visible:outline-2 disabled:bg-subtle disabled:text-muted aria-[invalid=true]:border-error';

/** Controls fill their container unless the caller sets a width, e.g. a fixed-width filter. */
const width = (className?: string) => (className && /(^|\s)(w-|min-w-|flex-1)/.test(className) ? '' : 'w-full');

export const Input = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(control, width(className), 'h-8', className)} />;
export const Textarea = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea rows={3} {...p} className={cx(control, width(className), 'py-1.5', className)} />;
export function Select({ options, placeholder, className, ...p }: SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string; label: string }[]; placeholder?: string }) {
  return (
    <select {...p} className={cx(control, width(className), 'h-8 pr-7', className)}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Label + control + hint/error, wired with ids so screen readers announce the error with the field. */
export function Field({ label, hint, error, required, children, className }: { label: string; hint?: ReactNode; error?: string; required?: boolean; children: ReactElement<{ id?: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string }>; className?: string }) {
  const id = useId();
  const describedBy = error ? `${id}-err` : hint ? `${id}-hint` : undefined;
  const child = cloneElement(children, { id, 'aria-invalid': !!error || undefined, 'aria-describedby': describedBy });
  return (
    <div className={cx('flex flex-col gap-1', className)}>
      <label htmlFor={id} className="text-xs font-medium text-text">
        {label}
        {required && <span className="text-error-fg"> *</span>}
      </label>
      {child}
      {error ? (
        <p id={`${id}-err`} className="text-xs text-error-fg">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Checkbox({ label, checked, onChange, disabled }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="inline-flex items-center gap-2 text-sm">
      <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

// ─── Status ───
export type Tone = 'neutral' | 'primary' | 'success' | 'warning' | 'error';
const TONES: Record<Tone, string> = {
  neutral: 'bg-subtle text-muted border-line',
  primary: 'bg-primary-soft text-primary border-transparent',
  success: 'bg-success-soft text-success-fg border-transparent',
  warning: 'bg-warning-soft text-warning-fg border-transparent',
  error: 'bg-error-soft text-error-fg border-transparent',
};
const DOTS: Record<Tone, string> = { neutral: 'bg-muted', primary: 'bg-primary', success: 'bg-success', warning: 'bg-warning', error: 'bg-error' };

export const Badge = ({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) => (
  <span className={cx('inline-flex h-5 items-center gap-1 rounded-sm border px-1.5 text-2xs font-medium whitespace-nowrap', TONES[tone], className)}>{children}</span>
);
export const Dot = ({ tone = 'neutral' }: { tone?: Tone }) => <span aria-hidden className={cx('inline-block size-1.5 shrink-0 rounded-full', DOTS[tone])} />;
export const StatusBadge = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <Badge tone={tone}>
    <Dot tone={tone} />
    {children}
  </Badge>
);

// ─── Layout pieces ───
export const Panel = ({ title, actions, children, className, bodyClass }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) => (
  <section className={cx('rounded-md border border-line bg-surface', className)}>
    {(title || actions) && (
      <header className="flex min-h-10 items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        {typeof title === 'string' ? <h2 className="text-sm">{title}</h2> : title}
        <div className="flex items-center gap-1.5">{actions}</div>
      </header>
    )}
    <div className={bodyClass ?? 'p-3'}>{children}</div>
  </section>
);

export const PageHeader = ({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) => (
  <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
    <div className="min-w-0">
      <h1>{title}</h1>
      {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
    </div>
    {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
  </div>
);

export const Skeleton = ({ className }: { className?: string }) => <div aria-hidden className={cx('animate-pulse rounded bg-subtle', className)} />;
export const Loading = ({ rows = 5 }: { rows?: number }) => (
  <div role="status" aria-label="Loading" className="flex flex-col gap-2 p-3">
    {Array.from({ length: rows }, (_, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows with no identity.
      <Skeleton key={i} className="h-6" />
    ))}
  </div>
);

export const EmptyState = ({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) => (
  <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
    <div className="text-muted">{icon ?? <Inbox className="size-5" aria-hidden />}</div>
    <p className="text-sm font-medium">{title}</p>
    {children && <p className="max-w-md text-sm text-muted">{children}</p>}
    {action}
  </div>
);

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const e = error instanceof ApiError ? error : null;
  return (
    <div role="alert" className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <AlertTriangle className="size-5 text-error" aria-hidden />
      <p className="text-sm font-medium">{e?.status === 403 ? 'You do not have access to this' : 'This could not be loaded'}</p>
      <p className="max-w-md text-sm text-muted">{e?.message ?? 'Check your connection and try again.'}</p>
      {e?.requestId && <p className="text-2xs text-muted num">Reference {e.requestId}</p>}
      {retry && e?.status !== 403 && (
        <Button size="sm" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** Renders loading / error / content for a query result. */
export function Async<T>({ q, children, rows }: { q: { data: T | undefined; error: unknown; isPending: boolean; refetch: () => unknown }; children: (data: T) => ReactNode; rows?: number }) {
  if (q.error) return <ErrorState error={q.error} retry={() => q.refetch()} />;
  if (q.isPending || q.data === undefined) return <Loading rows={rows} />;
  return <>{children(q.data)}</>;
}

export const FormError = ({ error }: { error: unknown }) => {
  if (!error) return null;
  const e = error instanceof ApiError ? error : null;
  const reasons = e?.details.reasons;
  return (
    <div role="alert" className="rounded border border-error/40 bg-error-soft px-3 py-2 text-sm text-error-fg">
      {e?.message ?? 'Something went wrong'}
      {reasons && reasons.length > 1 && (
        <ul className="mt-1 list-disc pl-4">
          {reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
};

// ─── Dialog & drawer (native <dialog>: focus trap, Esc and inert background for free) ───
function useModal(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const onCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    d.addEventListener('cancel', onCancel);
    return () => d.removeEventListener('cancel', onCancel);
  }, [onClose]);
  return ref;
}

export function Dialog({ open, onClose, title, description, children, footer, wide }: { open: boolean; onClose: () => void; title: string; description?: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useModal(open, onClose);
  const id = useId();
  return (
    <dialog ref={ref} aria-labelledby={id} className={cx('m-auto w-[calc(100%-2rem)] rounded-md border border-line bg-elevated p-0 text-text shadow-xl', wide ? 'max-w-3xl' : 'max-w-lg')}>
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
            <div>
              <h2 id={id}>{title}</h2>
              {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
            </div>
            <IconButton label="Close" onClick={onClose}>
              <X className="size-4" />
            </IconButton>
          </header>
          <div className="overflow-y-auto px-4 py-3">{children}</div>
          {footer && <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}

export function Drawer({ open, onClose, title, children, actions }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; actions?: ReactNode }) {
  const ref = useModal(open, onClose);
  const id = useId();
  return (
    <dialog ref={ref} aria-labelledby={id} className="m-0 ml-auto h-dvh max-h-dvh w-full max-w-xl border-l border-line bg-elevated p-0 text-text shadow-xl">
      {open && (
        <div className="flex h-full flex-col">
          <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <div id={id} className="min-w-0 font-semibold">
              {title}
            </div>
            <div className="flex items-center gap-1">
              {actions}
              <IconButton label="Close" onClick={onClose}>
                <X className="size-4" />
              </IconButton>
            </div>
          </header>
          <div className="flex-1 overflow-y-auto p-4">{children}</div>
        </div>
      )}
    </dialog>
  );
}

/** Confirmation for consequential actions; optionally requires a typed phrase. */
export function ConfirmDialog({ open, onClose, onConfirm, title, body, confirmLabel, danger, phrase, loading, error }: { open: boolean; onClose: () => void; onConfirm: () => void; title: string; body: ReactNode; confirmLabel: string; danger?: boolean; phrase?: string; loading?: boolean; error?: unknown }) {
  const [typed, setTyped] = useState('');
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant={danger ? 'danger' : 'primary'} loading={loading} disabled={!!phrase && typed !== phrase} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        {body}
        {phrase && (
          <Field label={`Type ${phrase} to confirm`}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
        )}
        <FormError error={error} />
      </div>
    </Dialog>
  );
}

// ─── Tabs ───
export function Tabs<K extends string>({ tabs, value, onChange }: { tabs: { key: K; label: ReactNode }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-line">
      {tabs.map((t) => (
        <button
          key={t.key}
          role="tab"
          type="button"
          aria-selected={value === t.key}
          onClick={() => onChange(t.key)}
          className={cx('-mb-px border-b-2 px-2.5 py-2 text-sm whitespace-nowrap', value === t.key ? 'border-primary font-medium text-text' : 'border-transparent text-muted hover:text-text')}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export const KeyValue = ({ items }: { items: [ReactNode, ReactNode][] }) => (
  <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 text-sm">
    {items.map(([k, v], i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: static display list, never reordered.
      <div key={i} className="contents">
        <dt className="text-muted">{k}</dt>
        <dd className="min-w-0 break-words">{v ?? '—'}</dd>
      </div>
    ))}
  </dl>
);

// ─── Toasts ───
type Toast = { id: number; message: string; tone: 'success' | 'error' };
const ToastContext = createContext<(message: string, tone?: Toast['tone']) => void>(() => undefined);
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((message: string, tone: Toast['tone'] = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);
  return (
    <ToastContext value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} role={t.tone === 'error' ? 'alert' : 'status'} className={cx('pointer-events-auto flex max-w-sm items-center gap-2 rounded border bg-elevated px-3 py-2 text-sm shadow-lg', t.tone === 'error' ? 'border-error/50' : 'border-line')}>
            <Dot tone={t.tone} />
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext>
  );
}
