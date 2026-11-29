import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { BackupConfigStore } from '@/modules/plugins/backup-config-store';
import { PluginsRepository } from '@/modules/plugins/plugins.repository';
import { validatePluginConfig, type PluginConfig } from '@/modules/plugins/plugin-config.helpers';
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

  async deletionBackends(appUrn: AppUrn) {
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
    if (!candidates.length) return ['local'];
    const ids = new Map((await this.available()).filter(({ id }) => id !== 'local').map(({ id }) => [key(id), id]));
    return [
      'local',
      ...candidates.map((candidate) => {
        const id = ids.get(candidate);
        if (!id)
          throw new BadRequestException(
            'Backups exist in an unavailable plugin repository. Reinstall/enable that plugin before removing its backups.',
          );
        return id;
      }),
    ];
  }

  async deleteRepositories(appUrn: AppUrn) {
    const ids = (await this.deletionBackends(appUrn)).filter((id) => id !== 'local');
    if (ids.length) await this.runner.prepare();
    for (const id of ids) {
      const release = await this.mutex.acquire(`plugin:${id}`);
      try {
        await this.runner.prepare();
        await this.installed(id);
        const repository = this.repository(id, appUrn);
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
    const result = validatePluginConfig(manifest.settings.per_app, input);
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
    const perApp = validatePluginConfig(manifest.settings.per_app, perAppInput);
    if (!global.success || !perApp.success) throw new BadRequestException(`Backup backend ${id} has invalid settings`);
    if (Object.keys(perApp.config).length) await this.retainedConfig?.save(id, perApp.config, appUrn);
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
    const release = await this.mutex.acquire(`plugin:${id}`);
    try {
      for (const [token, reservation] of this.reservations) if (reservation.expires < Date.now()) this.reservations.delete(token);
      const selection = await this.snapshot(appUrn, id);
      const reservationId = randomUUID();
      this.reservations.set(reservationId, { selection, expires: Date.now() + 60 * 60 * 1000 });
      return { backendId: id, reservationId };
    } finally {
      release();
    }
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

  private async acquire(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const waiting = this.mutex.acquire(`plugin:${id}`);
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
    const release = await this.acquire(selected, signal);
    try {
      const reservation = reservationId ? this.reservations.get(reservationId) : undefined;
      if (
        reservationId &&
        (!reservation || reservation.expires < Date.now() || reservation.selection.appUrn !== appUrn || reservation.selection.id !== selected)
      ) {
        throw new BadRequestException('Queued backup backend reservation expired. Submit the operation again.');
      }
      const selection = reservation?.selection ?? (await this.snapshot(appUrn, selected));
      await this.runner.prepare(signal);
      return await task(
        new PluginBackupBackend(
          { id: selected, name: selection.name, download: false },
          selection.definition,
          this.repository(selected, appUrn),
          selection.environment,
          this.runner,
        ),
      );
    } finally {
      this.releaseReservation(reservationId);
      release();
    }
  }
}
