# Declarative backup backends

Runtipi uses local `.tar.gz` backups unless an operator selects an installed,
enabled plugin with the `backup-backend` capability and a `backup_backend`
definition. Select the global default in Settings, or override it and configure
per-app fields in an app's Backups tab. `Use global default` also allows an app
to inherit future global changes. Settings apply to the next operation.

Existing archives stay in their original directories and format. Select Local
archive to list, restore, download, or upload them. Changing backend does not
convert or delete backups. An unavailable selected plugin produces an error;
Runtipi never silently switches repositories. Reinstall/enable it or explicitly
select another backend. Removing a plugin retains its settings and repository.
Migration rollback, restart recovery, and migration-backup retention always use
full local archives, even when a plugin is selected.

## Manifest protocol v1

See [the fixture manifest](content-addressed/plugin.json) for a complete example.
The manifest is declarative; no plugin code runs in the Runtipi process.

```json
{
  "capabilities": ["backup-backend"],
  "backup_backend": {
    "version": 1,
    "image": "your-backend:1",
    "commands": {
      "create": ["/adapter", "create"],
      "list": ["/adapter", "list"],
      "restore": ["/adapter", "restore"],
      "delete": ["/adapter", "delete"],
      "prune": ["/adapter", "prune"]
    },
    "environment": {
      "REPOSITORY_PASSWORD": { "scope": "global", "setting": "PASSWORD" }
    }
  }
}
```

`environment` references fields declared in `settings.global` or
`settings.per_app`. Names must be uppercase environment identifiers and cannot
start with `RUNTIPI_`. Values are passed as environment data. Commands are
executable/argument arrays, never interpolated host shell strings. Each operation
runs a fresh container using its declared executable as the entrypoint. Package
any adapter scripts and executables in the image. A Restic or Borg image adapter
must translate that tool's output to this protocol; their native list output is
not the Runtipi protocol.

Images already present on the daemon are reused. Missing images are pulled.
Use versioned immutable tags or image digests and change the manifest image when
updating backend code. Containers have no network, a read-only root filesystem,
a private writable `/tmp`, no additional host mounts, and no Docker socket.
This initial protocol supports local repositories; remote repository profiles
and network access are outside its scope.

| Operation | Mounted directories                           | Required result                                        |
| --------- | --------------------------------------------- | ------------------------------------------------------ |
| create    | `/snapshot` read-only; `/repository` writable | One JSON backup entry on stdout                        |
| list      | `/repository` read-only                       | A JSON array of backup entries on stdout               |
| restore   | `/repository` read-only; `/restore` writable  | Exit 0 after materializing the selected snapshot       |
| delete    | `/repository` writable                        | Exit 0 after deleting the selected snapshot            |
| prune     | `/repository` writable                        | Exit 0 after retention and optional garbage collection |

A backup entry is `{"id":"snapshot123","date":1795840000000,"size":null}`.
`date` is a nonnegative safe integer in epoch milliseconds. `size` is a
nonnegative safe integer of bytes or `null` when the backend cannot provide a
meaningful snapshot size. IDs are unique within an app repository, start with an
ASCII letter or digit, contain only letters, digits, `.`, `_`, `:`, or `-`, do
not contain `..`, and have at most 256 characters. Runtipi treats them as opaque
identifiers, not filenames. List output must not contain duplicate IDs.

Reserved environment variables:

- `RUNTIPI_APP_URN`: the app's full URN, including its store.
- `RUNTIPI_REPOSITORY`, `RUNTIPI_SNAPSHOT`, `RUNTIPI_RESTORE`: the fixed paths above.
- `RUNTIPI_BACKUP_ID`: the identifier for restore/delete.
- `RUNTIPI_MAX_BACKUPS`: the count for prune; retain the newest N snapshots for this app.

Zero retention means unlimited and Runtipi skips prune. Retention runs only
after successful creation; failure is logged as a warning without invalidating
the newly created backup. Delete should be idempotent. Create must initialize
an empty repository and publish its snapshot only after it is complete. List
must return `[]` for an empty repository without writing to its read-only mount.
Restore must work against a read-only repository (disable tool-specific locks or
use private lock storage in the adapter).

