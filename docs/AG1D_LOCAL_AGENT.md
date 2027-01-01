# AG1d local catalog and artwork agent

The CLI reads the Admin `agent-catalog-snapshot/1` wire contract. Offline
commands verify the complete envelope before processing it. The C1 matcher and
snapshot adapter are under `scripts/agent/catalog/`. The artwork consumer
reuses the AG1c implementation and follows Server
`catalog-artwork-resolution/2`. No command selects candidates, approves
changes, imports, publishes artwork, or writes to a database.

## Local commands

Run from the Server repository with Node 24 and Python 3 on PATH. Use a
private directory outside Git for all inputs and redirected reports. Commands
below use a synthetic export only.

```sh
umask 077
work=$(mktemp -d /private/tmp/bp-agent-demo.XXXXXX)
node test/agent/synthetic-export.cjs > "$work/snapshot.json"
node - "$work" <<'JS'
const fs = require('node:fs');
const dir = process.argv[2];
const s = JSON.parse(fs.readFileSync(dir + '/snapshot.json', 'utf8'));
const r = s.candidates[0];
fs.writeFileSync(dir + '/candidate.json', JSON.stringify({
  batch_id: r.batch_id, candidate_key: r.candidate_key, source: r.source,
  source_record_id: r.source_record_id, payload_sha256: r.payload_sha256
}), {mode: 0o600});
JS
node scripts/agent/bp-agent.cjs snapshot verify --snapshot "$work/snapshot.json"
node scripts/agent/bp-agent.cjs catalog page --snapshot "$work/snapshot.json" --kind beer --limit 1
node scripts/agent/bp-agent.cjs catalog match --snapshot "$work/snapshot.json" \
  --candidate "$work/candidate.json" --batch-ids 1
node scripts/agent/bp-agent.cjs artwork explain --snapshot "$work/snapshot.json" \
  --type beer --id 1 --theme day
```

Pass `--cursor` the preceding page's `next_cursor` to continue. The cursor
is bound to the digest and kind. Limits are 1–100, with 50 as the default.
All offline commands accept `--snapshot-id SHA256` to pin an independently
known digest. The match selector identifies one exact staged revision in the
snapshot. Supply sorted, unique `--batch-ids` for the comparison scope.
The selector's five fields must match the snapshot. No raw candidate payload
is accepted. A `hold` is a successful advisory result and can have
`exhaustive: false`. It does not authorize an insert or link.

## Authenticated retrieval

Only `snapshot fetch` uses the network. Provision a dedicated Firebase
email/password agent account separately. Obtain the approved Admin origin,
Firebase project ID, web API key, dedicated UID and email from the operator.
Never use an owner account or a Firebase service account key. Place a
mode-0600 configuration file outside Git in an operator-owned directory.
The following is an illustrative configuration with fictitious values.

```json
{
  "environment": "staging",
  "identity_type": "dedicated-agent",
  "admin_origin": "https://admin.example.invalid",
  "project_id": "example-staging",
  "web_api_key": "REPLACE_WITH_APPROVED_WEB_API_KEY",
  "agent_uid": "REPLACE_WITH_DEDICATED_UID",
  "agent_email": "agent@example.invalid"
}
```

Use only an independently approved HTTPS origin. The configuration is the
operator's endpoint allowlist for this invocation. Redirects are refused.
For local testing use `environment: "local"`, a `demo-` project ID,
loopback HTTP origins for `admin_origin` and `auth_emulator_origin`, and
synthetic identities. Nonlocal configurations cannot specify an emulator.
The CLI prompts for the dedicated password with terminal echo disabled.
The password, ID token and refresh token stay in memory. The client rejects
UID/project mismatches, refreshes an expiring token, and permits one refresh
on a 401 from the same endpoint. Admin independently verifies the token and
`AGENT_READER_UIDS`. The client does not grant access.

Create an operator-owned mode-0700 destination outside Git first. The
verified response is saved as `<sha256>.json` with mode 0600. Existing files
are never overwritten. No snapshot is saved on validation or scope failure.

```sh
node scripts/agent/bp-agent.cjs snapshot fetch \
  --config "$private_config" --directory "$private_directory" \
  --batch-ids 1,2 --artwork 1
# Use the returned filename with the offline commands above.
```

Omit `--batch-ids` for no staged batches. Use `--artwork 0` for catalog only.
Artwork explanation requires artwork metadata. An optional
`--snapshot-id SHA256` pins the expected response. A production-configured
fetch requires `--authorize-production` on every invocation and independent
owner authorization before use. The flag records intent locally and cannot
grant server access. No fallback to another identity or environment occurs.

## Output and exit status

Successful commands emit one JSON object to stdout and exit 0. Offline
reports include tool version, deterministic run ID, snapshot digest, counts,
decisions, limitations and the contract result. Fetch returns the verified
filename and scope with equivalent audit metadata. Run IDs exclude timestamps,
paths and credentials. The following are selected fields from the synthetic
match result.

```json
{
  "tool_version": "ag1d-1.0.0",
  "snapshot_digest": "8eb2b3f534496abfd9d505b0996cdf8355d67ae2af8a66d31baf2811f086287d",
  "run_id": "de927d47a95ecd9b85bdecda3b59fb59e2ed1205438814c08d088f8ea81dbb18",
  "counts": {"candidates": 1, "possible_beers": 2, "rivals": 1},
  "decisions": ["hold"]
}
```

The same fixture's day explanation selects `category_default` for scene and
`style_default` for glassware. Its detail placement source is
`{"anchor":"glassware","height":"glassware","insets":"scene"}`.
The card keeps its surface defaults. A sibling-theme substitution is marked
degraded. Stored beer category is used even when it differs from the style
parent.

