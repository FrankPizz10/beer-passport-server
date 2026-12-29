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

Storage references (`master_storage_ref`, `storage_ref`) are intended as
provider-neutral object keys. No bucket, CDN, delivery URL, or processing
assumption is in the schema. See the local compatibility review below.

## Deployment order

1. Review this server PR into the authorized integration branch. The
   additive migration does not change existing records. Production migration
   and deployment require separate approval.
2. Merge the coordinated admin mirror PR (admin
   `server/prisma/schema.prisma` read copy) so the drift check passes
   against the new canonical schema. Admin behavior does not change.
3. Later batches add ingestion, admin previews, and API fields in
   that order. Production database role grants for artwork writers
   are a separate reviewed step; this batch widens no roles.

## D4a local storage compatibility review

The D5a implementation and live compatibility evidence are documented in
[Local artwork storage](artwork-storage.md). The review below records the
earlier design assessment.

Version and variant masters and derivative references are intended as stable
object keys. Hashes, dimensions, format and byte size are separate metadata.
Select the bucket and endpoint per environment; do not persist signed URLs,
hostnames or bucket names in these fields. Empty defaults permit metadata-only
drafts; D5 must validate nonempty keys and verified objects before publication.
Legacy beverage image URLs use a separate contract and remain unchanged.

The server has the AWS Secrets Manager SDK, but no S3 client or presigner yet.
D5 can use the AWS SDK for JavaScript v3 with an explicit local endpoint,
region, bucket, credentials and `forcePathStyle: true`. Reject missing or
nonlocal configuration in local mode rather than allowing SDK defaults to
reach AWS. Production continues to use AWS S3 under separate activation approval.

RustFS documents SigV4, path addressing, object put/get/head/copy/delete,
metadata, checksums and presigned GET/PUT. Publication, retirement and rollback
currently change database assignments and audit history only; they do not call
S3 or require bucket versioning. Application versions and immutable keys
preserve rollback pins independently of bucket version IDs. No current operation
requires ACLs, access points, object lock, lifecycle rules or vendor admin APIs.
RustFS documents differences in these and other advanced features; validate the
pinned release rather than assuming full AWS parity.

For D5, use a single-node Compose service with a named volume and a pinned
ARM64-compatible image, local credentials and a local bucket. Integrate with
the existing `bp` ownership checks before starting or stopping it. Use the
Docker service address for server traffic and a client-reachable address for
signed URLs. Sign with the exact scheme, host, port and path the client will
use; rewriting a signed internal hostname invalidates the signature. Browser
admin requests need an explicit origin allowlist and preflight testing. Mobile
devices need a reachable host address; test simulator and device image loads
and local HTTP transport policy. Keep masters private and expose only authorized
derivatives. Test put/get/head, metadata and hash checks, duplicate immutable
writes, presigned retrieval, CORS, and publication/retirement/rollback against
the actual pinned service. No RustFS service is installed in D4a.

Sources: [RustFS S3](https://docs.rustfs.com/en/administration/protocols/s3),
[SDK guidance](https://docs.rustfs.com/en/developer/sdk),
[TypeScript guide](https://docs.rustfs.com/en/developer/sdk/typescript),
[CORS](https://docs.rustfs.com/en/administration/cors), and
[RustFS repository](https://github.com/rustfs/rustfs). Compatibility here is
based on documentation; runtime compatibility remains a D5 verification gate.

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

## D5.2 ingestion

See [Artwork ingestion](artwork-ingestion.md) for draft creation, verification and recovery. No assignments or publication are performed.