Log diagnostics to stderr, never stdout. Nonzero exit, invalid output, more
than 4 MiB of combined stdout/stderr, cancellation, or a one-hour timeout fails
the operation. Runtipi does not echo container stderr or invalid JSON into its
errors, because those may contain credentials. The adapter owns repository
atomicity and recovery after an interrupted write.

## Shared app consistency and restore safety

Runtipi runs app backup hooks, applies stop/include policy, stages data and
metadata, and restarts a previously running app **before** handing the snapshot
to the backend. Backend failures are reported through the existing app job
flow; stopped apps remain stopped. Restart failures preserve the existing
`BackupRecoveryError` behavior.

The snapshot contains the same `app-data`, `app`, optional `user-config`, partial
manifest, and migration metadata used by local archives. Restore writes only to
an empty temporary destination. Runtipi inventories and validates that tree,
rejects unexpected roots/types and hard links, checks partial selections and
migration history, then applies the existing transactional restore and hooks.
The plugin must preserve symlinks, modes, and ownership. Never follow symlinks
while collecting or restoring snapshot files. Never hard-link restored files to
the repository.

Repository directories are Runtipi-managed under `backups/.repositories`,
separated by hashes of the full plugin and app URNs. Plugin operation staging
uses `backups/.plugin-staging` so sibling containers can mount it through the
Docker host's actual backup mount. Mount discovery fails explicitly when the
backend is not running in a container with accessible mounted backup storage.
Operations hold the plugin lifecycle lock, so plugin updates/config changes,
removal, and repository mutations cannot race an active operation. Orphan
containers are removed before stale plugin staging is cleared at startup when
prior plugin operations exist, and before repository access after a restart.

## API compatibility

Restore/delete accept existing local `{"filename":"app-store-123.tar.gz"}`
requests, or `{"backendId":"plugin:store","id":"snapshot123"}`. Do not send
both forms. Explicit references remain tied to their backend if settings change.
Listing accepts an optional `backendId` query, defaults to the active backend,
and returns backend identity even when its list is empty. Entries include
`backendId`, `backendName`, and `download`. File transfer endpoints remain local.
Per-app settings use full plugin URNs in `app.config.plugins` to avoid collisions
between stores.

## Incremental test fixture

The [content-addressed fixture](content-addressed/backend.py) stores file contents
once by SHA-256 and publishes independent snapshot manifests. It demonstrates
incremental reuse, retention/garbage collection, ownership, modes, symlinks, and
an injected create failure. It is a protocol fixture, not a production backup
product.

```sh
docker build -t runtipi-backup-fixture:1 examples/backup-backends/content-addressed
```

Publish its `plugin.json` under `plugins/incremental-fixture/` in a test app
store commit; the store supplies the manifest's URN. Install it through Plugins,
then select it in an app's Backups tab. `FAIL_CREATE` is a per-app test toggle.
Store installation stages files from a Git commit, so an uncommitted plugin
folder is insufficient.

The real Docker integration test must run inside the backend container (so its
hostname and storage mounts describe the actual Docker environment), with the
fixture image built on the same daemon:

```sh
RUNTIPI_BACKUP_DOCKER_TEST=1 bun run --cwd packages/backend test:integration \
  src/tests/integration/plugin-backup.docker.test.ts
```

For the repository dev container, copy `packages/backend/vitest.integration.config.mts`
into `/app/packages/backend/` first; the development image omits test config files.
The test uses its own temporary storage root and removes it afterward.

Repository keys declared as generated (`random`) per-app fields require an
explicit save in the app's backup settings before first use. They are never
regenerated implicitly while opening a repository. Global configuration survives
plugin removal/reinstallation in private files under `backups/.plugin-config`;
per-app repository settings are retained there as well when an app is removed
without deleting its backups. Keep this configuration directory with repository
storage when moving an instance. Explicit app backup removal deletes that app's
retained settings and complete repository, including unreferenced blobs.

Accepted queued backup/restore jobs capture the backend definition and settings
at admission. Their opaque reservation expires after an hour and does not
survive a backend process restart; an expired restore is rejected before the app
is stopped. Disabling/removing a plugin prevents new operations while an already
accepted operation uses its captured definition. Stale containers are reconciled
at startup even when their plugin is disabled. Failed container cleanup blocks
further plugin operations until reconciliation succeeds.
