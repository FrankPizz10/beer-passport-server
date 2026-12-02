# Migration publisher dispatch registration

This default-branch copy registers the manual workflow with GitHub Actions. Select the protected `release/2.0` ref when dispatching, and supply its reviewed HEAD SHA. The job's ref guard skips publishing for dispatches from `master` or any other ref. The migration Dockerfile and the full release runbook live on `release/2.0`; the equivalent workflow there runs after that branch is selected.

Configure the protected `migration-publisher` environment and its restricted OIDC role as described by the release-branch runbook before use. This registration alone creates no AWS resources and publishes nothing. Keep both workflow copies in sync through reviewed changes.
