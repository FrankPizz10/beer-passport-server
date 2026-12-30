# Artwork review API (D5b.1)

Base: `/admin/artwork`. Send a Firebase ID token as
`Authorization: Bearer <token>`. The server verifies the token, requires an
existing user, and checks the current `admin_access_grants` row or the configured
`ADMIN_OWNER_UID`. A custom claim does not grant access. Missing owner
configuration or an unavailable authorization database fails closed. The
verified UID supplies all audit identities. Never send actor or permission
fields.

Administrators and the owner can inspect the library and request previews.
Only the owner can register policies, ingest, approve, change lifecycle state,
or create/publish/withdraw/restore assignments. This follows the admin
application's owner write convention. Admin authorization is checked on every
request. Preview URLs are bearer credentials: anyone holding one can use it
until expiry, even after access is revoked or an assignment is withdrawn.
Responses use `Cache-Control: no-store`.

## Routes

All bodies are JSON. IDs are positive PostgreSQL integers unless specified.
Unknown body fields are rejected. Dates are ISO strings. Revision values are
decimal strings.

| Method and path | Permission | Request | Response |
|---|---|---|---|
| GET /assets?after=ID&limit=50 | admin | optional cursor, limit 1–100 | `{results: Asset[], next: number\|null}` |
| GET /assets/:id | admin | — | Asset with version summaries, assignments and latest 100 lifecycle events |
| GET /versions/:id | admin | — | Version with asset, policy ID/hash, variants, derivative metadata, assignments and latest 100 lifecycle events |
| GET /policies/:id | admin | — | `{id, sha256, document, registered_by, created_at}` |
| POST /policies | owner | `{sha256}` | `{id, sha256}` (201) |
| POST /ingest | owner | `{policyId, submissions: {day?, night?, transparent?, other?}}` | `{assetId, versionId, reused}` (201) |
| POST /derivatives/:id/preview | admin | `{}` | `{url, expiresIn: 120}` |
| POST /versions/:id/approve | owner | `{}` | `{revision}` |
| POST /versions/:id/retire | owner | `{}` | `{revision}` |
| POST /versions/:id/restore | owner | `{}` | `{revision}` |
| POST /assets/:id/retire | owner | `{}` | `{revision}` |
| POST /assets/:id/restore | owner | `{versionId}` | `{revision}` |
| POST /assignments | owner | `{assetId, versionId, target: {type, id}, placement?, exceptionReason?}` | draft assignment (201) |
| GET /assignments/current?targetType=beer&targetId=12&role=scene | admin | exact typed target and role | `{current: AssignmentSummary\|null}` |
| GET /assignments/:id | admin | — | assignment with ordered events |
| POST /assignments/:id/preview | admin | `{derivativeId}` | `{url, expiresIn: 120}` for a currently published pin |
| POST /assignments/:id/publish | owner | `{expectedCurrentId: number\|null}` | `{assignmentId, revision}` |
| POST /assignments/:id/rollback | owner | `{expectedCurrentId: number\|null}` | `{assignmentId, revision}` |
| POST /assignments/:id/withdraw | owner | `{}` | `{assignmentId, revision}` |

A submission is `{entry: InventoryArtwork, base64: string}`, where entry
follows the inventory v1 fields documented in [ingestion](artwork-ingestion.md).
Supply canonical base64 without a data URL prefix. Each master is at most
16 MiB; there are at most four variants and a 90 MiB JSON body limit.
The request gate and ingestion service each allow two jobs per process.
The ingestion deadline is 120 seconds; storage requests and native image
pipelines have their own deadlines. Retry after contention or storage failure
by checking the library first. Failed uploads can leave unreferenced objects;
there is no automatic deletion.

## Reviewed policies

Deployment must supply a trusted, read-only file via
`ARTWORK_REVIEWED_POLICIES_FILE` and its independently reviewed SHA-256 via
`ARTWORK_REVIEWED_POLICIES_SHA256`. The file contains a JSON array of
`{artwork: ApprovedArtwork, slots: Record<string, ArtworkSlot>}` documents.
Types are defined in `src/Artwork/ingestion.ts`. Each document binds identity,
role, provenance, source IDs, master hashes, variants and slot dimensions.
The registration digest is SHA-256 of UTF-8 `JSON.stringify(document)` after
parsing the file. Registration selects an existing document by digest; callers
cannot submit or approve policy content. File changes and pin changes require
the normal deployment review. No policy is enabled by default. Registration
is immutable and audited; ingestion binds the registered policy to the version.
Older drafts without a registered policy cannot be approved; ingest again with
the reviewed policy.

