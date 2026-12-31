# Local API image provenance

The local Compose file accepts the VCS_REF, BP_BUILD_DIRTY and
BP_BUILD_FINGERPRINT build arguments. The hub CLI supplies them for new local
stacks. `node scripts/local-build-provenance.cjs` prints the current checkout
SHA, dirty flag and SHA-256 fingerprint of Dockerfile inputs. Keep its input
list aligned with Dockerfile COPY instructions and .dockerignore.

The fingerprint includes tracked and untracked inputs in the copied paths.
The dirty flag describes the entire Git worktree. The image labels record
build assertions. Docker supplies the image ID and creation time at inspection.
Unlabeled images remain usable and are reported as untracked.

Coordinate any rebuild with the owners of active sessions. Local Compose
startup also runs migrations and seeding. The hub does not automatically rebuild
a running stack.
