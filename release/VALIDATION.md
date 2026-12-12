# Plugin release validation

## Production startup regression (2026-12-12)

- Shipped `v4.12.0-plugins.1` reproduced the fatal missing `express` error in a
  disposable production-image test with PostgreSQL and RabbitMQ.
- Nest ServeStaticModule uses `createRequire` to load Express at runtime. The
  final image must install it, and the backend bundle must externalize it.
- The corrected Linux ARM64 image serves `/api/health` and the built frontend.
  The release workflow now runs this probe for each architecture before exposing
  the version tag or creating its draft release.
- The probe uses disposable services and temporary filesystems, the image's
  default startup command, and no host data, ports, or Docker socket. It does
  not establish CLI upgrade/recovery or live app lifecycle compatibility.

## Original preparation evidence

Prepared against fork develop `9d5ac9d8adb6327f1604fdea252a13d8bc171ccb`
(which contains official v4.12.0). No upstream develop synchronization performed.

Observed locally:

- Frozen-lockfile dependency installation and shared package build passed.
- Common package suite: 84 passed; explicit plugin manifest/app backup policy
  suites: 44 passed.
- Targeted backend suites: 93 passed across plugin lifecycle, example manifests,
  Compose patches, widget service and backup manager.
- Mistborn Store full suite: 360 passed; lint completed with existing warnings.
- Both Mistborn manifests validated against this runtime's actual manifest schema.
- New workflow passed actionlint including shellcheck. Legacy workflow edits
  passed actionlint with shellcheck disabled (pre-existing shell warnings).
- Release resolver accepted v4.12.0-plugins.1, rejected malformed/zero/wrong-base
  versions, emitted the lowercase fork namespace and stable-compatible build ID.
- Production image built locally for Linux ARM64 with LOCAL=true. This verifies
  packaging, not runtime installation; AMD64/multiarch publication remains pending.
- Read-only review identified prerelease version ordering. Installation now pins
  only the image and retains official CLI-managed v4.12.0 in .env. Image build
  metadata uses v4.12.0+plugins.1. No config precedence changes were introduced.

Initial tests using a shared dependency symlink had an Effect version mismatch;
the passing backend results above use this worktree's exact frozen dependencies.

Pending before publishing:

- Remote CI and multiarch image build, anonymous GHCR pulls and image digest.
- Official v4.12.0 upgrade/migration/restart using a disposable instance.
- Live catalog lifecycle, Tailscale network behavior, widget preferences.
- Backup/restore round trips, Docker adapter integration and recovery to the
  official instance from a verified pre-upgrade backup.

Automatic approval review rejected the local live CLI test: mounting the host
Docker socket gives the downloaded official CLI control over unrelated Docker
containers/volumes. Explicit user approval is pending. No socket workaround was
attempted, and no existing Runtipi deployment was modified. Do not mark the
release install/recovery checks complete until observed.
