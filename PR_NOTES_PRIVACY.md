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

Add flow (POST /api/friends/:user2), in order: invalid id and self-add keep today's 400s. The rest of the decision runs as ONE transaction serialized on the target account's users row (see "Review fixes" below): a nonexistent target keeps today's 400 { Error: 'Cannot add friend' }. An existing pair keeps today's 400 { Error: 'Cannot add friend' } (previously produced by the pair unique constraint). A public target follows today's flow exactly (pair created, NEW_FRIEND notification, push, 200 with the friends row). A private target with no pair creates a follow_requests row instead, notifies the target (notifications upsert with type FOLLOW_REQUEST, message "<name> requested to follow you", plus an Expo push titled "Follow Request" when the target has a token, mirroring the NEW_FRIEND pattern), and returns the request row. A repeat request while one is pending is idempotent: same row, no duplicate, no error, and no second notification or push (see "Review fixes").

Request management (new, caller is the target):

- GET /api/friends/requests: the caller's incoming pending requests, oldest first, each row carrying the requester in the F-3 projection under `requester`.
- POST /api/friends/requests/:requesterId/approve: consumes the request and creates the pair (canonical ordering, respecting friends_user_order_check) in one transaction, then sends the requester the existing NEW_FRIEND notification and push. If the pair already exists, approval still clears the request and returns the pair. No pending request: 404 { Error: 'Follow request not found' }.
- POST /api/friends/requests/:requesterId/decline: deletes the request, creates nothing, returns the deleteMany result { count }. No pending request: same 404.
- Requester cancel: DELETE /api/friends/:user2 now also deletes the caller's pending outgoing request to that user, so withdrawing a request uses the remove-friend call the client already has. The response stays the friends deleteMany result.

Privacy toggle (new): PUT /api/users/me/privacy with body { private: boolean } updates only the caller's row (there was no general self-update route; PATCH /api/users/email is email-only) and returns the F-3 projection { id, user_name, private }. A missing or non-boolean value is 400 { Error: 'Missing private' }. Switching to private changes nothing about existing pairs (they stay approved follows) and switching to public does not auto-approve pending requests (they stay pending until approved or declined).

### Review fixes: concurrency hardening

Three findings from review are fixed in this update. No response shapes or status codes change; no new migration was needed.

1. **Toggle race (an add could create an unapproved pair for an account that just went private).** The serialization point is the target account's own `users` row. An internal helper (`lockUserRow` in src/DBclient/userclient.ts) runs `SELECT id FROM users WHERE id = ? FOR UPDATE` inside a transaction, holding the row lock until commit. `updateUserPrivacy` locks the caller's row before applying the flag, and the add-friend decision (`addFriendOrFollowRequest`) runs entirely in one transaction that first locks the TARGET row, then re-reads the target's `private` flag and `notification_token`, checks for an existing pair on the transaction client, and writes either the pair or the follow request. A toggle therefore commits either entirely before or entirely after any add decision against the same account: the interleaving that produced the unapproved pair (add reads public, toggle commits private, add writes pair) is no longer possible. Approval does not take this lock: approval is itself the consent, and finding 2 governs its atomicity.
2. **Approve/decline exclusivity.** Approval (`approveFollowRequest`) is one transaction whose first step is the atomic consume: `follow_requests.deleteMany` on the (requester_id, target_id) key. A count of 0 aborts with the existing 404 outcome and creates nothing; a count of 1 proceeds to create the pair in the same transaction, so consumption and pair creation commit or roll back together. Decline is the same single deleteMany statement on its own. Under ReadCommitted, a DELETE whose row is locked by a concurrent transaction waits and then re-evaluates its predicate against the committed state, so exactly one of approve/decline can observe the row: if decline wins, approval's deleteMany affects 0 rows and no friendship is created; if approval wins, decline reports not-found and the pair stands. The requester-cancel path (DELETE /api/friends/:user2) already consumed the outgoing request through a single deleteMany, so it needed no change: it composes with the same rule, and an approval racing a cancel likewise resolves to exactly one winner.
3. **Repeat requests are silent.** The add transaction reports whether the follow request was newly created (find-or-create under the row lock). The route sends the FOLLOW_REQUEST notification upsert and the push only when the flag is true. A repeat while a request is pending still returns the existing row with 202, but it no longer re-upserts the notification (which bumped `updated_at` and so counted as a fresh notification) and no longer re-sends the push.

The pair insert itself is now one shared helper (`createFriendPair`, parameterized by client) used by `addFriend`, the add decision, and approval, so canonical ordering is written identically on every path.

Regression coverage for the three findings:

