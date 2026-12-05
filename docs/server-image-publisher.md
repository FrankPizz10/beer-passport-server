# Server application image publisher

This workflow runs when a reviewed commit is pushed to `release/2.0`. It
publishes the BeerPassport application image under an immutable commit tag,
records the source SHA in OCI metadata, and attests the digest. The protected
`server-image-publisher` environment pauses the job for reviewer approval
before it receives AWS credentials. The workflow does not run migrations or
deploy a container.

## Required publisher setup

The production owner must provision these items through the approved AWS and
GitHub configuration process:

- Immutable ECR repository `beerpassport-server-api` in account
  `149290600858`, region `us-east-1`.
- A GitHub Actions OIDC role with push access only to that repository and
  identity verification permissions. Configure its ARN as the
  `server-image-publisher` environment variable
  `BP_SERVER_IMAGE_PUBLISH_ROLE_ARN`.
- A protected GitHub environment named `server-image-publisher` restricted
  to deployments from `release/2.0`, with a required reviewer gate.

Do not grant this publisher deployment, database, or secret-read permissions.
Do not reuse the admin API repository or publisher credentials.

## Publish

1. Review and merge the application changes into `release/2.0`.
2. The publisher workflow starts for the resulting branch commit and verifies
   that the checked-out source SHA matches the pushed SHA.
3. Approve the `server-image-publisher` environment only after checking the
   source revision and branch.
4. Confirm the workflow verifies the AWS account and immutable repository,
   then records the full source SHA, image digest and attestation.

## Runtime contract

The container reads runtime configuration from its process environment.
Production supplies it from the approved root-only host env file using Docker's
`--env-file`; the application does not call Secrets Manager, require AWS
credentials, or write secret values to `.env`. Local development can continue
to use a project `.env` file. Required values are `DATABASE_URL` and the listed
Firebase Admin credential fields. `SENTRY_DSN` is optional. Set the non-secret
`PORT` to `3000` in the container environment. `DATABASE_URL` must use a
dedicated, approved server runtime role; do not substitute the collection-admin
writer URL or migration credentials. The app startup checks PostgreSQL and
the public `/health` endpoint reports only whether a trivial database query
succeeds. Production migrations run in the coordinated migration step, not in
app-container startup.
The source-reviewed PostgreSQL grants and safe credential provisioning
procedure are documented in
[server-runtime-database-role.md](server-runtime-database-role.md).

## Deployment remains a separate release gate

This publisher does not deploy the image. Do not deploy it until the reviewed
coordinated release path can verify its provenance and digest and target the
BeerPassport application. The production account must have a versioned server
deployment target, the approved runtime secret contract and database role, and
the Caddy/DNS route for `api.beer-passport.com`. The admin API health endpoint
is not evidence that this application image is serving requests.
