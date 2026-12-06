# BeerPassport Server

Express + TypeScript API for BeerPassport, available in production at
https://api.beer-passport.com.

**Read this first:** production is built from this branch,
`release/2.0` — PostgreSQL (hub decision 002), Docker image published
to ECR, deployed to the Lightsail production host. `master` is the
preserved legacy line (MySQL-era schema, startup, and Dockerfile) and
is **not** deployed; do not document or build production from it.

Key documents on this branch:

- [docs/migration-release-runbook.md](docs/migration-release-runbook.md)
  — the production release procedure (reviewed images, snapshot gate,
  coordinated release).
- [docs/server-image-publisher.md](docs/server-image-publisher.md) —
  how the reviewed app image is published to ECR.
- [docs/migration-publisher.md](docs/migration-publisher.md) — how the
  migration image is published.
- [docs/server-runtime-database-role.md](docs/server-runtime-database-role.md)
  — the least-privilege runtime database role.
- [docs/database-access-review.md](docs/database-access-review.md) —
  database access and query review.

The cross-project view (architecture, release paths, AWS state, status
matrix) lives in the hub repo's `SYSTEM_OVERVIEW.md`
(`beer-passport-project`).
