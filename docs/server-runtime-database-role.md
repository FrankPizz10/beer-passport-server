# Server runtime database role

`beerpassport_server_runtime` is a dedicated login for the BeerPassport API. It
is separate from the migration owner, the collection administration writer,
the admin viewer, and all other operator credentials. The API's API-key
protected catalog routes can change catalog rows; those routes are included in
the reviewed grant set. The role has no rights to discovery staging, image
review/audit, admin authorization/audit, catalog change review, or collection
history tables.

## Provisioning

Provision the login in two phases. Before release preflight, a database
owner/security operator runs
[`server-runtime-role-bootstrap.sql`](../server/db/server-runtime-role-bootstrap.sql)
against `beerpassport`. It creates the `LOGIN` role without a password and
grants only database `CONNECT` and `public` schema `USAGE`. It grants no table,
sequence, or type privileges, so preflight can authenticate and run `SELECT 1`
without application data access.

After the coordinated migration step succeeds, run
[`server-runtime-role.sql`](../server/db/server-runtime-role.sql) as the
database owner/security operator. It idempotently applies the reviewed
database/schema/table/sequence/type grants; missing migrated tables or
sequences fail the SQL transaction. Then run
[`verify-server-runtime-role.sql`](../server/db/verify-server-runtime-role.sql)
connected as `beerpassport_server_runtime`. Deployment must stop unless this
post-migration verifier passes. It checks role attributes, ownership,
membership, approved grants, excluded tables, and denied discovery access.
The grant scripts do not change database-wide `PUBLIC` ACLs. PostgreSQL
installations commonly grant `TEMP` to `PUBLIC`; if present, this login can
create temporary tables through that inherited default even though the role
receives no direct `TEMP` grant. The verifier rejects database `CREATE` but
does not alter shared `PUBLIC` privileges.

Set a strong, unique password through an interactive PostgreSQL `\password
beerpassport_server_runtime` session over the approved administrative
connection. Do not place a password in SQL files, shell arguments, shell
history, logs, screenshots, or a connection URL passed on a command line.
Write the URL to the approved production Secrets Manager secret through the
approved secret-provisioning process, keeping it in the tool's protected input
and suppressing command echo. The secret's `DATABASE_URL` must name
`beerpassport_server_runtime`, target the production `beerpassport` database,
use TLS as required by the production PostgreSQL endpoint, and URL-encode
reserved characters in its password. Never populate it with
`DATABASE_URL_COLLECTION_ADMIN_WRITE`, an admin viewer login, or a migration
login. Keep database secrets inaccessible to image-publishing workflows.

Before migrations, preflight connects using that secret without printing it
and proves PostgreSQL login works with `SELECT 1`. After migrations, apply and
verify the table grants using the sequence above before application deployment.
The CI rehearsal tests the same order on disposable PostgreSQL: bootstrap,
login check, twice-applied migrations, grants, and verification as the runtime
login. The CI password is disposable and is not a production credential.

## Scope reviewed

The API reads and mutates users, user beer activity, badges, collections,
collection membership, friendships, follow requests, and notifications. It
reads beverage image metadata and published artwork resolution metadata and
validates/creates API keys. Artwork resolution has read-only access to the
catalog IDs, assignments, versions, variants, derivatives and revision.
The runtime cannot modify artwork or read lifecycle history and policies. API-key protected
admin routes also perform CRUD on beers, breweries, categories, and styles.
Insert-capable tables receive access only to their own serial sequence.
`NotificationType` receives `USAGE` for notification reads/writes. Health
checks issue `SELECT 1` and require no table grant.

This is a source-based privilege review. Any new query or route must update the
role grant and verification files in the same change, with CI proving the
disposable PostgreSQL behavior.
