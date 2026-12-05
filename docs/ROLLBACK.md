# Rollback

Pick the smallest step that fixes the problem. Always take a backup first if the database is reachable:
`sh scripts/backup.sh`.

## 1. Stop outbound effects immediately

If the problem is that the CRM is sending wrong data to GoHighLevel:

1. Set `GHL_WRITES_ENABLED=false` in `.env`, then `docker compose up -d api worker`. New and retried writes are
   held in the outbox instead of sent; nothing is lost.
2. If automations are misbehaving: System settings → Business → pause automation (no restart needed).
3. Review GoHighLevel integration → Jobs. Held jobs can be retried after the fix; jobs that should never run
   can be left in the dead-letter list.

Changes already written to GHL are not undone automatically. Use the audit log (filter by action `ghl.` and
the time window) to list what was changed, and correct it in GHL.

## 2. Roll back the application (no schema change)

Each release is a git tag. To return to the previous one:

```sh
git checkout <previous-tag>
docker compose build api
docker compose up -d api worker
```

Migrations are forward-only. If the previous version runs against a database with a newer migration that only
**added** tables or nullable columns (the usual case), it works unchanged. Check the release notes in
[CHANGELOG.md](CHANGELOG.md) for migrations marked "not backward compatible".

## 3. Roll back the database

Only when data is damaged or a migration cannot be lived with. This loses every change after the backup.

1. Tell staff to stop using the CRM. Note the time.
2. Pick the last good dump in `backups/` (or from off-host storage).
3. Check out the application version that matches that dump (the tag deployed when it was taken).
4. Restore:

   ```sh
   sh scripts/restore.sh backups/everthere-YYYYMMDDTHHMMSSZ.dump
   ```

   The script asks you to type RESTORE, takes a safety backup of the current state, stops the API and worker,
   restores in one transaction, runs migrations for the checked-out version, and starts them again.
5. Sign in, open System settings → Health, and spot-check recent customers and payments.
6. Run a GoHighLevel reconciliation (Integration → Contact import) so the CRM catches up with contacts changed
   in GHL after the backup. Review any sync conflicts it creates.
7. Record the incident: what was lost between the backup and the failure, and who needs to re-enter it.

## 4. Lost encryption key

If `ENCRYPTION_KEY` is lost or changed: the database still works, but the GHL token, MFA secrets and inquiry
source secrets cannot be decrypted. Restore the original key from the password manager. If it is truly lost:
set a new key, re-enter the GHL token, reset MFA for every user (Team management), and issue new inquiry
source secrets (Campaigns and lead sources).

## Rehearse

Restore the latest backup into a scratch environment every quarter and confirm sign-in works. A backup that
has never been restored is not known to work.
