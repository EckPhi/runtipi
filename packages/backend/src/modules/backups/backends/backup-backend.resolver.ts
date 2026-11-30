import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { BackupConfigStore } from '@/modules/plugins/backup-config-store';
import { PluginsRepository } from '@/modules/plugins/plugins.repository';
import { validateAppPluginConfig, validatePluginConfig, type PluginConfig } from '@/modules/plugins/plugin-config.helpers';
import { isBelowMinTipiVersion } from '@/common/helpers/version-helpers';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { backupBackendIdSchema, type BackupBackendDefinition } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import type { BackupBackend } from './backup-backend';
import { ensureBackupDirectory } from './backup-mounts';
import { PluginBackupBackend } from './plugin-backup.backend';
import { bounded, PluginContainerRunner } from './plugin-container.runner';

const key = (value: string) => createHash('sha256').update(value).digest('hex');
type Selection = { appUrn: AppUrn; id: string; name: string; definition: BackupBackendDefinition; environment: Record<string, string> };
type Reservation = { selection: Selection; expires: number };

@Injectable()
export class BackupBackendResolver {
  private readonly reservations = new Map<string, Reservation>();
  constructor(
    private readonly plugins: PluginsRepository,
    private readonly marketplace: MarketplaceService,
    private readonly apps: AppsRepository,
    private readonly config: ConfigurationService,
    private readonly runner: PluginContainerRunner,
    @Inject(APP_ASYNC_MUTEX) private readonly mutex: AsyncMutex,
    @Optional() private readonly retainedConfig?: BackupConfigStore,
  ) {}

  async selectedId(appUrn: AppUrn) {
    const app = await this.apps.getAppByUrn(appUrn);
    return backupBackendIdSchema.assert(app?.config.backupBackend || this.config.get('userSettings').backupBackend || 'local');
  }

  private async installed(id: string) {
    const row = await this.plugins.getPluginByUrn(id);
    const manifest = row ? await this.marketplace.getInstalledPluginInfo(id as AppUrn).catch(() => null) : null;
    if (
      !row?.enabled ||
      !manifest?.backup_backend ||
      !manifest.capabilities.includes('backup-backend') ||
      isBelowMinTipiVersion(this.config.get('version'), manifest.min_tipi_version)
    ) {
      throw new BadRequestException(`Backup backend ${id} is unavailable. Enable or reinstall it, or choose another backend.`);
    }
    return { row, manifest };
  }

  async available() {
    const result = [
      {
        id: 'local',
        name: 'Local archive',
        download: true,
        fields: [] as NonNullable<Awaited<ReturnType<MarketplaceService['getInstalledPluginInfo']>>>['settings']['per_app'],
      },
    ];
    for (const row of await this.plugins.getPlugins()) {
      try {
        const { manifest } = await this.installed(row.urn);
        result.push({ id: row.urn, name: manifest.name, download: false, fields: manifest.settings.per_app });
      } catch {
        /* Disabled/incompatible backends are not selectable. */
      }
    }
    return result;
  }

  private repository(id: string, appUrn: AppUrn) {
    return path.join(this.runner.root, '.repositories', key(id), key(appUrn));
  }

  // Backend hashes (directory names) that hold a non-empty repository for this app.
  async repositoryCandidates(appUrn: AppUrn) {
    const root = path.join(this.runner.root, '.repositories');
    const directories = await fs.promises.readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const candidates: string[] = [];
    for (const directory of directories) {
      if (!/^[a-f0-9]{64}$/.test(directory)) throw new BadRequestException('Unsafe backup repository');
      const candidate = path.join(root, directory, key(appUrn));
      const contents = await fs.promises.readdir(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (contents.length) candidates.push(directory);
    }
    return candidates;
  }

  async deleteRepositories(appUrn: AppUrn) {
    const candidates = await this.repositoryCandidates(appUrn);
    if (candidates.length) await this.runner.prepare();
    const appKey = key(appUrn);
    // Removal is a local directory delete, so it does not need the plugin to be
    // installed: repositories of removed or disabled backends are retired too.
    for (const backendKey of candidates) {
      const release = await this.acquire(this.repositoryLock(backendKey, appKey));
      try {
        // A container quarantined after a failed cleanup may still write here;
        // reconcile again once no other command holds this repository.
        await this.runner.prepare();
        const repository = path.join(this.runner.root, '.repositories', backendKey, appKey);
        await ensureBackupDirectory(this.runner.root, repository);
        // Explicit remove-all also retires incremental blobs, indexes, and lock files.
        await fs.promises.rm(repository, { recursive: true, force: true });
      } finally {
        release();
      }
    }
    await this.retainedConfig?.removeApp(appUrn);
  }

  async retainedAppSettings(appUrn: AppUrn, id: string) {
    return (await this.retainedConfig?.read(id, appUrn)) ?? {};
  }

  async validateSettings(id: string, input: PluginConfig) {
    backupBackendIdSchema.assert(id);
    if (id === 'local') return {};
    const { manifest } = await this.installed(id);
    const result = validateAppPluginConfig(manifest.settings.per_app, input);
    if (!result.success) throw new BadRequestException(result.reason);
    return result.config;
  }

  private async snapshot(appUrn: AppUrn, id: string): Promise<Selection> {
    const { row, manifest } = await this.installed(id);
    const app = await this.apps.getAppByUrn(appUrn);
    const perAppInput = (app?.config.plugins as Record<string, PluginConfig> | undefined)?.[id] ?? (await this.retainedAppSettings(appUrn, id));
    // Random repository keys must be persisted by the settings endpoint, never
    // synthesized by a read/create operation and then silently discarded.
    for (const [fields, values] of [
      [manifest.settings.global, row.globalConfig],
      [manifest.settings.per_app, perAppInput],
    ] as const) {
      if (
        fields.some(
          (field) =>
            field.type === 'random' && field.default === undefined && (values[field.env_variable] === undefined || values[field.env_variable] === ''),
        )
      ) {
        throw new BadRequestException(`Save backup settings for ${id} before using its repository`);
      }
    }
    const global = validatePluginConfig(manifest.settings.global, row.globalConfig);
    const perApp = validateAppPluginConfig(manifest.settings.per_app, perAppInput);
    if (!global.success || !perApp.success) throw new BadRequestException(`Backup backend ${id} has invalid settings`);
    // Retain per-app keys outside the app row (they must survive an uninstall that
    // keeps backups), but only write when they changed: this runs on every list.
    if (Object.keys(perApp.config).length && !isDeepStrictEqual(await this.retainedAppSettings(appUrn, id), perApp.config))
      await this.retainedConfig?.save(id, perApp.config, appUrn);
    const definition = manifest.backup_backend!;
    const environment: Record<string, string> = {
      RUNTIPI_APP_URN: appUrn,
      RUNTIPI_REPOSITORY: '/repository',
      RUNTIPI_SNAPSHOT: '/snapshot',
      RUNTIPI_RESTORE: '/restore',
    };
    for (const [name, reference] of Object.entries(definition.environment)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || name.startsWith('RUNTIPI_'))
        throw new BadRequestException('Invalid backup backend environment variable');
      const fields = reference.scope === 'global' ? manifest.settings.global : manifest.settings.per_app;
      if (!fields.some(({ env_variable }) => env_variable === reference.setting)) throw new BadRequestException('Undeclared backup backend setting');
      const value = (reference.scope === 'global' ? global.config : perApp.config)[reference.setting];
      if (value !== undefined) environment[name] = String(value);
    }
    return structuredClone({ appUrn, id, name: manifest.name, definition, environment });
  }

