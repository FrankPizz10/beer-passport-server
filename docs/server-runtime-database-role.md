# Server runtime database role

`beerpassport_server_runtime` is a dedicated login for the BeerPassport API. It
is separate from the migration owner, the collection administration writer,
the admin viewer, and all other operator credentials. The API's API-key
protected catalog routes can change catalog rows; those routes are included in
the reviewed grant set. The role has no rights to discovery staging, image
review/audit, admin authorization/audit, catalog change review, or collection
history tables.

## Provisioning

After migrations have created the current schema, a database owner/security
operator reviews and runs [`server-runtime-role.sql`](../server/db/server-runtime-role.sql)
against `beerpassport`. The SQL creates a `LOGIN` role without a password,
grants only the listed database/schema/table/sequence/type privileges, and
does not grant ownership or memberships. Re-running it reapplies the intended
grants. The verification script checks attributes, ownership, membership,
approved grants, excluded tables, and denied discovery access.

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

Before an application rollout, connect using that secret without printing it
and run `server/db/verify-server-runtime-role.sql`. The release should fail
closed if it reports unexpected privileges or missing schema objects. The CI
migration rehearsal applies migrations twice to disposable PostgreSQL, applies
the reviewed role grants, sets a disposable test-only password, and runs the
verification as the runtime login. That CI password is not a production
credential.

## Scope reviewed

The API reads and mutates users, user beer activity, badges, collections,
collection membership, friendships, follow requests, and notifications. It
reads beverage image metadata and validates/creates API keys. API-key protected
admin routes also perform CRUD on beers, breweries, categories, and styles.
Insert-capable tables receive access only to their own serial sequence.
`NotificationType` receives `USAGE` for notification reads/writes. Health
checks issue `SELECT 1` and require no table grant.

This is a source-based privilege review. Any new query or route must update the
role grant and verification files in the same change, with CI proving the
disposable PostgreSQL behavior.
