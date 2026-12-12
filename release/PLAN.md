# Plugin prerelease delivery plan

Approved scope: retain the existing upstream v4.12.0 baseline; no upstream develop merge/rebase. Use Mistborn Store for production plugin listings; use the official CLI with a pinned fork server image.

1. Replace the branch release path with fork-owned image publishing, version validation, resolved source SHA, CI/integration gates, multiarch image, and a draft prerelease with concrete install instructions. Keep upstream-only CLI release dispatch out of the fork path.
2. Add Tailscale and dashboard-insights manifests to Mistborn Store. Keep the incremental backup fixture explicitly test-only. Validate the catalog against the fork's actual manifest schema and add store-side checks for catalog structure.
3. Add a guide for official v4.12.0 installations: backup, Compose override, explicit image pull, official CLI restart, Mistborn catalog setup, future upgrades and database-aware recovery. Link from both READMEs.
4. Verify workflow syntax, manifest compatibility and relevant suites. Build/run integrated upgrade smoke where Linux/Docker access is available. Prepare changes for review; do not claim installation/recovery verification without observed results.

Review focus: invalid version inputs; publishing to upstream namespace; CLI update accidentally selecting upstream image; missing existing Compose overrides; database migrations on rollback; external networks removed while unused; plugin defaults disabled; catalog URNs assigned by store.