- Fake level (test/Routes/privacy.test.ts): two identical requests to a private target with a push token produce exactly one notification upsert and exactly one push; approve after decline returns 404 and creates no pair; decline after approve returns 404 and the pair stays; an add made after the target toggles to private creates a request, not a pair (the sequential form of finding 1; pair survival across a toggle was already pinned).
- Live level (test/Routes/privacyConcurrency.live.test.ts, new, env-gated on PRIVACY_LIVE_DB=1, real Prisma + real routers against a disposable PostgreSQL): (a) approve and decline fired concurrently for the same pending request over 5 fresh rounds: exactly one returns 200, the other 404, the request is gone, and a pair exists if and only if approval won; (b) a test-held transaction locks the target's users row FOR UPDATE and flips the flag inside it: an add started during the hold does not settle within 300 ms, and after the hold commits it resolves as a follow request (202, request row, no pair) when the commit made the account private, and as a pair (200, pair row, no request) when the commit left it public. The suite passed 3 of 3 tests on each of three consecutive runs against the disposable database.

### Review fixes: async error handling

A further review round found that failures inside the new async follow-request routes could neither answer the client nor reach monitoring. Two independent gaps caused it, and both had to be fixed together:

1. **The Sentry error handler was registered before the routes.** src/index.ts mounted `Sentry.Handlers.errorHandler()` ahead of bodyParser and every route registration. Error middleware only sees errors forwarded by handlers registered before it, so in that position it could never receive a route error.
2. **Express 4 does not forward rejected promises.** The PR #51 handlers were bare async functions (or caught errors only to mask them locally), so a database rejection became an unhandled rejection: the request hung and Sentry saw nothing. Moving the middleware alone would have changed nothing without forwarding, and forwarding alone would have had no live error handler to land on.

The fix:

- **src/index.ts:** the request and tracing handlers stay first, unchanged. The Sentry error handler moved to immediately after the last route mount, and a final error responder follows it: Sentry captures the error and forwards it, the responder answers **500 { Error: 'Something went wrong' }**, the API's existing generic body (the same one the privacy toggle used to return directly), never the raw error, its message, or its stack. If headers are already sent, the responder delegates onward instead of answering twice.
- **The PR #51 routes forward with next(err):** explicit try/catch now wraps GET /api/friends/requests, POST /api/friends/requests/:requesterId/approve, POST /api/friends/requests/:requesterId/decline, POST /api/friends/:user2 (the add flow, including its post-transaction notification work), DELETE /api/friends/:user2 (the cancel-a-request path), and PUT /api/users/me/privacy. No success-path response changes, and the domain outcomes are untouched: guards still answer their 400s, a missing pending request still answers 404, an existing pair still answers the 400. Only thrown infrastructure failures move, from hang, console.log, or local masking to the monitored safe 500. Two masked cases are worth naming: approve failures previously returned 400 { Error: 'Cannot approve follow request' }, and add-transaction failures previously returned 400 { Error: 'Cannot add friend' }; the domain rejections that once shared those responses are explicit outcomes now, so anything thrown there is infrastructure and forwards.
- **Post-transaction notification semantics:** in the add flow (and in approve), the notification upsert and push run after the pair/request transaction has committed. A failure there is forwarded like any other (safe 500, captured by Sentry) and deliberately rolls nothing back: the write is durable, and a client retry is safe because every add path is idempotent. An existing pair answers the existing 400, an existing pending request answers 202 without re-notifying, and a repeated approve answers 404.
- **Scope:** route files that predate PR #51 keep their current behavior even where they share the bare-async pattern (including the older friends handlers: own list, is-friend check, not-friends). The middleware move positions the app to forward them the same way in a later pass; this update only fixes the routes PR #51 added or modified.

Regression coverage:

