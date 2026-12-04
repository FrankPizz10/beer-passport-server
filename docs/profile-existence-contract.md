# Profile-existence contract (P0.9)

The contract the mobile app relies on to distinguish "this verified
identity has no profile yet" (recoverable: route to profile
completion) from "this token is not valid" (not recoverable). Added
with the P0.9 social sign-in review fixes; the mobile side is
documented in the app repo's `docs/auth-and-account-deletion.md`.

## The route

`GET /api/userbyuid` returns the profile row of the identity the
request's Firebase ID token belongs to. It takes no UID input: the
row is bound to the token, exactly as before this change. Nothing
about which row a token can read has changed.

## The three unambiguous answers

| Situation                                          | Response                          |
| -------------------------------------------------- | --------------------------------- |
| Verified token, profile row exists                 | `200` + the row                   |
| Verified token, no profile row for that UID        | `404 { Error: "User not found" }` |
| Missing, malformed, or unverifiable token          | `401`                             |

## How it is implemented

`decodeUserToken` (`src/Middleware/authUsers.ts`) verifies the
token, then looks up the profile row. A verified identity with no
row is passed through ONLY for:

- `POST /api/users` (registration, pre-existing exemption), and
- `GET /api/userbyuid` / `GET /userbyuid` (the self-profile read,
  added by this change).

For the self-profile read the middleware leaves `res.locals.user`
null (and `res.locals.firebaseUid` set); the handler answers 404
instead of dereferencing a row. Every other route keeps the previous
behavior exactly: a verified-but-rowless identity gets 401, and no
route's authorization is weakened. A token can never learn anything
about another UID's profile: the read is bound to the token's own
UID and ignores any client-supplied identifier.

Covered by `test/Middleware/authUsers.test.ts` (exemption scope) and
`test/Routes/userbyuid.contract.test.ts` (the real middleware in
front of the real router over HTTP).

## Backwards compatibility

The app version in the field is unaffected: it never reaches this
route with a rowless identity in a way whose behavior changed for
the worse (its reads for identities WITH rows are byte-identical),
and all other routes behave exactly as before.

## Follow-up: Apple token revocation (server prerequisite)

Client-side account deletion removes the Firebase identity, which
unlinks the Apple provider from the account. Full Apple token
revocation is a separate, server-side operation this system does
not yet perform:

- Endpoint: `POST https://appleid.apple.com/auth/revoke`
  (`token` = the user's Apple refresh or access token,
  `token_type_hint` accordingly), authenticated with a `client_id`
  (the app's Services ID) and a `client_secret` — a short-lived JWT
  signed with the Sign in with Apple private key (`.p8`) issued in
  the Apple Developer account.
- Neither a Services ID credential set nor the private key exists in
  this system today, and the Apple tokens are not persisted
  server-side; both are prerequisites before revocation can be
  implemented.
- When implemented, revocation belongs in the account-deletion
  sequence on the server, after the backend account deletion is
  accepted and before (or alongside) the client deletes the Firebase
  identity, so a failed revocation can be surfaced and retried
  rather than silently skipped.

Tracked as a server/provider prerequisite follow-up; no client-side
substitute exists and none should be improvised.
