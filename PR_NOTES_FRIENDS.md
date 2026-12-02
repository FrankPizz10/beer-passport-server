### Friend pair symmetry fixes + legacy follows transition review

Branch `friends/pair-symmetry-and-legacy-review` from release/2.0 (c5d49a3).
Part 1 fixes genuine pair-symmetry bugs in the friends read/delete paths,
proven by a new live test suite that fails on the old code and passes on
the fix. Part 2 is documentation only: how legacy friendships were
created, and the proposed transition if friendships are ever mapped to
Instagram-style approved follows (docs/friendship-follows-transition.md),
which awaits Frank's decision. No model change, no migration, no status
columns, no access-semantics change anywhere in this branch.

#### The bugs (all one root cause)

A friendship is ONE stored row naming two users, but every read/delete
path except add only matched the caller in the `user_1` column:

- `getFriendsByUserId` (src/DBclient/userclient.ts): `where: { user_1: user_id }`.
  Listing showed only friendships where the caller was stored as user_1.
- `GET /api/friends/:user2` (src/Routes/friends.ts): the is-friend check
  only matched pairs where the caller was user_1.
- `GET /api/notfriends`: excluded only pairs where the caller was user_1,
  so your actual friend was still offered to you as a non-friend whenever
  you were user_2.
- `DELETE /api/friends/:user2`: `deleteMany` on `{ user_1: caller, user_2: target }`
  only. The user_2 party could not end the friendship at all (silently
  deleted 0 rows and returned success).

This is not an edge case: since the PostgreSQL port (2026-10-27), pairs
are stored in canonical order (user_1 < user_2, CHECK constraint
friends_user_order_check, audit F-1), so for EVERY pair, the larger-id
user could not list, check, or remove the friendship. MySQL-era rows
could additionally be stored in either order (see Part 2), which flips
which side is broken. `addFriend` already normalized ordering (Phase 0,
F-6) and was not changed.

#### The fixes (route/DB layer only, response shapes preserved)

- `getFriendsByUserId`: matches `OR: [{ user_1 }, { user_2 }]`, includes
  both user relations with the unchanged F-3 projection
  ({ id, user_name, private }), and normalizes each row so the nested
  `users_friends_user_2Tousers` object always carries the OTHER party,
  the shape the mobile client already reads. Row scalars stay truthful.
- Is-friend check: the users query now accepts a pair in either
  orientation (target as user_2 with caller as user_1, OR target as
  user_1 with caller as user_2). Same response shape and projection.
- Not-friends: excludes pairs in either orientation.
- Delete: `deleteMany` over both orientations; either party can end the
  friendship. Response shape ({ count }) unchanged.

One existing assertion was updated: test/DBClient/userclient.test.ts
pinned `where: { user_1: 7 }` for getFriendsByUserId, i.e. it encoded
the bug. It now pins the symmetric OR where; all F-3 projection
assertions in that test are unchanged. A mocked normalization test was
added beside it. No other existing test was modified.

#### Symmetry test matrix (new live suite)

test/Routes/friendsPairSymmetry.live.test.ts runs the real router, the
real DB client, and a real PrismaClient over HTTP against a disposable
PostgreSQL 16, gated on FRIENDS_LIVE_DB=1 (the repo's live-test
convention, cf. test/Discovery/conformance.live.test.ts). Pairs are
seeded directly in BOTH stored orderings; for each ordering it tests
listing from both sides, listing field projection, is-friend check from
both sides, not-friends exclusion from both sides, and removal initiated
by each side (verifying the pair is gone for both afterwards). Add flows
cover: add by smaller-id and larger-id user (one canonical row, visible
from both sides), duplicate adds in both orderings (no second row; both
rejected with the existing documented 400 "Cannot add friend"), self-add
(400, nothing stored), nonexistent user (add 400; check and removal are
empty no-ops).

Results, untouched code -> fixed code:

| Suite run | Before | After |
| --- | --- | --- |
| Live, db-push DB (no ordering CHECK; legacy orderings seedable), 18 tests | 12 failed / 6 passed | 18 passed |
| Live, db-push DB + friends_user_order_check added, canonical subset, 12 tests | (same code paths failing as above) | 12 passed, 6 legacy skipped by design |
| Mocked friends + userclient suites | 10 passed | 11 passed (1 new test) |

