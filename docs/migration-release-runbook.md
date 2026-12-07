# BeerPassport production migration release runbook

This procedure publishes a reviewed Prisma migration image, then applies it before deploying the matching BeerPassport API image. It uses the existing GitHub Actions, ECR, Lightsail snapshot, and SSM deployment path. It does not change how the server is hosted or deployed.

## Who does what

- **You (CTO):** Review and merge the backend change, approve the migration publisher and production GitHub environments, check the release inputs, and approve the production release. Do not approve a release whose source commit, image digests, or snapshot you cannot identify.
- **GitHub Actions:** Build and attest immutable images, verify provenance and snapshot freshness, then run the migration SSM document followed by the API deployment SSM document.
- **Stop on uncertainty:** A failed or timed-out migration is not safe to retry blindly. Inspect the workflow/SSM result and Prisma migration ledger first. Never repair migration history by manually inserting rows.

## Release sequence

### 1. Review and merge the backend migration

1. Create a backend PR targeting `release/2.0`. Include the Prisma schema change and its checked-in migration. Keep the change **expand-and-contract**: the migration must remain compatible with the currently deployed API because the migration runs before the new API image is deployed. Put destructive cleanup in a later release after old code no longer needs the old schema.
2. **Your review:** Review the migration SQL and its data impact, lock/runtime implications, and compatibility with both the current and proposed API. Confirm the PR’s CI passes, including the disposable PostgreSQL migration rehearsal that applies the migration image twice.
3. Merge only after that review. Record the full resulting `release/2.0` commit SHA. If the branch advances later, review the new head before publishing; the publisher requires the submitted SHA to equal the workflow’s checked-out `HEAD`.

### 2. Publish the migration image

1. In `beer-passport-server`, open **Actions → Publish reviewed migration image → Run workflow**. Select `release/2.0` and enter the full reviewed commit SHA in `reviewed_sha`.
2. **Your review/approval:** Approve the protected `migration-publisher` environment only after confirming the selected branch and SHA. The workflow verifies the clean checkout, exact SHA, AWS account, immutable ECR repository, and then builds the canonical `Dockerfile.migrations` image and attests its digest.
3. Wait for the entire workflow to succeed. Record both the backend source SHA and the published `sha256:…` migration image digest from its run summary. A pushed image without a successful attestation is not deployable.

### 3. Publish the admin API image

1. In `beer-passport-admin`, use **Actions → Publish attested admin image** for the reviewed `master` commit you intend to release.
2. **Your review/approval:** Approve its protected publisher environment after checking that commit. Wait for success and record the immutable admin image digest and its source commit.

### 4. Prepare and verify the production snapshot

1. Create a recoverable Lightsail snapshot of `beerpassport-prod` using the existing backup procedure. Do not change the backup or deployment method as part of a migration release.
2. **Your review:** Confirm the exact snapshot name and that it is `available`, is from `beerpassport-prod`, and will be less than 24 hours old when the release workflow checks it. If it is unavailable or stale, stop and create/confirm a fresh snapshot first.

### 5. Dispatch the coordinated production release

1. In `beer-passport-admin`, open **Actions → Coordinated production release → Run workflow** on `master`.
2. Enter these four inputs carefully:
   - `backend_commit`: the full server source SHA used for the migration image.
   - `migration_digest`: the attested immutable migration image digest from step 2.
   - `admin_digest`: the attested immutable API image digest from step 3.
   - `snapshot`: the exact available, recent production snapshot name from step 4.
3. Dispatch the workflow. It first checks that coordinated releases are enabled and legacy automatic API deployment is disabled. It verifies both image attestations against their repository, workflow, source commit, and branch, and checks snapshot origin, availability, and age. If any check fails, stop and resolve the cause; do not bypass the check.
4. **Your production approval:** GitHub pauses at the protected `production` environment. Review the workflow run, all four inputs, verified image/source identities, and snapshot before approving. Approval authorizes the workflow to proceed; it does not merge code.
5. After approval, watch the job to completion. It sends `BeerPassportMigrateAdmin` version 1 with the migration digest and waits for SSM `Success`. Only then does it send `BeerPassportDeployAdmin` version 2 with the admin digest and wait for SSM `Success`. Confirm both steps and the overall run succeeded.

### 6. Verify and record the release

1. Confirm the coordinated-release workflow is successful, including both migration and API deployment steps. Retain its URL, backend SHA, migration digest, admin source SHA/digest, snapshot name, and SSM command IDs in the release record.
2. **Your post-release check:** Use the existing production health/monitoring and product smoke-check procedure to verify API readiness and the changed behavior. Check relevant error logs. A successful workflow means the SSM commands returned success; it is not a substitute for checking application behavior.
3. If migration succeeds but deployment or product checks fail, do not assume rolling the API image back reverses the database. Keep the schema compatible with the previous API, inspect the failed step and migration ledger, and choose a reviewed recovery or forward fix. Escalate before retrying when the migration outcome is unknown.

## Stop conditions and recovery

- **Publisher or attestation fails:** Do not deploy that image. Correct the reviewed source/workflow issue, then publish from a newly reviewed commit. ECR tags are immutable; do not try to overwrite one.
- **Snapshot validation fails:** Stop before production approval. Confirm/create a fresh available snapshot using the established backup procedure.
- **Migration SSM command fails, times out, or its outcome is unknown:** Stop. Capture the workflow/SSM command ID and inspect its invocation and Prisma migration status/ledger before deciding whether to retry. Do not send the API deployment command separately unless following an explicitly reviewed recovery plan.
- **Migration succeeds but API deployment fails:** The database may already be changed. Do not rerun the migration or restore a snapshot by reflex. Inspect the migration ledger and deployment state; preserve compatibility and use the reviewed application recovery/forward-fix plan.
- **Any required input or approval is unclear:** Do not approve or dispatch. Reconcile the source SHA, image digest, and snapshot with their successful publisher records first.

## What has been tested, and what has not

- CI has successfully built the canonical migration image and applied/reapplied its migration set against disposable PostgreSQL.
- The coordinated production workflow has successfully verified image provenance and a recent snapshot, applied the harmless migration smoke change, and deployed the API image. See [the successful coordinated release run](https://github.com/FrankPizz10/beer-passport-admin/actions/runs/47055378233) and [the migration rehearsal run](https://github.com/FrankPizz10/beer-passport-server/actions/runs/47037149615).
- This proves the release chain and a harmless migration path worked. It does **not** prove that destructive/data-heavy migrations, interrupted migrations, or database rollback are safe. Review those risks per migration and rehearse representative changes before production.

## Workflow references

- [Migration image publisher](https://github.com/FrankPizz10/beer-passport-server/blob/release/2.0/.github/workflows/publish-migrations.yml)
- [Coordinated production release](https://github.com/FrankPizz10/beer-passport-admin/blob/master/.github/workflows/coordinated-release.yml)
- [Migration artifact notes](migration-artifact.md)
- [Migration publisher setup and provenance](migration-publisher.md)