  async reserve(appUrn: AppUrn, backendId?: string) {
    const id = backupBackendIdSchema.assert(backendId ?? (await this.selectedId(appUrn)));
    if (id === 'local') return { backendId: id, reservationId: undefined };
    return this.withPluginLock(id, async () => {
      for (const [token, reservation] of this.reservations) if (reservation.expires < Date.now()) this.reservations.delete(token);
      const selection = await this.snapshot(appUrn, id);
      const reservationId = randomUUID();
      this.reservations.set(reservationId, { selection, expires: Date.now() + 60 * 60 * 1000 });
      return { backendId: id, reservationId };
    });
  }

  assertReservation(appUrn: AppUrn, id: string, token: string) {
    const reservation = this.reservations.get(token);
    if (!reservation || reservation.expires < Date.now() || reservation.selection.appUrn !== appUrn || reservation.selection.id !== id) {
      throw new BadRequestException('Queued backup backend reservation expired. Submit the operation again.');
    }
  }

  releaseReservation(id?: string) {
    if (id) this.reservations.delete(id);
  }

  // Short lock: plugin settings are read consistently with PluginsService writes,
  // which take the same key. Never held across a backup or backend command.
  private async withPluginLock<T>(id: string, task: () => Promise<T>, signal?: AbortSignal) {
    const release = await this.acquire(`plugin:${id}`, signal);
    try {
      return await task();
    } finally {
      release();
    }
  }

  // Repository lock: serializes backend commands on one (plugin, app) repository
  // only. Keyed by the repository hashes so orphaned repositories can be locked
  // without the plugin installed.
  private repositoryLock(backendKey: string, appKey: string) {
    return `backup-repository:${backendKey}:${appKey}`;
  }

  private async acquire(lock: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const waiting = this.mutex.acquire(lock);
    try {
      return await bounded(waiting, signal, 60 * 60 * 1000);
    } catch (error) {
      void waiting.then((release) => release());
      throw error;
    }
  }

  async withBackend<T>(
    appUrn: AppUrn,
    id: string | undefined,
    local: BackupBackend,
    task: (backend: BackupBackend) => Promise<T>,
    reservationId?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const selected = backupBackendIdSchema.assert(id ?? (await this.selectedId(appUrn)));
    if (selected === 'local') return task(local);
    try {
      const reservation = reservationId ? this.reservations.get(reservationId) : undefined;
      if (
        reservationId &&
        (!reservation || reservation.expires < Date.now() || reservation.selection.appUrn !== appUrn || reservation.selection.id !== selected)
      ) {
        throw new BadRequestException('Queued backup backend reservation expired. Submit the operation again.');
      }
      const selection = reservation?.selection ?? (await this.withPluginLock(selected, () => this.snapshot(appUrn, selected), signal));
      await this.runner.prepare(signal);
      const lock = this.repositoryLock(key(selected), key(appUrn));
      return await task(
        new PluginBackupBackend(
          { id: selected, name: selection.name, download: false },
          selection.definition,
          this.repository(selected, appUrn),
          selection.environment,
          this.runner,
          async (operation, operationSignal) => {
            const release = await this.acquire(lock, operationSignal);
            try {
              return await operation();
            } finally {
              release();
            }
          },
        ),
      );
    } finally {
      this.releaseReservation(reservationId);
    }
  }
}
