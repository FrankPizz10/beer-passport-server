# Artwork data foundation (Batch 3)

Canonical schema and migration for owned digital artwork, per the hub
mapping contract (`beer-passport-project`,
`product/redesign/Digital_Artwork_Mapping_Contract.md`) and the
implementation batches guide (Batch 3).

## Approved working decisions applied

1. Owned digital artwork is the intended default for redesigned
   surfaces. Historical `beverage_images` records and review history
   are preserved; existing clients keep working.
2. Beer scene and glassware resolve independently (beer override,
   style, category, global default, bundled fallback). Batch 3 builds
   the data foundation only; the current resolver is unchanged.
3. Brewery artwork applies to brewery surfaces and is excluded from
   the beer-detail chain in v1 (enforced by target-role checks:
   brewery targets accept `scene` only, and no resolver reads them for
   beers).
4. Each published collection has its own designated stamp, unique
   among published assignments. Drafts may propose the same stamp.
5. New collections should have a scene and unique stamp before
   publication, with an owner-recorded exception
   (`exception_reason`) when necessary. Existing collections remain
   usable while curated; the migration backfills nothing.
6. An unassigned collection uses the labeled generic stamp
   (`global.stamp.generic` slot, distinct from any collection's
   designated stamp). Artwork never grants, revokes, or changes earned
   badges or progress; no artwork code writes `user_badges`.
7. Retiring an asset or version keeps published pins resolving and
   blocks new uses. Rollback to retired artwork requires explicit
   un-retirement or a replacement.

## Schema

New tables: `artwork_assets`, `artwork_versions`, `artwork_variants`,
`artwork_derivatives`, `artwork_assignments`,
`artwork_assignment_events`, `artwork_revision` (singleton).

Database-enforced rules (migration
`20261211000001_artwork_foundation`):

- Composite foreign keys: assignment role equals asset role;
  assignment version belongs to assignment asset.
- Typed target foreign keys (beer, style, category, brewery,
  collection) with `ON DELETE RESTRICT`, plus `global_slot` for named
  component slots. Exactly one target per assignment.
- Target-role validity check matching contract section 1.2, including
  `global.stamp.generic` as the only global `collection_stamp` target.
- Partial unique indexes: one published assignment per (target, role);
  one published stamp asset across collection designations and the
  generic slot. These indexes arbitrate concurrent first publications
  and stamp races.
- Role, status, variant, rights, and event vocabularies; SHA-256
  format; positive dimensions; placement must be a JSON object.

Lifecycle transactions live in `src/Artwork/assignments.ts` (not wired
to any route or resolver yet): fixed lock order (assets, versions,
assignments by ascending id, then revision), assignability re-checked
under lock, audit events and revision increment in the same
transaction, unique/deadlock aborts surfaced as conflicts with no
automatic retry.

Storage references (`master_storage_ref`, `storage_ref`) are
provider-neutral opaque keys. No bucket, CDN, delivery URL, Lambda, or
processing assumption is in the schema. The later ingestion/delivery
batch must inspect existing AWS resources and estimate storage,
request, processing, and transfer costs against the approximate
$0-15/month target before provisioning anything.

## Deployment order

1. Merge this server PR; the canonical migration applies through the
   existing coordinated release path. The migration is additive and
   safe to apply before any code reads the new tables.
2. Merge the coordinated admin mirror PR (admin
   `server/prisma/schema.prisma` read copy) so the drift check passes
   against the new canonical schema. Admin behavior does not change.
3. Later batches add ingestion, admin previews, and API fields in
   that order. Production database role grants for artwork writers
   are a separate reviewed step; this batch widens no roles.

## Rollback

Before any artwork data exists, rollback is dropping the seven new
tables; nothing else references them. After assignments are published,
dropping tables destroys assignment history and audit events, so the
safe rollback is operational, not structural: retire assignments (or
roll back to previous assignments) and leave the tables in place.
Existing catalog, badge, and image-history data is never affected by
either path.

## Verification

Live tests: `test/Artwork/artworkFoundation.live.test.ts`, opt-in via
`ARTWORK_LIVE_DB=1`, synthetic fixtures only, refuses the local
simulator port (54329). CI's migration-rehearsal job applies the full
migration chain twice on disposable PostgreSQL.

Disposable local instance (isolated from the simulator database on
127.0.0.1:54329, which must not be used, reset, or altered):

```bash
# Start (separate container, port, database, and volume)
docker run -d --name beerpassport-artwork-test \
  -e POSTGRES_USER=artwork_test \
  -e POSTGRES_PASSWORD=artwork-test-only \
  -e POSTGRES_DB=beerpassport_artwork_test \
  -p 127.0.0.1:54339:5432 \
  -v beerpassport-artwork-test-data:/var/lib/postgresql/data \
  postgres:16-alpine

# Readiness
docker exec beerpassport-artwork-test \
  pg_isready -U artwork_test -d beerpassport_artwork_test

# Migrate and run the live suite
export DATABASE_URL=postgresql://artwork_test:artwork-test-only@127.0.0.1:54339/beerpassport_artwork_test?schema=public
npx prisma migrate deploy
ARTWORK_LIVE_DB=1 npx jest test/Artwork/artworkFoundation.live.test.ts

# Cleanup (scoped to the disposable instance and its volume only)
docker rm -f beerpassport-artwork-test
docker volume rm beerpassport-artwork-test-data
```

## Deferred

API artwork fields and resolver changes (Batch 7), admin library and
previews (Batch 5), candidate-stage override conversion at import
(Batch 6; no supporting primitive was needed in the schema), asset
ingestion and publication pipeline (Batch 4), Figma slot finalization,
and all AWS provisioning.
