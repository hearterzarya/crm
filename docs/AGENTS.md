# Working on this codebase

Rules for anyone changing this repository, human or coding agent.

## Before you change anything

- Read [ARCHITECTURE.md](ARCHITECTURE.md) and the module you are touching. Business rules live in
  `apps/api/src/domain/`; routes in `apps/api/src/modules/` should stay thin.
- Shared vocabulary (stages, statuses, permissions, input schemas) lives in `packages/shared`. Change it there,
  never by copying a literal into one app.

## Non-negotiables

- **Every route declares its permission** with `preValidation: can('…')`, or checks `has(ctx, …)` inline when
  the result is filtered by permission (global search). Hiding a button is never the only control.
- **Every write is audited** through `domain/audit.ts` in the same transaction as the change.
- **Outbound GoHighLevel writes go through the outbox** (`domain/outbox.ts`). Never call the GHL client from a
  request handler to write. Writes stay `held` while `GHL_WRITES_ENABLED=false`.
- **Do not invent GHL endpoints, stage IDs, webhook signatures or payload fields.** If the public docs do not
  specify something, record it as unverified in [GHL_API_MATRIX.md](GHL_API_MATRIX.md) and read defensively.
- **No secrets in code, logs, responses, fixtures or docs.** Integration tokens are encrypted at rest
  (AES-256-GCM) and are write-only through the API. The logger redacts known secret fields; keep it that way.
- **Money is integer cents** (`*Minor` fields). Timestamps are stored in UTC and shown in the workspace time zone.
- **No synthetic data in production.** Demo seeding refuses `staging`/`production`; tests refuse any database
  whose name does not end in `_test`.
- **Scoring never uses age, retirement status, technical inexperience or perceived vulnerability.**
- **A payment is never inferred.** Closing a sale does not create a payment; a payment needs a processor
  reference and written verification evidence, or a verified processor transaction.
- **No remote-access, unattended-access or credential-collection features.** Remote sessions are recorded as
  customer-authorized notes only.

## Code style

- TypeScript strict, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`. Use `!` only where an
  index is known to exist.
- No dead code, no commented-out code, no TODOs without an owner in [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md).
- Errors surface: throw `AppError` (mapped to a consistent JSON shape) or show the error state in the UI. Never
  swallow an exception without logging and a reason.
- UI: every control does something real, or it is not rendered. Show "Not available" rather than a guessed number.
- Lint suppressions need a reason in the comment (`biome-ignore lint/...: why`).

## Before you open a pull request

```powershell
pnpm lint
```

```powershell
pnpm typecheck
```

```powershell
pnpm test
```

```powershell
pnpm test:e2e
```

Add a migration with `pnpm db:migrate` for schema changes; never edit an applied migration. Update
[CHANGELOG.md](CHANGELOG.md) and, if behaviour changed, the relevant doc.
