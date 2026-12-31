# Local artwork storage (D5a)

The artwork store is separate from legacy beer photograph storage and from
the shared API/PostgreSQL Compose project. Nothing starts it automatically.
All objects are private. The review and resolver routes authorize derivative
delivery. The adapter can sign short-lived derivative GET and HEAD requests
and cannot sign master URLs.

## Isolated P1 integration

The foreground runner creates a unique Compose project with PostgreSQL and
RustFS, applies canonical Prisma migrations and the runtime and artwork role
scripts, verifies privileges, and starts a local Firebase Auth Emulator and
the compiled Server. It creates synthetic accounts, a catalog target and
earned progress, and pins generated Day/Night policies. It never connects to
the shared database or legacy beverage storage. No AWS credentials are needed.

Prerequisites are Docker with Compose `extends` and `--wait`, the Server's
pinned Node/npm and installed dependencies, Firebase CLI on PATH, and Google
Chrome for the headless CORS probe. The optional Admin launcher needs the
Admin checkout's installed dependencies and pinned runtime. For iOS use
Xcode's `simctl` and an owned booted simulator. Inspect existing services first.
The hub's listener checks do not establish ownership.

From the hub checkout, set `BP_SERVER_ROOT` and `BP_ADMIN_ROOT` for
non-default checkouts. Run the synthetic acceptance pass with

```sh
./bp status
./bp doctor
./bp services
./bp runtime server
./bp exec server -- npm run build
./bp exec server -- node scripts/artwork-local.cjs verify
./bp exec server -- node scripts/test-artwork-storage.cjs
./bp exec server -- node scripts/test-artwork-ingestion.cjs
./bp exec server -- node scripts/test-artwork-roles.cjs
./bp check server
```

For interactive Admin verification, choose a synthetic password of at least
12 characters through a hidden shell prompt and start a fresh stack.

```sh
./bp runtime admin
read -s 'BP_ARTWORK_TEST_PASSWORD?Local synthetic password: '
export BP_ARTWORK_TEST_PASSWORD
BP_ARTWORK_ADMIN_ORIGIN=http://127.0.0.1:13002 \
BP_ARTWORK_ADMIN_ROOT="$BP_ADMIN_ROOT" \
  ./bp exec server -- node scripts/artwork-local.cjs serve
unset BP_ARTWORK_TEST_PASSWORD
```

Export `BP_ADMIN_ROOT` as the absolute Admin checkout path before running the
example. The runner starts the read-only Admin API and web app when
`BP_ARTWORK_ADMIN_ROOT` is set. Open the printed Admin origin and sign in
as `owner@artwork.test`, `admin@artwork.test` or `user@artwork.test` with the
password entered above. The owner can mutate artwork; the granted admin can
inspect and preview. Other Admin screens may lack privileges. For automated
browser verification, use `verify` with `BP_ARTWORK_BROWSER_VERIFY=1` and
`BP_ARTWORK_ADMIN_ROOT` set. This checks both roles on hero and global scene
previews and saves screenshots in the private state directory.

Defaults are PostgreSQL 55432, API 3300, Auth 9199, RustFS 19002, Firebase hub
14400, logging 14500, and the browser probe 13001. Override them before
creating a stack using `BP_ARTWORK_PG_PORT`, `BP_ARTWORK_API_PORT`,
`BP_ARTWORK_AUTH_PORT`, `ARTWORK_STORAGE_PORT`, `BP_ARTWORK_HUB_PORT`,
`BP_ARTWORK_LOG_PORT` and `BP_ARTWORK_BROWSER_PORT`. Ports must be distinct
and free. The default Admin origin is `http://127.0.0.1:3001`. Override the
Admin API port with `BP_ARTWORK_ADMIN_API_PORT` and hub location with
`BP_HUB_ROOT` if needed. The host API uses the loopback storage endpoint.
An API inside the artwork Compose network can use
`http://artwork-storage:9000` for `ARTWORK_STORAGE_ENDPOINT` while
retaining the client-reachable `ARTWORK_STORAGE_SIGNING_ENDPOINT`. Do not
rewrite signed URLs.

## Ownership, credentials and recovery

The runner creates a private, owned temporary directory and records only
noncredential metadata and synthetic fixtures in it. Database and storage
credentials are generated per run and passed to the processes that need them.
The synthetic login password is generated for `verify` or supplied through
the environment for `serve`. No credentials are saved to the runner state.
Role passwords are converted to SCRAM verifiers before SQL execution.
Docker retains container environment values while containers exist. The
runner removes its verified containers on shutdown and retains named volumes
and the private metadata directory. The local database retains password hashes.
The optional browser probes use temporary profiles and remove their own profiles
after exit. Chrome receives a restricted environment without runner credentials.
Treat local logs and retained resources as private.

Press Ctrl-C in the runner terminal to stop its children and verified containers.
The runner checks recorded container identities before shutdown and preserves
resources when identities are uncertain. It does not remove volumes. There is
no resume operation because credentials are ephemeral. Start a fresh stack
for recovery once any conflicting resources have been accounted for.

Compose can create resources before failing. On a startup failure the runner
attempts to save a sanitized `startupRecovery` snapshot in `state.json`.
Its IDs and names are unverified candidates only. If inspection or saving
failed, use the project name printed on stderr and the private state directory
printed by the runner. Inspect without dumping container environments:

