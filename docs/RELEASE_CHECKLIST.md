# Release checklist

Copy into the release ticket and tick each line. A release with an unticked line in "Blocking" does not ship.

## Blocking for the first production release

- [ ] Business owner has reviewed customer acquisition and calling workflows.
- [ ] Legal review complete: TCPA (prior express consent, contact hours, DNC), state telemarketing rules for
      every state in the service area, privacy notice and data retention. The software supports these processes
      but does not guarantee compliance.
- [ ] Consent wording on the website and inquiry forms reviewed, and the inquiry source records which wording
      the customer saw.
- [ ] GoHighLevel Private Integration Token created with the documented scopes and stored only in the CRM.
- [ ] Connection test passes in staging; stage and user mapping done; contact import reviewed; conflicts resolved.
- [ ] Open questions in [GHL_API_MATRIX.md](GHL_API_MATRIX.md) answered with a live location (transaction
      amount units, paid status values, webhook payload fields).
- [ ] A signed test webhook from GHL is received and shown as verified.
- [ ] Service area, offered services and calling hours set in System settings.
- [ ] Every owner and administrator has MFA enrolled.

## Every release

- [ ] CI green: lint, typecheck, unit and integration tests, E2E, Docker build.
- [ ] [CHANGELOG.md](CHANGELOG.md) updated; migrations listed, with any not backward compatible called out.
- [ ] Backup taken immediately before deploying and confirmed readable.
- [ ] Deployed to staging first with `GHL_WRITES_ENABLED=false`; smoke test passed:
  - [ ] Sign in with MFA, sign out.
  - [ ] Create an inquiry; eligibility checks show sensible results.
  - [ ] Move an opportunity forward; blocked moves explain why.
  - [ ] Record a payment with evidence; dashboard revenue updates.
  - [ ] Health page: worker heartbeat recent, no unexpected failed jobs.
- [ ] Dark mode and a narrow (mobile-width) viewport checked on the pages that changed.
- [ ] Production deploy; `docker compose ps` all healthy; Health page green.
- [ ] First hour after deploy: Jobs tab and logs checked for new errors.
- [ ] Release tagged in git (`vYYYY.MM.DD` or semver) so it can be rolled back to.

## Enabling GHL writes (one time)

- [ ] All "Blocking" items above ticked.
- [ ] `GHL_WRITES_ENABLED=true` set in production only; outbound toggles enabled in Sync settings.
- [ ] One known test customer pushed; result checked in GHL; DND verified by opting that customer out.
- [ ] Jobs tab watched for the first day.