The 6 before-passes were removal by the user_1 side (the one working
direction) and the duplicate/self/nonexistent edges, which were already
consistent. The reversed-pair seed was verified to be REJECTED by the
CHECK constraint on the constrained database, which is why the legacy
blocks are gated on FRIENDS_LIVE_LEGACY=1 and only run against the
db-push database: `prisma db push` cannot model the manual constraint
(prisma/schema.prisma header, init migration), which is also what makes
that database a faithful stand-in for MySQL-era storage. A full
`prisma migrate deploy` run was also performed: it applied the init
migration including friends_user_order_check (verified in pg_constraint)
but cannot complete in this sandbox because the discovery migration
needs the pg_trgm extension, which the scratch PostgreSQL build lacks;
that is an environment limit, not a code result.

Reproducing the live runs: start a disposable PG16, create a database,
run `npx prisma db push` with DATABASE_URL set (plus
PRISMA_MIGRATION_ENGINE_BINARY / PRISMA_QUERY_ENGINE_LIBRARY pointing at
cached engines, as engine downloads are blocked in this environment),
then
`FRIENDS_LIVE_DB=1 FRIENDS_LIVE_LEGACY=1 npx jest test/Routes/friendsPairSymmetry.live.test.ts`.

#### Part 2: legacy creation evidence (summary; full doc linked below)

Verified from git history and code:

- The add flow has been unilateral since its introduction (c786514,
  2023-09-06): one POST, one raw insert of the pair in caller order, no
  request or acceptance step in any version since. The added party got
  an after-the-fact NEW_FRIEND notification (49258a6), which has no
  approve/decline path.
- The friends model has never had a status or consent fields
  (30849f9, 2023-08-24; shape unchanged since).
- Canonical ordering and the CHECK constraint arrived only with the
  PostgreSQL port (2026-10-27, F-1); before that, pairs could be stored
  in either order and the same pair could exist in both orders
  (db-recovery workstream status, 2026-11-21).
- users.private is currently enforced nowhere (F-4, deferred by CTO
  decision 2026-11-21), so today a friendship grants no private access;
  the trade-off in the transition doc is about the moment enforcement
  is switched on.

Frank's position, reflected in the doc: a legacy unilateral add is NOT
evidence that the other person approved a private follow.
docs/friendship-follows-transition.md lays out what silently mapping
legacy pairs to approved follows would grant (including access for the
initiator of a unilateral add over the other party's private content),
four options (grandfather the list with follows starting empty; convert
pairs to pending requests; treat pairs as approved follows, with the
privacy cost stated plainly; and a hybrid adding an owner review prompt
when an account goes private), what each does to visible friend lists
vs private access as separate concepts, and a recommendation (hybrid,
falling back to grandfather-the-list) labeled as awaiting Frank's
decision. None of it is implemented, and no Part 1 change alters access
semantics: the fixes only make the EXISTING mutual-friend behavior work
from both sides of a pair.

#### Verified facts vs assumptions

Verified: the one-column queries and their failure modes (live suite
against untouched code); the fix behavior (same suite after); the
constraint's existence and effect (init migration SQL, pg_constraint,
rejected insert); the legacy creation flow (git history cited in the
transition doc); the baseline and final gate counts below.
Assumptions, not verified: anything about production data volumes (the
MySQL data has not been migrated yet per the db-recovery status, so
counts of legacy/reversed/duplicate pairs are unknown); that the mobile
client reads only the nested user object and row ids from the list
response (per the F-3 code comment; the client repo was not re-read for
this pass).

#### Test report

- Baseline, untouched branch: friends + userclient suites 10 passed;
  full server suite 80 passed / 21 skipped / 0 failed.
- After: friends + userclient suites 11 passed; full server suite
  81 passed / 39 skipped / 0 failed (delta is the new gated live suite,
  skipped without its env vars, plus the new mocked test). Live suite:
  18/18 on the db-push database, 12/12 canonical subset on the
  constrained database, run locally against disposable PostgreSQL 16.
- `npx tsc --noEmit`: clean.
- Recurring suites stay in CI as today; the live suite is opt-in via
  env vars, matching the existing live conformance suite, because CI
  has no database.