```sh
# Set PROJECT to the exact bp-artwork-p1-… name from the failed run.
docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.ID}} {{.Names}} {{.Status}}'
docker volume ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}'
docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.ID}} {{.Name}}'
```

Compare the state, project, creation times, service labels and container IDs
with the actual failed run and confirm ownership with the resource owner.
Labels and matching names alone do not establish ownership. Stop only
positively identified owned containers with the owner's authorization.
Preserve uncertain resources and borrowed services. Keep volumes and arrange
any eventual removal separately with their owner. An abrupt process exit can
leave no snapshot, and retained containers can still contain local credentials
in their configuration. Do not publish inspection output containing environment
values. Never run `down --volumes` or point this
workflow at shared or production databases. The hub's `bp up shared` migrates
and seeds a shared database and is outside this workflow.

For recovery of an owned local stack, retain the database and artwork volume
together. A consistent backup must include database references, revision and
audit history, and the corresponding object bytes and metadata. Verify hashes
and references after restoration in an isolated environment. Report orphan
candidates for review and preserve referenced objects. The runner does not
restore backups or resume an interrupted stack automatically.

The ingestion harness invokes `test-artwork-ingestion-interrupt.cjs` as a
guarded child with its disposable database and storage. It refuses a
standalone invocation. The existing harnesses allocate and remove only their
uniquely owned disposable resources.

For bounded iOS network proof, inspect simulator ownership and select only
a booted simulator you started or have permission to use. Set the UDID
before starting a fresh verification stack. The runner downloads the
resolver's unchanged signed URL with `simctl spawn` and verifies SHA-256:

```sh
xcrun simctl list devices booted
BP_ARTWORK_IOS_UDID="$OWNED_UDID" ./bp exec server -- node scripts/artwork-local.cjs verify
```

This proves network delivery, and native rendering remains P6 work. The
standard mobile launcher expects the shared API/auth ports and project, so it
cannot be used unchanged for this isolated demo project. Preserve existing
simulators and shared services.

The runner verifies private masters, signed GET and separately signed HEAD,
metadata and byte hashes, draft isolation, permissions, publication,
withdrawal, rollback, concurrent publication, expiry and refresh, storage
restart and outage recovery, and unchanged earned progress. It checks the
configured Admin CORS origin and runs a headless browser fetch on a separate
explicitly allowed origin. Signed HEAD requires a HEAD signature.

If a port is occupied, inspect its owner and select another port for a
**new** stack. If Docker is unavailable, verify the active Docker context and
permissions. If the Firebase CLI fails, check it under the pinned Node
runtime. A failed initial migration or incomplete state must be inspected
before recovery. Do not adopt unknown services. For an interrupted run,
inspect the recorded project and container IDs before stopping anything.
The retained state and volumes are never automatically deleted.

## Adapter contract

`artworkStorageConfig` requires an explicit mode, bucket and region. Local
mode also requires both endpoints and dedicated credentials; it accepts only
loopback or the exact internal service address for requests, and only
loopback for signing. The local bucket must use the
`beerpassport-artwork-local` namespace. It never uses SDK credential or
endpoint discovery in local mode. AWS mode is explicit and rejects local
settings; it uses the SDK credential chain and ignores configured endpoint
overrides. No client is created at server startup.

`ArtworkStorage` provides `put`, `get`, `head`, `signDerivative` and
`deleteUnreferenced`. Keys contain asset ID, version ID, variant, and the
SHA-256 of the bytes; derivatives additionally contain slot and width.
The key builders reject unsafe segments. Writes verify the hash and use
`If-None-Match: *` to reject overwrites. Reads verify bytes; heads check
stored hash and kind metadata. A delete requires a matching head and a
caller-supplied reference check. The caller must hold its reference/cleanup
lock through deletion; the adapter cannot establish database ownership.
Referenced or published objects must be retained for rollback.

Local initialization creates a private bucket if absent and sets explicit loopback
CORS origins for GET/HEAD. No public bucket policy is installed.
Derivative URLs expire in at most one hour. A URL grants access to anyone
holding it until expiry; only authorized callers may request one. Masters
remain accessible only through authenticated storage operations. The adapter
does not determine whether a derivative is approved or published.

## Verification and future AWS activation

Run `./bp exec server -- node scripts/test-artwork-storage.cjs` from the
hub (or run the script with the pinned Node runtime from this repository).
It requires Docker access and creates an isolated project on a free loopback
port. It tests bucket initialization, restart persistence, integrity,
metadata, conditional writes, signing and expiry, CORS, anonymous access,
invalid credentials and guarded deletion using synthetic bytes only.

RustFS 1.0.7 is pinned by image digest and was verified on ARM64. The
tested operations do not establish complete S3 parity. Bucket versioning,
object lock, ACLs, lifecycle, CDN behavior and AWS IAM are outside this
foundation. Before AWS activation, separately approve the bucket, region,
least privilege writer and reader roles, private master policy, delivery
authorization and CloudFront configuration, cost and retention. Use workload
identity rather than static AWS keys. Verify AWS conditional writes, CORS,
signing, encryption and delivery with an approved isolated environment.
The final public derivative delivery and cache policy remains a release
decision. Ingestion must still validate provenance, decoded content, limits,
dimensions and alpha, generate and verify derivatives, and record references
and audit state under the existing lifecycle.
