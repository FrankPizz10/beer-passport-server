# Local artwork storage (D5a)

The artwork store is separate from legacy beer photograph storage and from
the shared API/PostgreSQL Compose project. Nothing starts or uses it
automatically. All objects are private. The application may issue a short
lived GET URL for an authorized derivative; it cannot sign master URLs.
Authorization and publication checks belong to the future caller. This
foundation does not publish assets or provide routes.

## Start and stop locally

Use Docker Compose with `--wait` support. First inspect
`docker compose -f docker-compose.artwork.yml ps` and confirm that the
project is yours to start or stop. Do not stop a borrowed instance.
The project is named `beerpassport-artwork-local`; its named volume survives
stopping or removing the container. Port 19000 binds to 127.0.0.1 only.
The console is disabled. Choose a different free port with
`ARTWORK_STORAGE_PORT` if needed.

In a local shell, set dedicated development credentials. Keep the same
values for subsequent starts of this volume; do not commit them or put them
in logs. Use your approved local secret management method to retain them.

```bash
export ARTWORK_STORAGE_ACCESS_KEY="$(openssl rand -hex 12)"
export ARTWORK_STORAGE_SECRET_KEY="$(openssl rand -hex 24)"
export ARTWORK_STORAGE_MODE=local
export ARTWORK_STORAGE_BUCKET=beerpassport-artwork-local
export ARTWORK_STORAGE_REGION=us-east-1
export ARTWORK_STORAGE_PORT=19000
export ARTWORK_STORAGE_ENDPOINT="http://127.0.0.1:$ARTWORK_STORAGE_PORT"
export ARTWORK_STORAGE_SIGNING_ENDPOINT="$ARTWORK_STORAGE_ENDPOINT"
export ARTWORK_STORAGE_CORS_ORIGIN=http://localhost:3001
docker compose -f docker-compose.artwork.yml up -d --wait
# From the hub: use the pinned server runtime (or run npm run build locally).
./bp exec server -- npm run build
./bp exec server -- node dist/src/Artwork/initStorage.js
```

For an API running inside the artwork Compose network, set
`ARTWORK_STORAGE_ENDPOINT=http://artwork-storage:9000` and retain the
client-reachable signing endpoint. The shared API is on a different network;
connecting it requires an explicit ownership and network integration decision.
Sign with the exact client host, port and scheme; never rewrite a signed URL.
For a physical device, a separately reviewed reachable endpoint and transport
policy are required; the local signer currently accepts loopback only.

Stop only the instance you started:

```bash
docker compose -f docker-compose.artwork.yml stop
```

Do not use `down --volumes` for the development project. The test harness
instead creates a unique disposable project, checks that its resources do not
already exist, and removes only that project's resources after testing.
The hub's `bp` does not yet manage artwork storage. A follow-up should add
an artwork lease with container, project, port and volume identity checks,
borrowed service preservation and owned-only shutdown before integrating it
into `bp up/down`. Do not add it to `bp up shared` without that work.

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

Local initialization creates a private bucket if absent and sets a single
explicit CORS origin for GET/HEAD. No public bucket policy is installed.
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
