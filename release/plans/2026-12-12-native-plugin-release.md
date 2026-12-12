# Native Plugin Release Implementation Plan

> Execute inline with the executing-plans skill.

**Goal:** Remove ARM64 emulation from plugin releases and reuse Docker layers.
**Architecture:** Native matrix builds publish by digest; a merge job creates
the version tag after both succeed, then the existing draft release job runs.
**Tech stack:** GitHub Actions, Docker Buildx, GHCR, GitHub Actions cache.
**Spec:** ../specs/2026-12-12-native-plugin-release.md

## Global constraints

- Preserve tests, resolved SHA, version validation, fork image namespace and draft release.
- Native `ubuntu-24.04` AMD64 and `ubuntu-24.04-arm` ARM64 runners.
- Separate cache scopes; push images by digest before publishing the version tag.

## Review focus

- A failed platform build must block manifest and draft release creation.
- Missing artifacts must block merge; require exactly two SHA-256 digests.
- Distinct architectures must not overwrite caches or digest artifacts.
- Version, source and LOCAL build arguments must stay unchanged.
- Manifest must contain both Linux architectures; cache export failure is nonfatal.

## Task 1: Native matrix and manifest merge

**Files:** `.github/workflows/plugin-release.yml`

- [x] Replace the emulated build with two native matrix entries and per-platform caches.
- [x] Upload digest artifacts using pinned actions already used in this repository.
- [x] Add a manifest job that validates two digests and creates/inspects the release tag.
- [x] Make draft release depend on manifest publication.
- [x] Validate YAML, actionlint, and shell snippets; review the workflow dependency graph.
- [ ] Commit and prepare a draft PR. Validate runtime speed with a release run after integration.

Configuration-only change: use workflow/schema and shell validation rather than
application unit tests. Existing release run remains monitored independently.

Validation: actionlint v1.7.12 and git diff --check pass. Shell fixture checks pass for zero, one, three and malformed digests; missing Linux architecture is rejected; both architectures including provenance entries succeed. Live native-run timing remains pending integration.

Ruling: plans live under release/ because docs/ is an upstream submodule. No upstream docs changes.
