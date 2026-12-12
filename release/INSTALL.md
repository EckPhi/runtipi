# Install the plugin prerelease on official Runtipi

This guide starts with a working **official Runtipi v4.12.0** installation on
Linux AMD64 or ARM64. Keep the official CLI. This is a fork server image with
plugins, not an official update channel. For older installations, follow the
[official upgrade instructions](https://runtipi.io/docs/reference/breaking-updates)
and reach v4.12.0 first.

## Before switching

Schedule downtime and finish active backup/update jobs. Record the current
server image/version and save a copy of `user-config/tipi-compose.yml` if it
exists. Take and verify a restorable backup/snapshot of the complete instance
before starting the fork: PostgreSQL, `.env`, `state`, app definitions and data,
user configuration, backup repositories and their `.plugin-config`, plus the
`runtipi_auth` Docker volume. Include directories relocated by `RUNTIPI_*_PATH`
settings. App archives alone do not back up the Runtipi database. Use your
existing host backup/snapshot process with services stopped for a cold copy;
never copy live PostgreSQL data files. Keep this recovery point outside the
installation directory.

The fork adds database migrations. Returning to official Runtipi may require
restoring this recovery point; removing the image override is not a database
downgrade. Restoring a snapshot also discards changes made since that snapshot.

## Pin the release image

Choose a **published** version from
[the fork releases](https://github.com/EckPhi/runtipi/releases). Do not use a draft,
`latest`, or an example tag that has not been published. The release notes give
the exact image and version. From the root of your Runtipi installation, create
`user-config` if necessary:

```sh
sudo mkdir -p user-config
```

Merge this into `user-config/tipi-compose.yml`, using the exact image tag
from the published release. If `services.runtipi` already exists, add/replace
only the image value under it, preserving other overrides and environment
variables. Do not create a second `services` or `runtipi` YAML key.

```yaml
services:
  runtipi:
    image: ghcr.io/eckphi/runtipi:v4.12.0-plugins.1
```

Keep the official CLI-managed `TIPI_VERSION` in `.env` at `v4.12.0`. The
runtime loads that file and reports the baseline version; use the image
inspection below to identify the fork build. Do not write a prerelease version
into `.env`: it sorts below `4.12.0` and can block apps requiring that baseline.

Pull the exact image explicitly: the official CLI's initial pull uses the base
Compose file and may not pull the overridden image. Replace the tag below with
the published image tag:

```sh
sudo docker pull ghcr.io/eckphi/runtipi:v4.12.0-plugins.1
sudo ./runtipi-cli start
sudo docker inspect runtipi --format '{{.Config.Image}}'
sudo docker inspect runtipi --format '{{.State.Health.Status}}'
```

The image must match your pin and health should become `healthy`. If startup
fails, inspect `sudo docker logs --tail 100 runtipi` before retrying. Sign in at
your usual address and verify your existing apps and settings.

## Install plugins from Mistborn Store

1. Open **Settings → App Stores** and add
   `https://github.com/EckPhi/mistborn-store` if it is not already configured.
2. Refresh the store and open **App Store → Plugins**.
3. Install **Dashboard insights**. Check resource usage and backup status on the
   dashboard; use the **Widgets** menu for visibility preferences. Backup status
   can be unknown until a backup has run.
4. Install **Tailscale** and enter the name of the existing external network
   used by your Tailscale/TSDProxy container. That container must keep the
   network in use, or Runtipi can prune it at startup. Enable attachment in the
   selected app's settings, save, and restart the app. Verify it retains its
   normal network as well as the external network. TSDProxy labels are optional
   and require your own TSDProxy deployment.

[Catalog setup and limitations](https://github.com/EckPhi/mistborn-store/blob/main/plugins/README.md).
App-defined backup hooks require app definitions that declare them. This release
includes the adapter protocol, but does not bundle production Restic/Borg
plugins or remote repositories.

## Updating and returning to official releases

To update the fork, repeat the backup step, change the image override to
the image tag listed in the next release, explicitly pull that image, and run
`sudo ./runtipi-cli start`. Store plugin updates are separate from server image
updates and appear in each plugin's details page.

The official CLI/web updater discovers official releases, not this fork.
Do not use `runtipi-cli update <fork-version>` or replace the CLI with a fork
binary to install these images. Avoid normal runtime updates while evaluating
the fork: the image override stays pinned while the underlying CLI/base Compose
can change independently.

For recovery, stop the fork using the official CLI and restore the verified
pre-upgrade instance backup, including its database, configuration, data, and
auth volume. Restore the original override file (or remove only the image value
introduced above if there was no previous pin). Start the original official
version and verify app health. Preserve any newer data separately before
restoring; plugin repositories are not readable by official Runtipi's backup UI.

## Maintainer release gate

Run **Plugin prerelease** on the exact reviewed ref with a fresh
`v4.12.0-plugins.N` version. It runs CI/integration gates, builds Linux AMD64 and
ARM64 images in the repository owner's GHCR namespace, and creates a **draft**
prerelease. It uses `LOCAL=true` only to omit credential-dependent Sentry upload;
the final runtime remains a production image.

Before publishing the draft:

- Ensure the GHCR package is public and the exact image can be pulled anonymously
  on both architectures. Record image digest and source SHA in release evidence.
- Upgrade a disposable official v4.12.0 instance using this guide, with existing
  apps/data and a pre-existing Compose override. Verify migrations, login and
  app health, and repeat startup to check migrations are not reapplied.
- Install/update/disable/remove the Mistborn plugins; verify a selected app's
  networks after restart, live widgets and per-user visibility preferences.
- Perform a full default backup/restore and a live SQLite hook backup/restore;
  run the real Docker adapter test for the incremental fixture. Check failure
  recovery and that applications without custom backup settings retain default
  behavior.
- Restore the pre-upgrade recovery point and confirm official Runtipi works.

Publish the draft only after these checks pass. Record unverified checks
explicitly; draft creation alone does not prove installation or recovery.
