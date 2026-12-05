# Server application image publisher

This workflow builds the BeerPassport application image from an exact reviewed
commit on `release/2.0`, publishes it under an immutable commit tag, records
the source SHA in OCI metadata, and attests the published digest. It does not
run migrations or deploy a container.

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

1. Confirm the current `release/2.0` HEAD is the reviewed source commit.
2. Run **Actions → Publish reviewed server application image** on
   `release/2.0` with the full commit SHA.
3. Approve the protected publisher environment only after checking the branch
   and SHA.
4. Confirm the workflow verifies source identity, the AWS account, and the
   immutable ECR repository. Record the full source SHA and the
   `sha256:…` digest from the run summary.

## Deployment remains a separate release gate

This publisher does not deploy the image. Do not deploy it until the reviewed
coordinated release path can verify its provenance and digest and target the
BeerPassport application. The production account must have a versioned server
deployment target, the approved runtime secret contract and database role, and
the Caddy/DNS route for `api.beer-passport.com`. The admin API health endpoint
is not evidence that this application image is serving requests.
