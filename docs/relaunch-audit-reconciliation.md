# Relaunch audit reconciliation

**Review date:** 2026-12-01  
**Compared with:** current release/2.0, commit 672566cb3c088dbce9adde695d232f003d276345 (includes merged PR #51).  
**Primary source:** [BeerPassport Initial Code Audit — Problems Found](https://docs.google.com/document/d/1Wh4w5YgbJ8zgYOa323HGR6uex_8wiilE/edit).  
The audit is an initial source review, not a complete security audit or evidence of current production behavior.

## Highest-priority findings

| Audit item | Status | Evidence and limits |
|---|---|---|
| 1.1 .env copied into the Docker image (High) | **Fixed** | Current Dockerfile no longer copies .env; .dockerignore excludes .env, local secrets, dependencies, and build output. This verifies source/build-context rules, not the contents of previously built images. |
| 1.2 Runtime secret loader writes .env (Medium–High) | **Open** | The loader still materializes runtime secrets in a file and includes legacy MySQL variables. Deployment commands are intentionally unchanged in this phase. Review runtime host permissions and decide whether to refactor the secret loader in a separate authorized deployment change. |
| 1.3 Database lifecycle coupled to API compute (Critical) | **Needs operational verification** | The source schema now targets PostgreSQL, but repository code cannot prove the production topology, persistence, backup schedule, restore readiness, connection limits, or spend. Verify these in the hosting account and run a restore drill before relying on the migration. |
| 1.4 Catalog/sample seeding runs during API startup (High) | **Open** | Current release still invokes seedDatabase() from src/index.ts. [PR #54](https://github.com/FrankPizz10/beer-passport-server/pull/54) removes that side effect and makes sample seeding an explicit command; CI for its latest head is pending. |
| 1.5 Error middleware is registered before routes (High) | **Fixed** | Merged PR #51 places Sentry’s error handler and a safe final responder after the mounted routers. The PR forwards errors from the follow-request/privacy routes it modifies. **Open follow-up:** Express 4 does not automatically forward rejected promises from every older bare async handler; the full legacy route set has not been converted or audited here. |
| 1.6 Auth failures may return HTTP 200 (High) | **Fixed** | Current auth middleware returns 401 for missing/invalid credentials, 403 for authenticated non-admin callers, and 500 for internal failures. Regression coverage exists in the server CI suite. |
| 1.7 Prisma CLI/client version mismatch (Medium) | **Fixed** | Current release pins both prisma and @prisma/client to 4.14.0. |
| 2.1 MySQL-to-PostgreSQL migration decision and completeness (High before relaunch) | **Needs operational verification** | Current schema and migration chain are PostgreSQL-based, and the provider choice is reflected in release code. That does not establish that production contains the full imported data or that its migration history is current; see the evidence below. |
| 2.2 Friend pairs can be stored in reverse order (Medium) | **Fixed** | The PostgreSQL baseline adds friends_user_order_check (user_1 < user_2); current application writes use canonical ordering. |
| 2.3 UPC stored as a number (Medium) | **Fixed** | Current schema stores UPC as text, preserving leading zeroes. Duplicate-barcode policy remains an import validation concern. |
| 2.4 Notification uniqueness by message can collapse events (Medium) | **Open** | (user_id, message) remains unique, so some repeated events update an existing notification. PR #51 prevents duplicate notification/push sends for a repeated pending follow request, but does not change general notification history semantics. |
| 2.5 Catalog/history lists may be unbounded (Medium–High) | **Open** | Legacy full-list routes remain unbounded. The database review in [PR #56](https://github.com/FrankPizz10/beer-passport-server/pull/56) records the routes and the mobile compatibility evidence still needed before changing their response shape. |
| 5 Catalog maintenance and bulk-ingestion workflow | **Open** | [PR #55](https://github.com/FrankPizz10/beer-passport-server/pull/55) restores collection administration with audit history. CSV/bulk import, duplicate merge, and full image-source workflow from the initial audit are separate remaining admin work. |
| 3.1 User activity privacy not consistently enforced (High) | **Fixed** | Merged PR #51 enforces private-account rules on the beer log, tried/liked lists, and badge history. Existing pairs count as approved follows; pending requests do not expose activity. |
| 3.2 Admin authorization requires direct API verification (High) | **Needs operational verification** | The server checks the Firebase admin claim before serving /admin/*. Verify configured production claims and exercise non-admin and revoked-claim tokens against staging; code inspection alone does not establish deployed configuration. |
| 4.1–4.3 Apple/Android links and useful web fallback (High for sharing) | **Open** | These findings span the mobile and link-website repositories and were not re-audited in this backend/admin phase. Retain the audit’s required device, signed-out, installed-app, and no-app scenarios. |
| 6.1 Sentry sampling and cost/coverage (Medium) | **Needs operational verification** | Source still configures 100% trace and profile sampling. Confirm actual traffic, Sentry volume, budget, and a staging exception before adjusting sampling. |
| 6.2 Compatibility with older mobile clients (High) | **Open** | Discovery has versioned routes, but this does not version the legacy API. Confirm supported app versions before changing list or response contracts. |
| 6.3 Backups, restore drills, and spend alerts (High) | **Needs operational verification** | These cannot be established from source. Verify backup policy, retention, a tested restore, connection/error alerts, and spend alerts in the hosting account. |

## Confirmed migration evidence and limits

The private recovery handoff records these prior observations from the November 22, 2026 recovery session: the official MySQL 9.6.0 archive signature was verified; the recovered server started; a socket query reported version 9.6.0, the working datadir, port 0, networking disabled, and the dedicated socket; and the user confirmed that SHOW TABLES FROM beersdb returned the 14 expected table names.

Those observations establish that the recovery server started and exposed the expected table names at that time. They do **not** establish exact row counts, table integrity, absence of orphans, a complete dump, a verified checksum, a successful test restore, or production cutover. The handoff explicitly leaves counts, integrity checks, and export verification pending and says to reconfirm the live state in a later approved SSM session. No remote recovery or production operation was performed for this review.

Separately, the current repository contains a PostgreSQL Prisma schema, the PostgreSQL baseline, and later PostgreSQL migrations. This confirms the code’s target provider and migration files only; no production prisma migrate status or PostgreSQL data comparison was obtained.

## Scope decisions still open

- Verify production database topology, backups/restore, migration status, row counts, and brewery-geocode integrity operationally.
- Decide whether general notifications are an event history or intentionally deduplicated by message.
- Coordinate pagination with supported mobile-client versions before changing legacy endpoint contracts.
- Re-audit mobile Universal Links/App Links and the web fallback in their own repositories.
- Review older Express async routes for reliable error forwarding.