Errors exit 1 with a JSON `error.code`. Codes include `invalid_request`,
`access_denied`, `not_found`, `snapshot_mismatch`,
`unsupported_snapshot`, `incomplete_snapshot`,
`interactive_login_required`, `invalid_identity`, `login_denied`,
`invalid_scope`, `network_error`, `reader_unavailable`,
`response_too_large`, `invalid_response`, `save_failed` and
`production_authorization_required`. The password prompt goes to stderr.
Errors omit response bodies, paths and credentials.

## Verification

```sh
node --test test/agent/*.test.cjs
npm test -- --runInBand test/Artwork/agentParity.test.ts
# Optional local integration with cached postgres:16-alpine and Firebase CLI
BP_ADMIN_ROOT=/absolute/path/to/admin-ag2 sh test/agent/firebase-postgres.sh
```

The integration harness requires the clean Admin revision
`cd37dc7cafe84d2d6af3ef9227e5fd2a22cd27ef`, its installed dependencies and
generated Prisma client. It creates a disposable PostgreSQL container and
a demo Firebase Auth Emulator with isolated temporary configuration. It
exercises the actual Admin router and read-only reader against synthetic data,
including a hidden TTY login, denied UID, expired token refresh, invalid scope,
tampered digest, network failure, offline consumption and an unchanged
database fingerprint. It removes its own resources. It requires Docker
access and an already cached image. The normal CI job runs the offline and
mocked-fetch contract tests and Server resolver parity tests.

## Boundaries and limitations

The digest detects changes and binds scope. It does not authenticate the
exporter. The CLI relies on TLS and the operator's approved origin for
retrieval. Offline file provenance needs independent verification. Catalog
matching uses the C1 rules and reports only IDs, reason codes and coverage.
Selected-batch completeness does not establish global staging completeness.
The Admin route currently reports reviewed aliases as unavailable and staging
as partial. Missing evidence can keep candidates on hold. No barcode-origin
inference, image retrieval, signing or visual QA occurs. Reports are advisory
and do not replace Admin review or importer fingerprint checks.

Snapshots can contain restricted catalog and review data. Keep them and
reports outside Git with restricted access. Do not attach them to PRs.
Retain or delete them under the operator's approved retention policy.
The local CLI has no database client and offline commands have no network
transport. The authenticated command uses the fixed Firebase endpoints and
the configured Admin GET route only.

## Production provisioning checklist for Frank

1. Approve the specific environment, HTTPS origin, dedicated identity,
   scope, retention and operator access before any live retrieval.
2. Provision a dedicated Firebase email/password identity with no owner or
   Admin grants. Verify its UID independently. Keep its password in the
   approved credential store and enter it only at the hidden prompt.
3. Configure only the dedicated UID in `AGENT_READER_UIDS`. Preserve the
   existing owner guard and do not grant broad Admin access.
4. Provision the separate `beerpassport_agent_reader` PostgreSQL login and
   restricted views using the reviewed Admin bootstrap. Verify read-only
   transaction settings, no elevated memberships and denial of private
   columns and writes. Configure the separate reader connection. Never
   substitute an owner or writer connection.
5. Verify TLS, Firebase project/audience, UID denial and read-only behavior
   in an approved isolated environment first. Record the approved snapshot
   scope and digest. Revoke the identity and remove access when no longer
   needed. These provisioning and deployment actions require separate
   authorization and were not performed for AG1d.

## Real-data C1 handoff

After separate owner authorization, retrieve the approved scope into the
private directory. Verify the digest and scope, then run catalog pages,
select snapshot-bound candidate selectors and run scoped matches. Review
holds, alias conflicts, archived rivals and origin evidence with Frank.
Original source bundles and independently verified hashes are still needed
for real C1 overlap and false-new/false-link assessment. Record only aggregate
counts, decision codes and digests in shared documentation. Do not treat
synthetic acceptance as real-data clearance. No import or artwork publication
is authorized by this handoff.

## Session handoff

### Objective worked on

AG1d integrated local CLI and dedicated authenticated snapshot retrieval.

### Changes actually made

Added the unified CLI, C1 adapter and matcher integration, AG1c explanation,
restricted local saving, interactive Firebase login, and contract tests.

### Repositories, branches, and commits involved

Server feature branch `codex/ag1d-local-agent-cli` targets `staging/2.0`.
Admin #90 and Server #98 are read-only dependencies. P3 and A5 worktrees
remain untouched.

### Tests and results

Local Node contract tests and Server resolver parity passed. The disposable
Firebase Emulator/PostgreSQL integration passed with an unchanged database
fingerprint. The Server `bp check server` pass requires loopback access.
See the PR test report for exact counts.

### Decisions made

Use an operator-owned configuration and a separate explicit fetch command.
Keep offline analysis deterministic and retain the existing C1 and AG1c
algorithms.

### Outstanding issues and risks

Real-data scope, source recovery, reviewed alias coverage and production
provisioning remain owner-gated. Visual acceptance is separate.

### Next recommended action

Frank reviews the PR and provisioning checklist, then separately authorizes
the real-data C1 handoff when ready.

## References

- Admin [#90](https://github.com/FrankPizz10/beer-passport-admin/pull/90)
- Server [#98](https://github.com/FrankPizz10/beer-passport-server/pull/98)
- [Firebase Auth REST API](https://firebase.google.com/docs/reference/rest/auth)
- [Firebase Authentication Emulator](https://firebase.google.com/docs/emulator-suite/connect_auth)
