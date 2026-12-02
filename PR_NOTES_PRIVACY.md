### Private accounts: Instagram-style enforcement (finding F-4)

`users.private` has existed in the schema (Boolean, default false) but was enforced nowhere. This PR implements Frank's product decision of Dec 1, 2026: every legacy user is public by default; existing friendship pairs count as approved follows and stay approved if a user later switches to private; only new requests made after the switch require approval. Public profiles remain viewable; a private user's activity is visible only to themself and approved follows. Backend only: no frontend changes, no deployment changes, no production data access.

### Audit: every route that can expose one user's data to another

All `/api` routes sit behind `decodeUserToken` (authenticated caller) per src/index.ts. "Activity" below means tried/liked beers and badge history. Basic identity is the F-3 set { id, user_name, private }.

| Endpoint | Whose data | Decision | Reason |
| --- | --- | --- | --- |
| GET /api/users/:id | user_name of any user | Leave public | Basic identity only |
| GET /api/users | { id, user_name, private } of all users | Leave public | Basic identity only |
| GET /api/userbyname/:user_name | { id, user_name, private } | Leave public | Basic identity only |
| GET /api/userbyuid/ | Caller's own full row | Owner-only already | Keyed by the caller's uid |
| POST /userexists/ | Existence booleans | Leave | No profile or activity data |
| POST /api/users, PATCH /api/users/email, DELETE /api/users/ | Caller's own account | Own-account only | Self-writes; the new privacy toggle joins this group |
| GET /api/userbeers/:id | Any user's beer log | **Enforce (new 403)** | Activity |
| GET /api/triedbeers/:id | Any user's tried beers | **Enforce (new 403)** | Activity |
| GET /api/likedbeers/:id | Any user's liked beers | **Enforce (new 403)** | Activity |
| GET /api/userbeers/count | Caller's own counts | Owner-only already | Hardcoded to the caller id |
| GET /api/userbeer/:beer_id | Caller's own row | Owner-only already | Hardcoded to the caller id |
| POST /api/userbeers, DELETE /api/userbeers/:beer_id | Caller's own log writes | Own-account only | No other user's data |
| GET /api/toplikedbeers/ | Beer ids with global like counts | Leave public | Aggregate only: groupBy beer_id, no user ids or per-user attribution. Private users' likes count toward global totals, as like counts do on Instagram |
| GET /api/userbadges/ | Caller's own badges | Owner-only already | Hardcoded to the caller id |
| GET /api/userbadges/completedcount | Caller's own badge count | Owner-only already | Hardcoded to the caller id. No by-id count endpoint exists |
| GET /api/userbadges/:id | Any user's badge list | **Enforce (new 403)** | Activity |
| GET /api/friends/ | Caller's own friend list (F-3 projection) | Owner-only already | Keyed by the caller id |
| GET /api/friends/:user2 | F-3 basic info, only if a pair with the caller exists | Leave | Basic identity; confirms an existing pair, exposes no activity |
| GET /api/notfriends | F-3 basic info of non-friends | Leave public | Basic identity only, no activity fields |
| POST /api/friends/:user2 | Creates a pair | **Modified** | Becomes a follow request for private targets (below) |
| DELETE /api/friends/:user2 | Removes the caller's pair | **Extended** | Also cancels the caller's pending outgoing request; response unchanged |
| GET /api/notifications, GET /api/notifications/unviewed, POST /api/notifications/view, POST /api/notification-token | Caller's own notifications and token | Owner-only already | All keyed by the caller id |
| GET /api/collections, /api/collections/:id, /api/collections/name/:name, /api/collections/:id/beers, /api/collectionbeer/:collection_id/:beer_id, /api/beers*, /api/breweries*, /api/categories* | Catalog data | Leave public | No user data |
| /admin/* | Full user rows | Unchanged, out of scope | Separate admin surface behind decodeAdminToken, not the mobile API |
| /secure/* | Catalog data | Leave | API-key surface, no user data |
| /api/v1 discovery routes | Catalog discovery and review tooling | Leave | No per-user activity data |

### Design

Schema (one new table, one enum value; migration `20261202000001_follow_requests`):

- `follow_requests { id, requester_id, target_id, created_at, updated_at }` with `@@unique([requester_id, target_id])` and FKs to users with onDelete Cascade. A row means pending and nothing more: approval deletes the row and creates the friends pair; decline or requester cancel deletes the row. No status column, deliberately, so a request can never be read as consent.
- `NotificationType` gains `FOLLOW_REQUEST` (additive; existing values untouched).
- No change to `users.private` and no data migration: the existing default false is the legacy rule.

Guard (new file src/DBclient/privacy.ts): `canViewUserActivity(viewerId, ownerId)` returns true when the viewer is the owner, the owner is public, or a friends pair exists. The pair check (`getFriendPair` / `usersAreFriends`) OR-matches both stored orientations, so it is correct for canonical and MySQL-era rows alike. A pending follow request grants nothing. If the owner does not exist, the guard allows and the endpoint keeps its legacy empty-result behavior rather than inventing a new error for an id with no data.

Enforcement is at the route layer, where caller identity exists: GET /api/userbeers/:id, GET /api/triedbeers/:id, GET /api/likedbeers/:id, and GET /api/userbadges/:id return **403 { Error: 'This account is private' }** for a private non-follow. Denials are explicit 403s, never silently emptied arrays. The guard runs before any data fetch, so owner and public-user responses are byte-for-byte unchanged, and PR #50's durable badge semantics are untouched (the guard only decides whether the badge client is called at all).

Add flow (POST /api/friends/:user2), in order: invalid id and self-add keep today's 400s. A nonexistent target keeps today's 400 { Error: 'Cannot add friend' }. An existing pair keeps today's 400 { Error: 'Cannot add friend' } (previously produced by the pair unique constraint). A public target follows today's flow exactly (pair created, NEW_FRIEND notification, push, 200 with the friends row). A private target with no pair creates a follow_requests row instead, notifies the target (notifications upsert with type FOLLOW_REQUEST, message "<name> requested to follow you", plus an Expo push titled "Follow Request" when the target has a token, mirroring the NEW_FRIEND pattern), and returns the request row. A repeat request while one is pending is idempotent: same row, no duplicate, no error.

Request management (new, caller is the target):

- GET /api/friends/requests: the caller's incoming pending requests, oldest first, each row carrying the requester in the F-3 projection under `requester`.
- POST /api/friends/requests/:requesterId/approve: creates the pair via the existing addFriend (canonical ordering, respecting friends_user_order_check), deletes the request, and sends the requester the existing NEW_FRIEND notification and push. If the pair already exists, approval still clears the request and returns the pair. No pending request: 404 { Error: 'Follow request not found' }.
- POST /api/friends/requests/:requesterId/decline: deletes the request, creates nothing, returns the deleteMany result { count }. No pending request: same 404.
- Requester cancel: DELETE /api/friends/:user2 now also deletes the caller's pending outgoing request to that user, so withdrawing a request uses the remove-friend call the client already has. The response stays the friends deleteMany result.

Privacy toggle (new): PUT /api/users/me/privacy with body { private: boolean } updates only the caller's row (there was no general self-update route; PATCH /api/users/email is email-only) and returns the F-3 projection { id, user_name, private }. A missing or non-boolean value is 400 { Error: 'Missing private' }. Switching to private changes nothing about existing pairs (they stay approved follows) and switching to public does not auto-approve pending requests (they stay pending until approved or declined).

### How the legacy rule is implemented

- Legacy users are public: `users.private` already defaults to false, so every existing user is a public row with no backfill and no migration.
- Existing pairs are approved follows: the guard treats any friends pair as an approved follow, and the toggle never touches the friends table, so pairs formed while public survive a switch to private.
- Only new requests after the switch need approval: the only path that creates a follow_requests row is a POST add against a private target with no existing pair, and the only path from a request to a pair is the target's explicit approve. Nothing else infers consent.

### API changes (unavoidable, flagged)

1. POST /api/friends/:user2 against a private target: was 200 with a friends row (pair created immediately); now **202 with the follow_requests row** and no pair until approval. Public targets are unchanged.
2. The four gated activity endpoints above now return **403 { Error: 'This account is private' }** for private non-follows instead of 200 with data. Owner, approved-follow, and public-owner responses are unchanged.
3. New endpoints: GET /api/friends/requests, POST /api/friends/requests/:requesterId/approve, POST /api/friends/requests/:requesterId/decline, PUT /api/users/me/privacy.
4. New notification type FOLLOW_REQUEST (additive enum value; notification row shape unchanged).
5. DELETE /api/friends/:user2 additionally cancels the caller's pending outgoing follow request; its response shape is unchanged.

### Test report

New tests (mocked-Prisma / in-memory fake style matching the existing suites; the shared fake is test/privacyFake.ts):

- test/DBClient/privacy.test.ts (11 tests): guard allows owner, public owner, and legacy-default user; allows an approved follow with the pair stored in canonical AND legacy reversed orientation; denies a non-follow; a pending request grants nothing; nonexistent owner keeps legacy fall-through; usersAreFriends matches both orientations and is false with no pair.
- test/Routes/privacy.test.ts (24 tests), real routers + real guard + real userclient over the fake: add flow (public target creates the pair immediately; private target creates a request, no pair, and a FOLLOW_REQUEST notification; repeat request idempotent; existing pair and nonexistent target keep the 400s); request management (list with the exact F-3 requester projection; non-target sees an empty list; approve creates exactly one canonical pair and clears the request; approve and decline with no pending request are clean 404s; decline creates no pair; requester cancels via DELETE); enforcement (private non-follow gets 403 on tried beers, liked beers, the beer log, and badge history, with the badge client never called; approved follow and owner get 200; the owner payload matches the seeded rows exactly; public and legacy-default users stay viewable); toggle (persists for the caller only and returns the F-3 projection; existing pairs stay approved after a switch to private while strangers are denied; missing or non-boolean body is 400).
- Existing suites updated only where the new flow changes their mocks: test/Routes/friends.test.ts (pair-check findFirst and target lookup in the mocked surface) and test/Routes/userbadges.test.ts (privacy guard mocked to allow, pinning the legacy wire shapes). Every other suite is untouched, including PR #50 badge durability and the PR #49 pair-symmetry tests. The env-gated live suite (friendsPairSymmetry.live.test.ts) was not run here; its expectations remain compatible because public-target adds, duplicate 400s, and self/nonexistent 400s are all preserved.

Gate results:

- `npm run build` (tsc): clean.
- `npm test -- --runInBand` (full suite): 13 suites passed, 4 skipped (env-gated live); **138 tests passed, 39 skipped, 0 failed**.
- `npx eslint` over all 11 changed/new .ts files: clean (one prettier --fix pass on 3 files; naming-convention and no-explicit-any pass as written).
- `prisma validate`: OK. The client was regenerated offline with the repo's pinned engines from local caches (PRISMA_QUERY_ENGINE_LIBRARY / PRISMA_MIGRATION_ENGINE_BINARY), the same pattern as prior PRs, because engine downloads are proxy-blocked in this environment.
- Migration verified on a disposable PostgreSQL 16.2: the init migration plus 20261202000001_follow_requests apply cleanly in order; a duplicate request violates unique_follow_request_pair; deleting a user cascades their follow_requests rows; a notification with type FOLLOW_REQUEST inserts. (`prisma migrate diff` itself cannot run offline with the cached schema engine, the same known limitation recorded in the PR #50 notes; the SQL follows the init migration's generated style and was verified by applying it.)

### Open questions

None blocking. Two judgment calls are flagged for review: (1) GET /api/toplikedbeers/ stays public because it exposes beer ids and global counts with no user attribution; if Frank wants private users' likes excluded from global counts, that is a follow-up change to getTrendingBeers. (2) Activity reads for a nonexistent user id keep the legacy 200-with-empty-result behavior instead of a new error, since there is no data to protect.
