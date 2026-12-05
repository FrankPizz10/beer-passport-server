# Server application image publisher

This workflow builds the BeerPassport application image from an exact reviewed
commit on `release/2.0`, publishes it under an immutable commit tag, records
the source SHA in OCI metadata, and attests the published digest. It does not
run migrations or deploy a container.

GitHub requires a `workflow_dispatch` file to exist on the repository's
default branch before it can be dispatched. PR #71 registers this workflow on
`master`; this release-branch PR keeps the same workflow file alongside the
reviewed source. Keep both copies synchronized.

## Required publisher setup

Before dispatch, the production owner must provision these items through the
approved AWS and GitHub configuration process:

- Immutable ECR repository `beerpassport-server-api` in account
  `149290600858`, region `us-east-1`.
- A GitHub Actions OIDC role with push access only to that repository and
  identity verification permissions. Configure its ARN as the
  `server-image-publisher` environment variable
  `BP_SERVER_IMAGE_PUBLISH_ROLE_ARN`.
- A protected GitHub environment named `server-image-publisher` with the
  required reviewer gate.

Do not grant this publisher deployment, database, or secret-read permissions.
Do not reuse the admin API repository or publisher credentials.

## Publish

1. Merge/review the publisher registration on `master` and the matching
   source-branch publisher on `release/2.0`; then confirm both copies match.
2. Confirm the current `release/2.0` HEAD is the reviewed source commit.
3. Run **Actions → Publish reviewed server application image** and select
   `release/2.0`; enter the full source commit SHA.
4. Approve the protected publisher environment only after checking the branch
   and SHA.
5. Confirm the workflow verifies source identity, the AWS account, and the
   immutable ECR repository. Record the full source SHA and the
   `sha256:…` digest from the run summary.

## Runtime contract

The production image expects the dedicated Secrets Manager secret `prod/beerpassport/server` (or an explicit `SECRET_NAME`) with `DATABASE_URL` and the listed Firebase Admin credential fields. `SENTRY_DSN` is optional. Set the non-secret `PORT` to `3000` in the container environment. `DATABASE_URL` must be the approved application role; do not substitute the collection-admin writer URL or migration credentials. The app startup checks PostgreSQL and the public `/health` endpoint reports only whether a trivial database query succeeds. Production migrations run in the coordinated migration step, not in app-container startup.

## Deployment remains a separate release gate

This publisher does not deploy the image. Do not deploy it until the reviewed
coordinated release path can verify its provenance and digest and target the
BeerPassport application. The production account must have a versioned server
deployment target, the approved runtime secret contract and database role, and
the Caddy/DNS route for `api.beer-passport.com`. The admin API health endpoint
is not evidence that this application image is serving requests.