## Lifecycle and integrity

Asset: draft → approved on first version approval; approved → retired;
retired → approved only with a verified approved or superseded version.
Version: draft → approved explicitly; older approved versions become superseded
when a newer version is approved. Approved/superseded → retired. Restoring
a retired version requires verification and an approved asset. If another
version is currently approved, it remains current and the restored version
becomes superseded. A newer superseded version or a newer retired version
with a recorded reviewer also keeps the restored version superseded. Otherwise
the restored version becomes approved. A superseded version remains eligible
for explicit publication or rollback. Retirement blocks new uses and preserves
existing published pins. No ingest automatically approves or publishes.

Assignments use the database's typed target and role constraints. Target types
are beer, style, category, brewery, collection, avatar and global; avatar IDs
and global slots are strings, other IDs are integers. Placement is a JSON
object (at most 8192 serialized characters); exceptionReason is at most 1024
characters. A draft may reference a draft version. Publishing requires approved
asset and approved or superseded version. Supply the current published
assignment ID to explicitly replace it, or null to require no current
publication. Rollback republishes the specified retired assignment with the
same eligibility and expected-current check. Withdraw changes a published
assignment to retired, immediately preventing new assignment preview URLs.
Historical pins and events remain intact. Library previews are for authorized
administrative inspection of a derivative, including drafts; they do not
authorize assignment delivery. Master URLs are never signed or returned.

### Current published assignment

The authenticated current lookup searches across all assets for the exact target
and role with status `published`. It returns `{current: null}` only when no
published pin exists. Otherwise `current` contains `id`, `assetId`,
`versionId`, `versionNumber`, `role`, `placement`, and `assetTitle`.
Retired assets or versions can still have published pins. No storage references
or URLs are returned. Responses use `Cache-Control: no-store`.

Numeric IDs for beer, style, category, brewery and collection must be positive
PostgreSQL integers. Avatar IDs are the curated strings AV-01 through AV-13.
Supported target and role pairs are

- beer, style, category — scene or glassware
- brewery — scene
- collection — scene or collection_stamp
- avatar — avatar
- global — the slot ID determines the role

Global slots are global.stamp.generic (collection_stamp), global.scene.default
and home.hero (scene), global.glassware.default (glassware), passport.cover
(passport), app.icon (icon), and app.splash, screen.empty_state and
screen.recovery (screen_art).

Invalid or missing parameters and unsupported combinations return 400.
Authorization is checked against current grants on every request. Database
failures return 503 and must never be interpreted as an empty slot. Use the
returned ID or confirmed null as `expectedCurrentId` for publication or
rollback. A conflict requires a fresh lookup and explicit confirmation.

Approval, publication, rollback and restoration verify the registered policy,
provenance, rights, full variant and derivative coverage, canonical references,
stored hashes, dimensions, formats and image content outside database
transactions. Finalization locks assets, versions and assignments in ascending
ID order within each class, rechecks the reviewed snapshot and eligibility, and
commits changes with audit events and a revision increment. Conflicts require
reloading and explicitly reconfirming. Policy registration and draft creation
record their own audit events without changing the publication revision.
Storage and PostgreSQL cannot commit atomically; immutable object keys and
locked reference checks protect the database decision. Previously issued URLs
remain usable until expiration; immediate revocation requires a separate
delivery architecture.

## Errors and integration

Authentication returns 401 for invalid identity, 403 for insufficient access,
and 503 when verification or authorization is unavailable. API errors use
`{error: {code, message}}`: 400 invalid_request, 404 not_found, 413
request_too_large, 422 artwork_state or invalid_ingestion, 409
artwork_conflict, 429 artwork_busy, and 503 artwork_unavailable. Retry 429/503
only after checking current state; never automatically retry publication.
Authentication errors use `{message}` as in the existing middleware.

D5b.2 should display policy/provenance, all variants and derivatives,
assignments and events; request short lived previews only after authentication.
Show the current pin before confirmation, submit its ID as expectedCurrentId,
and refresh on conflict. Approval and publication are separate actions.
No frontend, public resolver or production storage activation is included.
