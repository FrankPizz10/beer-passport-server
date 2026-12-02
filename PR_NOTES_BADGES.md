### Preserve earned badges: durable, idempotent achievement recording

Branch `badges/preserve-earned` from release/2.0 (c5d49a3). An earned badge is now a stored fact in `user_badges`: it is recorded when a collection is completed, and badge reads merge stored achievements with live progress, so a badge stays visible and counted after beers are removed from the user's log or collection membership changes. Nothing is merged, deployed, or run against production.

#### Investigation: verified facts (file/line citations)

- **Both badge list endpoints recalculate live; nothing reads `user_badges`.** `GET /api/userbadges/` and `GET /api/userbadges/:id` call `calculateCollectionProgress` (src/Routes/userbadges.ts:9,35), and `GET /api/userbadges/completedcount` calls `getUserBadgeCount` (src/Routes/userbadges.ts:24). Before this change, both functions in src/DBclient/userBadgeClient.ts computed everything from `collections` + `collection_beers` + `user_beers` at request time and never touched the `user_badges` table.
- **The only writer of `user_badges` was dead code.** `updateUserBadge` (src/DBclient/userclient.ts) upserts `user_badges`, but a repo-wide search finds no caller. The beer-logging path (`updateOrCreateUserBeer`, same file) detects completions via `calcCollectionProgressionForUserBeer` and writes only a `BADGE_EARNED` notification, never a badge row. Net effect before this change: `user_badges` was neither written nor read by any live path, and completing a collection then removing one beer silently un-earned the badge on the next read.
- **Stored identity already exists.** `user_badges` (prisma/schema.prisma, model at ~line 560) has `@@unique([user_id, collection_id])`, `earned Boolean`, `progress Float`, `created_at`, `updated_at`. FKs: user `onDelete: Cascade`, collection `onDelete: Restrict` (schema header, line ~16: deleting a collection cannot wipe earned badges). The table had no `earned_at`; `created_at` was the only timestamp evidence.
- **Completion rule (current behavior, preserved).** A collection is complete when every beer in `collection_beers` for it appears in the user's `user_beers` log; progress = matched / collection size, earned when progress is within 0.0001 of 1. There is no separate collection join/membership table: "membership" is the beer's presence in `collection_beers`, and completion derives from the log.
- **Empty collections are never earned today.** Size 0 makes progress `0 / 0 = NaN`, which fails the `progress > 0` inclusion filter and the earned check, so empty collections are neither shown nor counted. (The unrelated `calcUserBadgeProgress` in userclient.ts throws on size 0; it has no callers either.)
- **Legacy mobile response shape.** `GET /api/userbadges*` returns an array of `{ id, user_id, earned, progress, updated_at, collection: { id, name, difficulty, description } }`, where `id` is a synthetic `sha256("${userId}-${collectionId}")` hex string, not the row id; entries with zero progress are omitted; ordering is the existing earned/progress comparator. The count endpoint returns exactly `{ badgeCount: number }`. Error bodies are `{ Error: string }` (404 `UserBadges not found` when the client returns null). These shapes are unchanged by this PR and are pinned by tests.

#### Assumptions (not verified)

- Production `user_badges` may contain rows from the pre-PostgreSQL (MySQL) era or from any historical build that called `updateUserBadge`. This PR treats any stored row with `earned = true` as a genuine historical award (it is the only evidence that exists) and never deletes or downgrades stored rows. Rows with `earned = false` are treated as progress snapshots, not awards, and do not force a badge to appear.
- The mobile client treats the badge `id` as opaque. The derivation is kept byte-identical, so this is safe either way.

#### Design

