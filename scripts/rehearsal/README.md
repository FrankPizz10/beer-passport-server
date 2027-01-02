# Disposable PostgreSQL compatibility rehearsal

Run `node scripts/rehearsal/run.cjs SERVER_ROOT ADMIN_ROOT` with full Git history
in both checkouts, Docker, Git, tar, and Node 24 or newer. The script builds the
current APIs and the pinned previous staging APIs, plus both migration images.
The previous staging revisions are integration baselines, not evidence of the
currently deployed production images. The CI jobs pin the peer checkout.

The rehearsal creates labelled containers, a private network and two fresh
PostgreSQL 16 instances. It applies the previous chain and seeds synthetic
history before upgrading one instance; the other starts empty. Both run the
current migration twice, verify the ledger and skip message, provision the
repository role scripts, and probe both API generations against the database.
The test-only token verifier supplies synthetic identities; production auth is
unchanged. Probes cover enum decoding, stored badges, private activity,
owner/admin projections and denied access. SQL checks exercise denied role
writes and sensitive column reads. A final incompatible column rename must be
detected by Prisma diff. Only resources bearing this run's label are removed;
cleanup failure fails the run. Image IDs, source revisions, schema digests and
ledger fingerprints are printed in CI.

Image rollback cannot reverse schema or data changes. Use additive migrations
while either API generation is supported; stop on uncertain writes. This test
does not authorize production migrations or deployments.
