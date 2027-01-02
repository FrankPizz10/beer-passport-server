# Disposable PostgreSQL compatibility rehearsal

Run `node scripts/rehearsal/run.cjs SERVER_ROOT ADMIN_ROOT` with full Git history
in both checkouts, Docker, Git, tar and Node 24 or newer. The script builds the
candidate and historical API images from source. It also builds both Server
migration images. The CI jobs pin the peer repository revision.

## Historical baselines

- Server `c61f57070f7196aeb38fb55bcfea4678b7fef6e1` was the Server and migration
  source in [A5.1 release evidence](https://github.com/FrankPizz10/beer-passport-admin/actions/runs/47597418032).
  The migration and deploy stages succeeded and public verification timed out.
- Admin `27c6a49659bab8d061df109f416382a9e84251b5` was the Admin source in the
  successful [coordinated release](https://github.com/FrankPizz10/beer-passport-admin/actions/runs/47055378233).
  A5.1 also records a later published image at `a650074`, with no deployment receipt.

These source revisions provide historical compatibility targets. The running
production image digests and ledger remain unverified. The rehearsal builds local
images from these commits and records their IDs. It never accesses production.
The historical Server image uses Node 20 Alpine 3.19 in the disposable build
because its dependency tree uses `SlowBuffer`, removed in Node 26. The source
and migration files remain pinned to the historical commit. These locally built
images do not reproduce or verify the deployed runtime image digest.

## Coverage and limits

The rehearsal creates labelled containers and a private network. It tests an
empty database and a database seeded before upgrading the 11 migration baseline.
It checks the three pending migrations, all ledger checksums, reapplication,
preserved badge timestamps and notification values, SQL contracts and deliberate
drift. It probes all four Server and Admin combinations with synthetic identities.
It exercises artwork inheritance and fallback using a test signer, follow rules,
restricted writes and denied operations. Image decisions also verify audit rows.
Only resources bearing the run's label are removed.

The historical Admin exposes sensitive fields to granted admins and cannot decode
`FOLLOW_REQUEST` notifications. The probes record these limitations. The current
Admin enforces the narrower projection. A release must account for these limits
before allowing the historical Admin to serve those requests. Image rollback
cannot reverse schema or data changes. Use additive migrations while older
consumers remain supported and stop on uncertain writes.