- **Record at earn time.** `updateOrCreateUserBeer` now passes newly completed collections to the new `recordEarnedBadges` (src/DBclient/userBadgeClient.ts) alongside the existing notification flow. Recording failures are caught so they cannot break beer logging.
- **Additive write-through on reads.** `calculateCollectionProgress` and `getUserBadgeCount` merge live progress with stored rows. A live completion that is not yet stored is recorded on the spot (best-effort; a failed write never fails the read, and the next read retries). Live recalculation can only add badges, never revoke them.
- **Idempotent recording.** `recordEarnedBadges` upserts keyed by the existing `(user_id, collection_id)` unique constraint, setting `earned = true`, `progress = 1`, and `earned_at` on create; the update branch never clears `earned` or `earned_at`, and a follow-up `updateMany` fills `earned_at` only where it is still NULL. Prisma 4.14's upsert is not a single atomic `INSERT ON CONFLICT`, so a `P2002` from a concurrent first-time record is retried as a plain update; concurrent writers converge on exactly one row (verified against a real database, below).
- **Merged reads.** For a stored earned badge, the entry stays `earned: true` even at live progress 0; when a live entry exists, its current progress is shown with `earned: true`. Stored-only entries render from the stored row (progress as recorded, the row's `updated_at`, the joined collection). Ordering, inclusion of in-progress entries, and all response fields are unchanged.
- **Legacy writer hardened.** `updateUserBadge` now merges with any existing row: stored earned is sticky, progress never regresses for an earned badge, and `earned_at` is stamped on first earn and never cleared. It remains uncalled; the hardening removes a downgrade path if it is ever wired up.

#### Migration

- `prisma/migrations/20261201000001_badge_earned_at/migration.sql`: adds nullable `earned_at TIMESTAMP(0)` to `user_badges` and backfills it from `created_at` for rows already marked `earned`. No rows are created, deleted, or re-flagged. Reversible with `ALTER TABLE user_badges DROP COLUMN earned_at;`.
- The migration is hand-written in the repo's existing migration style: `prisma migrate diff` produced no output in the offline environment (engine downloads are proxy-blocked), so the SQL was written directly and verified by applying it to a disposable PostgreSQL 16 (below). The Prisma client was regenerated with the repo's pinned engines from local caches (`PRISMA_*_ENGINE_*` env vars), the same pattern as prior work; the schema's `earned_at` field carries `@db.Timestamp(0)` to match the table's other timestamps.
- No other schema change was needed: the `(user_id, collection_id)` unique constraint the design relies on already exists.

#### Compatibility

- API response shapes, field names, the synthetic badge id derivation, sort order, status codes, and error bodies are unchanged. Existing `user_badges` records are preserved exactly; the only writes ever made are additive earned recordings and the migration's `earned_at` backfill on already-earned rows.
- One deliberate nuance: for a badge that is stored as earned but no longer live-complete, `progress` reports the live progress when the collection still shows progress (e.g. 2/3 after the collection grew) and the recorded progress (1) when there is no live entry. `earned` is the durable field; `progress` remains "current progress where computable".

#### Historical reconciliation

- `scripts/reconcile-user-badges.js` (plain Node; the repo has no ts-node): dry-run by default, `--apply` to write. For every user it recomputes completion from current data with the endpoints' rule and records earned rows only for completions current data still proves and that are not already stored. It never deletes, un-earns, or regresses a row, and re-running it records nothing new (verified below). It is NOT run against production by this PR; running it is an operator decision after merge.
- **Limit, stated plainly:** a badge earned in the past whose membership has since changed (beers removed from the log, or beers removed from the collection) leaves no trace in current data. Those awards cannot be reconstructed from the database and this PR does not invent them. The only historical awards preserved are the ones already stored as `earned = true`.

#### Decisions Frank needs to make

1. **Collection shrinks after earning:** if beers are removed from a collection, a user who logged the remaining beers now shows live progress 1. Under the current rule (preserved) that records the badge at that moment, even though the user never logged the removed beers. Alternative: snapshot collection size at earn time. Default in code: current rule (completion is judged against the collection as it stands when observed).
2. **Collection grows after earning:** the badge stays earned (this PR's core guarantee) while live progress drops below 1. Default in code: earned is permanent.
3. **Empty collections:** currently can never be earned (NaN progress). Default in code: no award for empty collections. If product wants "join an empty collection, get the badge", that is a rule change, not a bug fix.
4. **Stored `earned = false` rows:** treated as progress snapshots, ignored for display. If any historical system used them as awards-in-waiting, that meaning is not recoverable from the data.
5. **Whether and when to run the reconciliation script** against production after this merges, and whether the `earned_at` backfill from `created_at` is acceptable as the award date for pre-existing earned rows (it is the row's creation time, the best in-record evidence).

#### Test report

Baseline (untouched branch, after regenerating the Prisma client from this repo's schema with local engines; see limitations): 8 suites passed / 3 skipped, 80 tests passed / 21 skipped, `tsc --noEmit` clean.

Final: **10 suites passed / 3 skipped, 101 tests passed / 21 skipped, 0 failed; `tsc --noEmit` clean.** Local jest with mocked Prisma, plus a disposable-database verification:

- New `test/DBClient/userBadgeClient.test.ts` (12 tests) against an in-memory Prisma fake implementing the real unique-key/upsert semantics (`test/DBClient/badgeFake.ts`): earn then remove all logged beers (badge persists, still counted); collection grows after earning (earned stays, live progress shown); in-progress collection records nothing; repeated and concurrent `recordEarnedBadges` converge on one row; simulated P2002 upsert race still records exactly one row; concurrent reads of a fresh completion record one row; failing write path does not break reads; empty collection never shows/earns/crashes; pre-existing earned row returned untouched with original `earned_at`; legacy in-progress row upgraded in place on earn (same row, `created_at` preserved); count is the union of stored and live, before and after log changes; response shape pinned field-by-field including the sha256 id.
- New `test/Routes/userbadges.test.ts` (4 tests): the three endpoints return the legacy shapes verbatim (`{ badgeCount }` for the count, array passthrough, 404 body preserved).
- Extended `test/DBClient/userclient.test.ts` (+5 tests): beer logging records the completed collection via `recordEarnedBadges`, records nothing on non-completion, and still succeeds when recording fails (mock factories extended additively; no existing assertion changed). `updateUserBadge` never un-earns and stamps `earned_at` on first earn.
- Disposable PostgreSQL 16 verification (socket-only, uid 65534, scratch cluster, repo migrations applied in order; `20261121000001_discovery_search` skipped because its `pg_trgm` extension is not shipped in the offline PG build and it does not touch badge tables): the new migration adds `earned_at` and backfills the seeded pre-existing earned row from its `created_at` (2024-05-01). The reconciliation script's dry run proposed exactly the one currently provable completion; `--apply` recorded it; a second `--apply` recorded nothing (alreadyStored=1). Ten concurrent executions of the exact `recordEarnedBadges` call sequence against the real database produced exactly one row, earned, with `earned_at` set.

#### Limitations

- Earn-time recording runs in the existing fire-and-forget async block next to notifications. A process crash in the narrow window between the beer-log write and that block would lose the earn-time record; the read-path write-through then records it on the next badge read only if membership still shows the completion at that time. Making the record part of the beer-log transaction is the follow-up if that window matters.
- Baseline note: with the shared node_modules' stale generated Prisma client (built from the admin repo's schema), 4 Discovery suites fail to compile on the untouched branch. Regenerating the client from this repo's schema with the locally cached engines makes the full baseline pass (80 tests). The regeneration changes no tracked files.
- `prisma migrate diff` could not be used offline (see Migration), so the migration SQL is hand-written and disposable-DB-verified rather than generator-produced.
