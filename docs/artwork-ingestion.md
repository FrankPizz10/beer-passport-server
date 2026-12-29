# Artwork ingestion (D5.2)

`ArtworkIngestion.ingest` accepts a complete set of inventory v1 entries and
bytes for one identity. The caller supplies a **trusted, server-owned** reviewed
mapping and slot policy when constructing the service. Inventory annotations
alone never authorize ingestion. No routes or startup hooks invoke it.

Authority: the hub's `product/redesign/Digital_Artwork_Mapping_Contract.md`
(sections 1, 2 and 3), `Heritage_2.0_Implementation_Plan.md` (D5), and
`Heritage_Flat_Duotone_Design_Standard.md` (ART-02/07); the admin repository's
`scripts/artwork-inventory/schema/manifest.schema.json` defines inventory v1.
See [the canonical data foundation](artwork-data-foundation.md),
[avatar schema](curated-avatar-schema.md) and [storage adapter](artwork-storage.md).

## Inputs and processing

The reviewed mapping binds a stable identity, role, source attribution and
rights to every variant's full SHA-256, source ID and slot. Each entry must
be approved, individual, match that mapping, and carry a safe relative path.
The service never opens a manifest path or fetches a URL. Owner confirmation
is recorded as such; it is not independent rights verification. The caller must
supply the approved slot point dimensions, fit and, for cover, normalized
focal point. Slot dimensions are policy input because the mapping contract
marks several layout sizes provisional; no new production sizes are assumed.

PNG, JPEG and WebP are decoded using sharp. Animated/multipage images,
nonstandard orientation, mismatched extensions, hashes, sizes, dimensions,
alpha or measured transparency are rejected. Limits: 16 MiB per master,
8192 pixels per side, 16,777,216 input pixels, four variants, eight slots,
16,777,216 total requested output pixels, two concurrent processing jobs and
10 seconds per native pipeline. Output is lossless PNG at 1x/2x/3x. Contain
preserves the composition and aspect ratio; cover uses the reviewed focal
point. Upscaling is refused. Curated avatars require AV-01–AV-13, a Day/Night
pair and transparent 1024-square masters. Their visible pixels are fitted
inside the approved 80% circle; 256-square previews are returned locally from
fitted derivatives and never stored. Original bytes are unchanged.

## Consistency and recovery

A short PostgreSQL transaction takes the identity advisory lock and locks the
asset. It creates the draft asset if necessary and allocates a version ID from
the PostgreSQL sequence when no matching draft or approved version exists.
The ID is reserved by the sequence without inserting a visible version.
Storage writes and verification happen outside the transaction. A second
transaction takes the same locks, checks asset eligibility and matching version
metadata again, and inserts the complete draft. If another caller wins, the
service verifies the winning version outside the transaction and rechecks its
status and references under the lock before reuse. Superseded and retired
versions are never reused for ingestion. Existing versions and assignment pins
are untouched. Retired assets cannot receive new versions. No approval,
publication or assignment is performed.

Derivative metadata is stored in
PostgreSQL. Master hash, dimensions, alpha and reference are in PostgreSQL;
verified master format and byte size are retained as object Content-Type and
Content-Length. The schema has no separate master format/size columns.

Two complete ingestions may run per process. Additional callers receive a busy
error and may retry. The operation checks a 120-second cancellation deadline
between phases and storage requests. Native image pipelines have their own
timeouts. Storage requests have an 8-second deadline and at most two attempts, and the SDK makes one
attempt per request. Timeouts, HTTP 429 and server errors are retried once.
Database transactions have a 5-second timeout, a 2-second lock timeout and a
4-second statement timeout. Database failures are surfaced to the caller.
Contention retries within an ingestion are limited to six transaction phases.
Native image pipelines retain their existing limits and timeouts.

Storage and PostgreSQL do not share a transaction. Failure or process exit
before finalization can leave a draft asset without versions and unreferenced
objects. Retry allocates a fresh ID. After an ambiguous commit, retry checks
the committed version and verifies its objects before reuse. No deletion occurs
on any failure path. A losing concurrent upload may also leave unreferenced
objects.

For read-only investigation, compare object inventory keys with all version,
variant and derivative references, including retired history. Keys absent
from that snapshot are only candidates for investigation. An upload can still
be in flight or awaiting finalization. Online deletion needs durable ownership
and fencing or a coordinated writer shutdown with reference locks and an
ownership check. No automatic reconciliation or deletion is implemented.

The delayed-storage integration test measures transaction time and advisory
lock wait against a 600 ms delay. It also exercises concurrent submissions,
timeouts, finalization failure, interruption and asset retirement.
In one local run against the reviewed implementation, the transaction took
824 ms and the competing lock acquisition waited 660 ms. With the new
workflow the two transactions took 115 ms and 26 ms, and the competing lock
acquisition waited 1 ms during the same delayed upload. These are harness
measurements from one run, including client and database overhead.

## Verification and follow-up

Run `node scripts/test-artwork-ingestion.cjs` with the pinned server runtime
and Docker access. It allocates unique owned PostgreSQL and RustFS resources,
applies migrations, runs synthetic live tests, and removes only its resources.
No shared services or approved masters are used. Run `./bp check server`
from the hub for the normal local checks; CI has separate migration gates.

D5b must supply reviewed policy and authorized callers, review complete draft
coverage and object integrity before approving or publishing, provide preview
and audit workflows, and handle authorization and explicit rollback. Local
previews are returned to the caller for local handling. Production storage,
roles, delivery and activation require separate approval.
