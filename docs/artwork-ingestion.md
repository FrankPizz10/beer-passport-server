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

A PostgreSQL transaction takes an identity advisory lock, then locks any
existing asset before allocating a version number. Identical complete
variant and derivative sets reuse a draft or approved version after checking
its objects. Superseded and retired versions are never reused for ingestion.
When no eligible match exists, ingestion creates a new draft. Existing versions
and assignment pins are untouched. Concurrent callers serialize on the identity lock.
Retired identities cannot receive new versions. No approval, publication or
assignment is performed.

The transaction writes objects under the D5a versioned, content-addressed
keys, verifies head metadata and reads back bytes, then commits the complete
draft and its variants and derivatives. Derivative metadata is stored in
PostgreSQL. Master hash, dimensions, alpha and reference are in PostgreSQL;
verified master format and byte size are retained as object Content-Type and
Content-Length. The schema has no separate master format/size columns.

Storage and PostgreSQL do not share a transaction. A storage error, database
error or timeout rolls back database changes; already written objects can
remain unreferenced. A retry allocates a fresh version ID and safely repeats
the operation. No automatic deletion is attempted, including after an
ambiguous commit. A future reconciliation job must establish ownership and
lock references before using the adapter's guarded deletion; it must preserve
all referenced versions, including rollback history. The transaction timeout
is 180 seconds; a timeout may leave orphan objects and callers can retry.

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
