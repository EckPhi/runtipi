Plugin prerelease **@VERSION@**, based on official Runtipi v4.12.0.

Source commit: `@SOURCE_SHA@`
Image: `@IMAGE@` (Linux AMD64 and ARM64)

Includes the Plugins store tab and lifecycle, per-app Compose customization,
app-defined backup/restore hooks, declarative backup adapters, and dashboard
widgets. Production Restic/Borg adapters are not bundled.

## Install on an existing official installation

First follow [the backup and recovery prerequisites](https://github.com/EckPhi/runtipi/blob/@SOURCE_SHA@/release/INSTALL.md).
Keep the official CLI. In the installation directory, merge these values into
`user-config/tipi-compose.yml`, preserving existing overrides:

```yaml
services:
  runtipi:
    image: @IMAGE@
```

Then run:

```sh
sudo docker pull @IMAGE@
sudo ./runtipi-cli start
```

Add or refresh `https://github.com/EckPhi/mistborn-store` in Settings → App Stores,
then open App Store → Plugins to install Tailscale or Dashboard insights.
Keep the official CLI-managed version in `.env` at v4.12.0. The runtime reports
that baseline; inspect the container image to identify the fork build.
The official `runtipi-cli update` command does not select this fork release.
Returning to official Runtipi may require restoring the pre-upgrade database
and instance snapshot; removing the override alone is not a migration rollback.

## Release validation

This release starts as a draft. Maintainers must record the image digest,
anonymous multiarch pulls, official-install upgrade, catalog lifecycle,
network/widget checks, backup/restore and recovery evidence before publishing.
