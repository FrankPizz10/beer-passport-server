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

From the project hub run `python3 scripts/startup.py server --root /absolute/path/to/checkout` with the actual checkout path, or use equivalent Git and GitHub checks. See hub `issues/017-agent-startup.md`. Inspect existing work and PR overlap. Use `--local` for offline evidence. Verify remote state separately before publishing.

Request scoped recovery for the failed operation when available. Continue independent work and required validation while reporting progress. Finish authorized PR delivery or report the exact unresolved dependency, attempted recovery, remaining work and minimum action needed. Preserve other checkouts, running services and user changes.
