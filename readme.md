# BeerPassport API — local Docker development

This compose stack runs the API with a disposable PostgreSQL development
database. It does not read the repository `.env`, contact AWS Secrets Manager,
load a production service-account key, seed from the production API, or send
errors to Sentry. It creates only synthetic catalog fixtures.

## Start

From this directory:

```sh
docker compose -f docker-compose.local.yml up --build -d
docker compose -f docker-compose.local.yml logs -f api
```

The API listens at `http://127.0.0.1:3000`; PostgreSQL listens at
`127.0.0.1:54329`. The named Docker volume keeps local database contents when
the containers stop. The API applies the committed Prisma migrations before
starting and seeds a small synthetic brewery, beer, style, category, and
collection. The seed script refuses to run unless its database host is the
local Compose service or loopback.

Run the Firebase Auth Emulator from the mobile app repository in a separate
terminal:

```sh
firebase emulators:start --only auth --project beerpassport-b31d8
```

The API container verifies emulator-issued ID tokens through
`FIREBASE_AUTH_EMULATOR_HOST`; it does not need production Firebase
credentials. The iOS Simulator connects to the API and Auth Emulator through
the Mac's loopback address.

To stop the API and database containers while preserving local data:

```sh
docker compose -f docker-compose.local.yml down
```

Do not run `npm run seed:sample` for simulator setup; that legacy script reads
catalog data from a configured remote API.
