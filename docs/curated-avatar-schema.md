# D4c.1: Curated avatar schema

The canonical schema extends the D4a artwork lifecycle. DEC-009 approves
AV-01 through AV-13 and Day/Night masters; the Heritage plan requires typed
avatar assignments and selectable or clearable profiles. The catalog stores
only these stable IDs. It does not store files, URLs, user uploads or a
second copy of artwork metadata. The migration seeds identities only:
no assets, versions, assignments or user selections are fabricated.

An `avatar` artwork asset can be assigned to a catalog ID through the existing
version-pinned assignment table. The database enforces the target/role
combination, asset/version ownership and at most one published assignment per
ID. Existing publication, replacement, rollback and retirement transactions
apply to avatar assignments. A nullable `users.avatar_id` references the
catalog; the database checks that a published pin exists when a selection
changes. Clearing is always allowed. A retired assignment does not rewrite
profiles, and retiring an asset or version does not remove a published pin.
The selection check locks the published assignment against concurrent
retirement. Its narrowly scoped security definer function has a fixed
`pg_catalog` search path and reads only the qualified assignment table; the
existing API role needs no artwork grants for legacy profile operations.

Existing users receive NULL. Existing profile columns, authentication,
privacy, collection membership, badge progress and earned state are untouched.
Legacy clients retain their existing fields; no selection endpoint or
resolver is added. A later integration must decide how to display a saved
selection if its assignment is withdrawn; this change does not silently
clear it or choose a fallback.

## Admin mirror handoff

After the server PR merges, mirror the following **Prisma model changes**
from `prisma/schema.prisma` into admin's `server/prisma/schema.prisma`:

1. Add `avatar_catalog` with `id String @id @db.VarChar(5)`, reverse
   `users users[]` and `assignments artwork_assignments[]` relations.
2. Add nullable `users.avatar_id String? @db.VarChar(5)`, the optional
   `avatar` relation to `avatar_catalog.id` with Restrict/NoAction and map
   `fk_users_avatar_id`, and index `users_avatar_id_idx`.
3. Add nullable `artwork_assignments.avatar_id String? @db.VarChar(5)`,
   the optional `avatar` relation with Restrict/NoAction and map
   `fk_artwork_assignments_avatar_id`, and index
   `artwork_assignments_avatar_idx` on `[avatar_id, role, status]`.
4. Keep admin's Prisma datasource configuration. Role and target checks,
   the published-avatar partial unique index, catalog seed and selection
   trigger are owned by the server migration; do not reproduce them as an
   independent admin migration. Include `avatar` in admin's role and typed
   target handling when that workflow is implemented.
5. Generate the admin client, compare model parity against the merged
   server schema, and run the admin checks. No admin behavior or grants
   change in D4c.1.

## Verification and rollout

The migration adds a nullable column without backfilling users, and widens
existing artwork checks. It takes PostgreSQL DDL locks and builds ordinary
indexes; review lock duration on the target database before any separately
approved rollout. Server migrations remain the source of truth. Staging
pushes do not trigger the application publisher; the migration publisher is
manual and restricted to `release/2.0`. Neither is run by this PR.

Live coverage extends `test/Artwork/artworkFoundation.live.test.ts` using the
existing isolated database guard. The migration rehearsal applies the
previous chain, seeds a synthetic legacy profile and badge, applies and
reapplies the new migration, and verifies preservation and restricted-role
profile writes. The usual CI migration and release checks remain separate.
