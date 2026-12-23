# BeerPassport server agent instructions

Follow the project hub (FrankPizz10/beer-passport-project) AGENTS.md and launch guidance. Use a feature branch based on `release/2.0`. Frank reviews and merges. Production operations require separate approval.

## Shared engineering workflow

Read the hub's `docs/ENGINEERING_WORKFLOW.md` for the engineering workflow and
`docs/cli.md` for authoritative `bp` syntax, side effects and ownership rules.
From the hub checkout, use `./bp status` and `./bp doctor` to inspect local
state, and `./bp check server` for the local lint, test and build checks. These
checks do not replace server CI database integration and release checks. Verify
the installed CLI and hub checkout before relying on documented commands.

Inspect the server's local Compose documentation and data effects before using
`./bp up shared`; it may migrate and seed the local database. Never stop
borrowed services or use local tooling against production.

## Startup and recovery

From the hub, use `./bp status` and `./bp doctor` for read-only local workspace diagnostics, `./bp services` for bounded listener checks, `./bp check server` for the focused lint/test/build pass, `./bp runtime server` to resolve the declared Node/npm runtime, and `./bp exec server -- <command>` for commands that need it. Set `BP_SERVER_ROOT` when working in a non-default checkout. `./bp up shared` may migrate and seed the local database; inspect the Compose documentation and data effects first. Only the starter/owner may use `./bp down --owned`; borrowed services must remain running. A listener response from `./bp services` does not establish service identity or health. Follow the hub `docs/ENGINEERING_WORKFLOW.md` lifecycle and exact syntax/side effects in `docs/cli.md`.

Use focused tests while iterating, then run the applicable broader check pass before publication. Record the exact commands and results. Investigate failures against the current base and relevant CI evidence, and distinguish pre-existing baseline failures from regressions; do not hide failures or change unrelated behavior to make checks pass. Local checks do not replace CI's disposable PostgreSQL migration/release checks.

Before publishing, verify the current `release/2.0` head, relevant overlapping PRs and branch ancestry, then review the complete diff and run `git diff --check`. Verify the resulting PR head and applicable CI after pushing. Do not modify unrelated PR work, merge the PR, deploy, or use production services. Use only local configuration and credentials approved for development.

For diagnostics, prefer bounded output and targeted searches; do not dump full logs, process environments, secrets or unrelated files. Request scoped recovery for the failed operation when available. Continue independent work and required validation while reporting progress. Finish authorized PR delivery or report the exact unresolved dependency, attempted recovery, remaining work and minimum action needed. Preserve other checkouts, running services and user changes.