- test/Routes/privacyErrorHandling.test.ts (6 tests, new): the real friends and users routers mounted with a recording error middleware standing in for the production Sentry-plus-responder wiring. Forced database failures on the requests list, decline, approve, and the privacy toggle each return the safe generic 500 with the internal message absent from the body, deliver the original error instance to the error pipeline, and leave the underlying state untouched. A notification failure after the add transaction commits returns the safe 500 with the committed follow request still standing, and the same on the pair path with the pair still standing.
- test/QA/indexErrorWiring.test.ts (3 tests, new): a source pin on src/index.ts asserting the Sentry error handler is registered exactly once, after the last route mount, with the final error responder after it, and the request/tracing handlers still ahead of the routes.
- The env-gated live concurrency suite was re-run for real after this change (disposable PostgreSQL 16.2, full migration chain via `prisma migrate deploy`, `prisma migrate status` up to date): **3 passed, 0 failed, on three consecutive runs**, so the concurrency hardening is intact.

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
- test/Routes/privacy.test.ts (28 tests), real routers + real guard + real userclient over the fake: add flow (public target creates the pair immediately; private target creates a request, no pair, and a FOLLOW_REQUEST notification; repeat request idempotent; repeat request sends no second notification upsert and no second push; existing pair and nonexistent target keep the 400s); request management (list with the exact F-3 requester projection; non-target sees an empty list; approve creates exactly one canonical pair and clears the request; approve and decline with no pending request are clean 404s; decline creates no pair; approve after decline is a 404 with no pair; decline after approve is a 404 with the pair intact; requester cancels via DELETE); enforcement (private non-follow gets 403 on tried beers, liked beers, the beer log, and badge history, with the badge client never called; approved follow and owner get 200; the owner payload matches the seeded rows exactly; public and legacy-default users stay viewable); toggle (persists for the caller only and returns the F-3 projection; existing pairs stay approved after a switch to private while strangers are denied; an add made after a switch to private creates a request, not a pair; missing or non-boolean body is 400).
- test/Routes/privacyConcurrency.live.test.ts (3 tests, env-gated on PRIVACY_LIVE_DB=1): the concurrency proofs for the review fixes, detailed in "Review fixes" above. Passed 3 of 3 on three consecutive runs against a disposable PostgreSQL 16.2 provisioned with the full migration chain.
- test/Routes/privacyErrorHandling.test.ts (6 tests): forced database/notification failures in the PR #51 routes return the safe generic 500, reach a recording stand-in for the error pipeline with the original error intact, and leave committed writes standing; detailed in "Review fixes: async error handling" above.
- test/QA/indexErrorWiring.test.ts (3 tests): source pin on the src/index.ts error pipeline order (Sentry error handler after the routes, final responder after it, request/tracing handlers still first).
- Existing suites updated only where the new flow changes their mocks: test/Routes/friends.test.ts (the add decision now runs inside addFriendOrFollowRequest's transaction, so its outcome is the mocked surface; the self-add and non-numeric guards still never reach the DB layer) and test/Routes/userbadges.test.ts (privacy guard mocked to allow, pinning the legacy wire shapes). Every other suite is untouched, including PR #50 badge durability and the PR #49 pair-symmetry tests. The env-gated live suite (friendsPairSymmetry.live.test.ts) was not run here; its expectations remain compatible because public-target adds, duplicate 400s, and self/nonexistent 400s are all preserved.

Gate results (updated for the review fixes):

- `npm run build` (tsc): clean.
- `npm test -- --runInBand` (full suite): 15 suites passed, 5 skipped (env-gated live); **151 tests passed, 42 skipped, 0 failed**.
- `npx eslint` over all 15 changed/new .ts files: clean (prettier --fix passes on the re-wrapped handlers; naming-convention and no-explicit-any pass as written).
- Live concurrency suite run for real (PRIVACY_LIVE_DB=1, disposable PostgreSQL 16.2): **3 passed, 0 failed**, three consecutive runs; re-run after the async error handling update with the same result.
- `prisma validate`: OK. The client was regenerated offline with the repo's pinned engines from local caches (PRISMA_QUERY_ENGINE_LIBRARY / PRISMA_MIGRATION_ENGINE_BINARY), the same pattern as prior PRs, because engine downloads are proxy-blocked in this environment.
- Migration verified on a disposable PostgreSQL 16.2: the init migration plus 20261202000001_follow_requests apply cleanly in order; a duplicate request violates unique_follow_request_pair; deleting a user cascades their follow_requests rows; a notification with type FOLLOW_REQUEST inserts. (`prisma migrate diff` itself cannot run offline with the cached schema engine, the same known limitation recorded in the PR #50 notes; the SQL follows the init migration's generated style and was verified by applying it.)
- Migration chain re-verified for the review fixes (no new migration): on a fresh disposable database, `prisma migrate deploy` applies all 9 migrations including 20261202000001_follow_requests, and `prisma migrate status` reports "Database schema is up to date!" with no drift. (The scratch PostgreSQL build lacks pg_trgm, which the discovery_search migration needs; the extension files from the same-version 16.2 build in the pilot workstream were copied into the disposable install so the full chain could apply end to end.)

### Open questions

None blocking. Two judgment calls are flagged for review: (1) GET /api/toplikedbeers/ stays public because it exposes beer ids and global counts with no user attribution; if Frank wants private users' likes excluded from global counts, that is a follow-up change to getTrendingBeers. (2) Activity reads for a nonexistent user id keep the legacy 200-with-empty-result behavior instead of a new error, since there is no data to protect.
