# Design system

A dense, calm operations tool for people who use it all day. References: Linear, Attio, the Stripe dashboard.
No gradients, no glass effects, small radii, real data only.

## Tokens

Defined once in `apps/web/src/styles.css` as CSS variables and exposed to Tailwind with `@theme inline`.
Dark mode is the `.dark` class on `<html>`; the choice is stored in `localStorage` (a UI preference, never a token).

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `bg` | #F7F8FA | #0B1120 | Page background |
| `surface` | #FFFFFF | #111827 | Panels, tables, dialogs |
| `elevated` | #FFFFFF | #1F2937 | Menus, command palette |
| `text` | #101828 | #F9FAFB | Primary text |
| `muted` | #667085 | #94A3B8 | Secondary text |
| `line` | #E4E7EC | #273449 | Borders, dividers |
| `primary` | #2563EB | #60A5FA | Actions, links, focus |
| `success` | #16A34A | (lighter shade) | Positive state |
| `warning` | #D97706 | (lighter shade) | Needs attention |
| `error` | #DC2626 | (lighter shade) | Failure, destructive |

### Contrast variants

The spec's status colours are fills. As text on light surfaces, #16A34A and #D97706 fall below the WCAG 2.2 AA
4.5:1 ratio for small text. Each status colour therefore has a `-fg` variant (a darker shade of the same hue in
light mode, a lighter one in dark mode) used for text and icons, and a `-soft` variant for tinted backgrounds.
Fills keep the exact spec values.

## Typography

Inter Variable (self-hosted via `@fontsource-variable/inter`, no third-party font request). Base size 14px /
22px line height; tables 13px; tabular numbers (`.num`) for money, counts and dates so columns align.

## Components

All in `apps/web/src/components/`:

- `ui.tsx`: Button (primary, secondary, ghost, danger; `loading` state), IconButton (always has an accessible
  label), Input/Select/Textarea (full width unless given a width class), Badge/StatusBadge, Panel, Tabs, Dialog
  (native `<dialog>`, focus trapped by the browser), ConfirmDialog, Drawer, EmptyState, ErrorState, Toasts,
  Skeleton, KeyValue, PageHeader, Metric.
- `DataTable.tsx`: sortable columns, optional columns the user can hide (remembered per table), row selection,
  pagination, loading/error/empty states, horizontal scroll inside the table instead of page overflow.
- `FormDialog.tsx`: declarative forms. Money fields take dollars and send cents; datetime fields take the
  workspace time zone and send UTC. Server validation errors map back to fields.
- `DateRange.tsx`: presets plus custom range, computed in the workspace time zone, exclusive end.
- `domain.tsx`: AgentSelect, CustomerPicker, EligibilityChecks, ScoreBadge, permission `Gate`.
- `Layout.tsx`: sidebar navigation filtered by permission, command palette (Ctrl/Cmd+K, ARIA combobox), theme
  toggle, notification count.

## Patterns

- List state (filters, page, sort, the open record) lives in the URL, so views are shareable and the back
  button works. A record opens in a drawer via `?open=<id>`.
- Loading shows skeletons; failures show an error state with Retry; empty lists say what would appear there.
  Filtered empty lists say so and suggest widening the filter.
- Destructive or irreversible actions use ConfirmDialog with specific wording.
- Numbers that cannot be computed render "Not available", never 0 or a placeholder.

## Accessibility (WCAG 2.2 AA)

- Visible focus ring on every interactive element (`:focus-visible`, 2px primary outline).
- Skip link to main content; landmarks for navigation and main.
- Every icon-only button has an accessible name; every form control has a label.
- Status is never colour-only: badges carry text.
- `prefers-reduced-motion` disables animation and transitions.
- Target sizes of at least 24×24 CSS pixels.
- Pipeline cards can be moved with the "Move to…" select, not only by dragging.
