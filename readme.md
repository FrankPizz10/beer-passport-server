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

## Local Docker development

The local Compose stack runs the API with a disposable PostgreSQL database.
It does not read the repository `.env`, contact AWS Secrets Manager, load a
production service-account key, seed from the production API, or send errors
to Sentry. Its catalog fixtures are synthetic.

From this directory, start the API and database:

```sh
docker compose -f docker-compose.local.yml up --build -d
docker compose -f docker-compose.local.yml logs -f api
```

The API listens at `http://127.0.0.1:3000`; PostgreSQL listens at
`127.0.0.1:54329`. A named Docker volume keeps local database contents when
the containers stop. The API applies Prisma migrations before seeding a
synthetic brewery, beer, style, category, and collection. The seed script
refuses to run unless its database host is the local Compose service or
loopback.

Run Firebase Auth Emulator from the mobile app repository in a separate
terminal:

```sh
firebase emulators:start --only auth --project beerpassport-b31d8
```

The API container verifies emulator-issued ID tokens through
`FIREBASE_AUTH_EMULATOR_HOST`; it does not need production Firebase
credentials. The iOS Simulator reaches both services through the Mac's
loopback address.

Stop the API and database while preserving local data:

```sh
docker compose -f docker-compose.local.yml down
```

Do not run `npm run seed:sample` for simulator setup; that legacy script reads
catalog data from a configured remote API.
