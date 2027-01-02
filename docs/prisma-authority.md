# Prisma schema and migration authority

The Server owns `prisma/schema.prisma` and the ordered PostgreSQL migrations in
`prisma/migrations/`. The Admin API generates its own client from a vendored copy
of an immutable Server revision. Its full commit SHA and SHA-256 must be reviewed
and updated together. The Admin CI check compares the vendored bytes with that
revision in the public Server repository. The schema copy grants no database
access. Admin SQL mirrors are not a migration authority.

To inspect the exact schema for a reviewed revision in a Server checkout:

```sh
git show <full-server-sha>:prisma/schema.prisma > /tmp/server-schema.prisma
shasum -a 256 /tmp/server-schema.prisma
```

Use a fresh temporary filename if that path already exists. Do not generate a
client from a moving branch or copy a generated client between services.

## PostgreSQL history

`node scripts/verify-prisma-history.cjs` checks the SHA-256 manifest against the
lock file and every migration SQL file. CI additionally compares the base and
head Git trees and rejects edits, deletion, renames, or insertion before the
existing history. The CI migration rehearsal applies the canonical chain to
disposable PostgreSQL 16 twice, verifies SQL-only constraints and triggers, and
checks the Server runtime role. Prisma schema generation alone cannot validate
these SQL-only contracts.

After replay, CI runs `node scripts/verify-prisma-database-schema.cjs` against
the disposable PostgreSQL service. It invokes the pinned Prisma CLI with
`migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script --exit-code`.
The only accepted output is removal of the three SQL-managed GIN indexes
`beers_name_trgm_idx`, `beers_search_vector_idx` and
`breweries_name_trgm_idx`. Prisma cannot express their operator classes or
the PostgreSQL search-vector index. The SQL-only verifier independently
checks their exact definitions and validity. All other diff output fails.
The catalog-event relation explicitly records the existing SQL
`ON UPDATE NO ACTION` behavior. The Admin pin remains an immutable compatible
snapshot; this relation metadata correction changes no client fields.

The rehearsal also runs `node --test test/Prisma/databaseSchema.test.cjs` with
`PRISMA_SCHEMA_VERIFY_DISPOSABLE=1` and the disposable loopback URL shown in
CI. It checks that a missing database column and enum value each fail the
comparison using temporary schema copies. No database changes are made by
these tests. The verifier rejects non-loopback and non-disposable targets.

For a new migration, append a new directory with a later timestamp, then review
and update `prisma/migration-checksums.sha256` using
`node scripts/verify-prisma-history.cjs --print`. Existing entries must remain
unchanged. Run the verifier and `node --test test/Prisma/migrationHistory.test.cjs`.
Never rewrite an applied migration. Review role provisioning and grants separately
from migration SQL. Production migration execution and release approval remain
separate owner actions.
