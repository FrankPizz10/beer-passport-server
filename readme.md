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
to Sentry. It imports the checked-in historical catalog CSV snapshot, then
adds synthetic demo collections and a demo brewery/beer. The CSV source has no
license or provenance record in this repository and may be stale; use this
seed for local development only, never production.

From this directory, start the API and database:

```sh
docker compose -f docker-compose.local.yml up --build -d
docker compose -f docker-compose.local.yml logs -f api
```

The API listens at `http://127.0.0.1:3000`; PostgreSQL listens at
`127.0.0.1:54329`. A named Docker volume keeps local database contents when
the containers stop. The API applies Prisma migrations before importing the
catalog snapshot (11 categories, 140 styles, 1,413 breweries, and 5,776 beers)
and adding synthetic demo data. Imports are idempotent and map relationships
using names rather than source database IDs. The seed script requires
`ENVIRONMENT=DEV` and the local `beerpassport_dev` database.

Run Firebase Auth Emulator from the mobile app repository in a separate
terminal:

```sh
firebase emulators:start --only auth --project beerpassport-b31d8
```

The API container verifies emulator-issued ID tokens through
`FIREBASE_AUTH_EMULATOR_HOST`; it does not need production Firebase
credentials. The iOS Simulator reaches both services through the Mac's
loopback address.

After the Auth Emulator is running and the API is healthy, create four
synthetic Auth Emulator accounts and matching Postgres profiles and activity:

```sh
docker compose -f docker-compose.local.yml exec api node scripts/seed-local-users.js
```

If the local fixture users already exist and you only need to provision the
admin UI accounts, add `--admin-only`. This refreshes the owner/admin sign-in
accounts and their profiles and creates the admin grant without reseeding the
other fixture users, relationships, or sample activity:

```sh
docker compose -f docker-compose.local.yml exec api node scripts/seed-local-users.js --admin-only
```

All accounts use password `LocalBeerPassport123!`:

| Email | Local admin role | Fixture state |
| --- | --- | --- |
| `alex@beerpassport.test` | Owner (`ADMIN_OWNER_UID=local-alex`) | Public profile, completed collection, earned badge, friend connection |
| `jamie@beerpassport.test` | Admin (grant created by the seeder) | Public profile, partial collection progress, notification |
| `casey@beerpassport.test` | User | Private profile, incoming follow request and notification |
| `riley@beerpassport.test` | User | New public profile with no activity |

The seeder requires the local Postgres database and Firebase Auth Emulator.
It grants `local-jamie` admin access by `local-alex` once and records the
matching `admin_access_events` entry. `local-alex` is the owner when the admin
API runs with `ADMIN_OWNER_UID=local-alex`. Rerunning the seeder refreshes the
test accounts and fixtures without duplicating that admin grant or audit event.
These fixed credentials are for local testing only.

### Add local activity for Riley

The optional Riley workflow uses the existing local Auth account, profile and
catalog collections. It adds beer logs with alternating likes for Local Fresh
Finds, one beer from Local Classic Styles, and an earned badge for the completed
collection. Existing logs and badges are preserved. It does not create users,
change friendships or roles, or update other accounts. It requires the local
catalog and Riley profile to have been provisioned already.

With the verified local API container running, preview the candidate counts:

```sh
docker compose -f docker-compose.local.yml exec api node scripts/riley-local-activity.cjs
```

After reviewing the preview, explicitly apply the additions:

```sh
docker compose -f docker-compose.local.yml exec api node scripts/riley-local-activity.cjs --apply
```

Use the Compose project that owns your local stack if it differs from the
default. Sign in as Riley in the simulator and inspect the Passport and
Collections screens. Repeating apply adds only missing rows. This workflow
does not reset Riley's activity. The script requires DEV, the local database
and Auth Emulator settings, and checks Riley's profile and emulator identity.
Do not run the broad user seeder to refresh Riley alone.

Focused checks run without a database:

```sh
node --test scripts/riley-local-activity.test.cjs
node scripts/riley-local-activity.cjs --help
```

Stop the API and database while preserving local data:

```sh
docker compose -f docker-compose.local.yml down
```

Do not run `npm run seed:sample` for simulator setup; that legacy script reads
catalog data from a configured remote API.
