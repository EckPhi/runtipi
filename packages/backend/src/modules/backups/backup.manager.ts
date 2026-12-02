import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import path from 'node:path';
import { TranslatableError } from '@/common/error/translatable-error';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { pLimit, sanitizeFilename } from '@/common/helpers/file-helpers';
import { ArchiveService } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BadRequestException, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { Effect } from 'effect';
import { AppFilesManager } from '../apps/app-files-manager';
import { AppsRepository } from '../apps/apps.repository';
import { BackupArchive, migrationMetadataFilename } from './backup-archive';
import { BackupResources, backupStep, requireFilesystemSuccess, runBackupEffect } from './backup-resources';
import {
  assertBackupPath,
  assertSameMigrationHistory,
  type BackupManifest,
  backupManifestFilename,
  normalizeBackupIncludes,
  parseBackupManifest,
  partialRestoreRoots,
  validatePartialEntries,
} from './backup-policy';
import { RestoreTransaction } from './restore-transaction';
import { DockerService } from '../docker/docker.service';
import { LocalArchiveBackend } from './backends/local-archive.backend';
import { BackupBackendResolver } from './backends/backup-backend.resolver';
import type { BackupBackend } from './backends/backup-backend';
import type { PluginConfig } from '../plugins/plugin-config.helpers';
import type { AppJobContext } from '../app-lifecycle/services/app-job.service';

export class BackupRecoveryError extends Error {}

/**
 * The error shown for a failed backup. A `TranslatableError` keeps its key and parameters, so the dashboard can show it
 * in the user's language. Other errors keep their message.
 */
export const describeBackupError = (error: unknown): { error: string; errorParams: Record<string, string> | null } => {
  if (error instanceof TranslatableError) {
    const response = error.getResponse() as { message: string; intlParams?: Record<string, string | undefined> };
    const params = Object.entries(response.intlParams ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');

    return { error: response.message, errorParams: Object.fromEntries(params) };
  }

  return { error: error instanceof Error ? error.message : String(error), errorParams: null };
};

export type MigrationBackupState = {
  version: 1;
  initialized: boolean;
  migrationIds: string[];
};

@Injectable()
export class BackupManager implements OnModuleInit {
  private readonly archiveFiles: BackupArchive;
  private readonly resources: BackupResources;

  constructor(
    private readonly archiveManager: ArchiveService,
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly appFilesManager: AppFilesManager,
    private readonly appsRepository: AppsRepository,
    private readonly docker: DockerService,
    @Optional() private readonly backends?: BackupBackendResolver,
  ) {
    this.archiveFiles = new BackupArchive(filesystem, logger);
    this.resources = new BackupResources(filesystem, logger);
  }

  private getBackupPaths(appUrn: AppUrn) {
    const { dataDir } = this.config.get('directories');
    const { appStoreId, appName } = extractAppUrn(appUrn);

    return {
      appName,
      appStoreId,
      backupDir: path.join(dataDir, 'backups', appStoreId, appName),
      userConfigDir: path.join(dataDir, 'user-config', appStoreId, appName),
    };
  }

  private getValidatedBackupFilename(filename: string) {
    const sanitizedFilename = sanitizeFilename(filename);

    if (sanitizedFilename !== filename || !sanitizedFilename.endsWith('.tar.gz')) {
      throw new Error('Invalid backup filename');
    }

    return sanitizedFilename;
  }

  private getBackupFilePath(appUrn: AppUrn, filename: string) {
    const { backupDir } = this.getBackupPaths(appUrn);
    const sanitizedFilename = this.getValidatedBackupFilename(filename);

    return {
      backupDir,
      sanitizedFilename,
      backupPath: this.filesystem.getSafeFilePath(path.join(backupDir, sanitizedFilename)),
    };
  }

  private getStagingPaths() {
    const { dataDir } = this.config.get('directories');

    return {
      snapshotRoot: '/tmp/runtipi-backup-staging',
      archiveRoot: path.join(dataDir, 'backups', '.staging'),
    };
  }

  async onModuleInit() {
    const { snapshotRoot, archiveRoot } = this.getStagingPaths();
    await this.cleanupStaging(snapshotRoot);

    if (await this.filesystem.isDirectory(path.dirname(archiveRoot))) {
      await this.cleanupStaging(archiveRoot);
    }
  }

  private async cleanupStaging(stagingPath: string) {
    try {
      if ((await fs.promises.lstat(stagingPath)).isSymbolicLink()) {
        await fs.promises.unlink(stagingPath);
        return;
      }

      await fs.promises.rm(stagingPath, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.logger.warn(`Failed to clean backup staging path ${stagingPath}:`, error);
    }
  }

  private localBackend(appUrn: AppUrn) {
    return new LocalArchiveBackend(appUrn, this.archiveManager, this.logger, this.config, this.filesystem);
  }

  private withBackend<T>(
    appUrn: AppUrn,
    id: string | undefined,
    task: (backend: BackupBackend) => Promise<T>,
    reservationId?: string,
    signal?: AbortSignal,
  ) {
    const local = this.localBackend(appUrn);
    if (!this.backends) {
      if (id && id !== 'local') throw new Error('Backup plugin support is unavailable');
      return task(local);
    }
    return this.backends.withBackend(appUrn, id, local, task, reservationId, signal);
  }

  async reserveBackend(appUrn: AppUrn, backendId?: string) {
    return this.backends ? this.backends.reserve(appUrn, backendId) : { backendId: backendId ?? 'local', reservationId: undefined };
  }

  assertBackendReservation(appUrn: AppUrn, backendId?: string, token?: string) {
    if (token) this.backends?.assertReservation(appUrn, backendId ?? 'local', token);
  }

  releaseBackendReservation(id?: string) {
    this.backends?.releaseReservation(id);
  }

  public async backupApp(appUrn: AppUrn, wasRunning = false, context?: AppJobContext, backendId?: string, reservationId?: string) {
    let id: string;

    try {
      id = await this.backupWithBackend(appUrn, wasRunning, context, backendId, reservationId);
    } catch (error) {
      // A cancelled job is not a failed backup.
      if (!context?.signal.aborted) {
        await this.recordBackupResult(appUrn, { success: false, ...describeBackupError(error) });
      }
      throw error;
    }

    await this.recordBackupResult(appUrn, { success: true });
    return id;
  }

  private async backupWithBackend(appUrn: AppUrn, wasRunning: boolean, context?: AppJobContext, backendId?: string, reservationId?: string) {
    return this.withBackend(
      appUrn,
      backendId,
      async (backend) => {
        const id = await this.createWithBackend(appUrn, backend, wasRunning, context);
        try {
          const app = await this.appsRepository.getAppByUrn(appUrn);
          await backend.prune(app?.maxBackups ?? this.config.get('userSettings').maxBackups);
        } catch (error) {
          this.logger.warn(`Failed to clean old backups for ${appUrn}:`, error);
        }
        return id;
      },
      reservationId,
      context?.signal,
    );
  }

  private async recordBackupResult(appUrn: AppUrn, result: Parameters<AppsRepository['recordBackupResult']>[1]) {
    try {
      await this.appsRepository.recordBackupResult(appUrn, result);
    } catch (error) {
      this.logger.warn(`Failed to record the backup status of ${appUrn}:`, error);
    }
  }

  public async createBackup(appUrn: AppUrn, wasRunning = false, context?: AppJobContext, options?: { mode: 'full' }) {
    return this.createWithBackend(appUrn, this.localBackend(appUrn), wasRunning, context, options);
  }

  private async createWithBackend(appUrn: AppUrn, backend: BackupBackend, wasRunning = false, context?: AppJobContext, options?: { mode: 'full' }) {
    context?.signal.throwIfAborted();
    await this.reconcileRestore(appUrn);

    const policy = options?.mode === 'full' ? { stop: true } : await this.appFilesManager.getAppBackupPolicy(appUrn);
    const include = policy.include === undefined ? undefined : normalizeBackupIncludes(policy.include);
    const { userConfigDir } = this.getBackupPaths(appUrn);
    const { snapshotRoot: localRoot, archiveRoot } = this.getStagingPaths();
    const snapshotRoot = backend.info.id === 'local' ? localRoot : path.join(path.dirname(archiveRoot), '.plugin-staging');
    const manager = this;
    const preserveMetadata = backend.info.id !== 'local';

    await Promise.all([snapshotRoot, archiveRoot].map((directory) => fs.promises.mkdir(directory, { recursive: true })));

    return runBackupEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const temporaryDirectory = yield* manager.resources.temporaryDirectory(path.join(snapshotRoot, 'snapshot-'));
          const contentDirectory = path.join(temporaryDirectory, 'content');

          yield* backupStep(async () => {
            await requireFilesystemSuccess(manager.filesystem.createDirectory(contentDirectory), 'Failed to create temporary backup directory');

            context?.signal.throwIfAborted();
            let snapshotError: unknown;
            let stopped = false;

            try {
              if (options?.mode !== 'full') await manager.runHook(appUrn, 'backup');
              context?.signal.throwIfAborted();
              if (policy.stop) {
                stopped = true;
                context?.progress('stopping');
                await manager.docker.composeApp(appUrn, 'stop');
              }
              context?.progress('copying');
              const { appDataDir, appInstalledDir } = manager.appFilesManager.getAppPaths(appUrn);
              const copyFilter = () => {
                context?.signal.throwIfAborted();
                return true;
              };

              if (include) {
                for (const selected of include) await assertBackupPath(appDataDir, selected);
              }
              await manager.archiveFiles.stageBackupDirectory(
                appDataDir,
                path.join(contentDirectory, 'app-data'),
                'app data',
                (source) => {
                  copyFilter();
                  const relative = path.relative(appDataDir, source);
                  return (
                    path.basename(source) !== 'backups' &&
                    (include === undefined ||
                      relative === '' ||
                      include.some(
                        (selected) =>
                          selected === '.' || relative === selected || relative.startsWith(`${selected}/`) || selected.startsWith(`${relative}/`),
                      ))
                  );
                },
                preserveMetadata,
              );

              if (include !== undefined) {
                const { migrationIds } = await manager.appsRepository.getMigrationState(appUrn);
                await requireFilesystemSuccess(
                  manager.filesystem.writeJsonFile(path.join(contentDirectory, backupManifestFilename), {
                    version: 1,
                    partial: true,
                    include,
                    migrationIds,
                  }),
                  'Failed to write backup manifest',
                );
              } else {
                await manager.archiveFiles.stageBackupDirectory(
                  appInstalledDir,
                  path.join(contentDirectory, 'app'),
                  'app files',
                  copyFilter,
                  preserveMetadata,
                );
                if (await manager.filesystem.isDirectory(userConfigDir)) {
                  await manager.archiveFiles.stageBackupDirectory(
                    userConfigDir,
                    path.join(contentDirectory, 'user-config'),
                    'user configuration',
                    copyFilter,
                    preserveMetadata,
                  );
                }

                const state = await manager.appsRepository.getMigrationState(appUrn);
                await requireFilesystemSuccess(
                  manager.filesystem.writeJsonFile(path.join(contentDirectory, migrationMetadataFilename), { version: 1, ...state }),
                  'Failed to write backup migration metadata',
                );
              }
            } catch (error) {
              snapshotError = error;
            }

            if (wasRunning && (stopped || snapshotError)) {
              try {
                await manager.docker.composeApp(appUrn, 'up --detach --remove-orphans');
              } catch (error) {
                const original = snapshotError instanceof Error ? `${snapshotError.message}. ` : '';
                const message = error instanceof Error ? error.message : String(error);
                throw new BackupRecoveryError(`${original}Failed to restart the app: ${message}`, { cause: error });
              }
            }

            if (snapshotError) throw snapshotError;
            context?.signal.throwIfAborted();

            for (const name of ['app-data', 'app', 'user-config']) {
              await manager.archiveFiles.validateRestoreDirectory(path.join(contentDirectory, name), {
                allowSymlinks: true,
                rejectHardLinks: true,
                optional: name === 'user-config' || (include !== undefined && name === 'app'),
              });
            }
          });

          const entry = yield* backupStep(() => backend.create(contentDirectory, context));
          manager.logger.info('Backup completed!');
          return entry.id;
        }),
      ),
    );
  }

  private async publishStagedBackup(privateBackupPath: string, backupPath: string) {
    try {
      await fs.promises.link(privateBackupPath, backupPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('A backup with this filename already exists');
      }
      throw error;
    }
  }

  public async restoreApp(
    appUrn: AppUrn,
    filename: string,
    options?: { allowPartial: boolean; backendId?: string; reservationId?: string },
  ): Promise<MigrationBackupState | null> {
    return this.withBackend(
      appUrn,
      options?.backendId ?? 'local',
      (backend) => this.restoreWithBackend(appUrn, filename, backend, options),
      options?.reservationId,
    );
  }

  private async restoreWithBackend(
    appUrn: AppUrn,
    filename: string,
    backend: BackupBackend,
    options?: { allowPartial: boolean },
  ): Promise<MigrationBackupState | null> {
    // A new restore replaces data that is still waiting on its restore hook.
    await this.reconcileRestore(appUrn, { pendingHook: 'defer' });
    if ((await this.appsRepository.getRestoreJournal(appUrn))?.phase === 'hooks-pending') {
      // A hook container can outlive the backend. Stop it before staging or swapping live paths.
      await this.docker.stopAppMigrations(appUrn);
    }
    const manager = this;
    const restorePrefix =
      backend.info.id === 'local'
        ? '/tmp/runtipi-restore-'
        : path.join(this.config.get('directories').dataDir, 'backups', '.plugin-staging', 'restore-');

    return runBackupEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const restoreParentDir = yield* manager.resources.temporaryDirectory(restorePrefix);
          const restoreDir = path.join(restoreParentDir, 'extracted');

          return yield* backupStep(async () => {
            let migrationState: MigrationBackupState | null = null;

            const { userConfigDir } = manager.getBackupPaths(appUrn);

            manager.logger.info('Restoring app from backup...');

            const restoreDirectoryCreated = await manager.filesystem.createDirectory(restoreDir);

            if (!restoreDirectoryCreated) {
              throw new Error('Failed to create temporary restore directory');
            }

            const entries = await backend.restore(filename, restoreDir);
            manager.archiveFiles.validateRestoreArchiveEntries(entries);

            const manifestPath = path.join(restoreDir, backupManifestFilename);
            if (await manager.filesystem.isFile(manifestPath)) {
              if (!options?.allowPartial) throw new Error('Partial backups cannot be used for migration rollback');
              const manifest = parseBackupManifest(await manager.filesystem.readJsonFile(manifestPath));
              validatePartialEntries(entries, manifest.include);
              await manager.restorePartial(appUrn, restoreDir, manifest, backend.info.id !== 'local');
              return null;
            }

            const runValidationFsOperation = pLimit(16);

            await manager.archiveFiles.validateRestoreDirectory(path.join(restoreDir, 'app-data'), { allowSymlinks: true }, runValidationFsOperation);

            await manager.archiveFiles.validateRestoreDirectory(
              path.join(restoreDir, 'app'),
              { allowSymlinks: true, rejectHardLinks: true },
              runValidationFsOperation,
            );

            const migrationMetadataPath = path.join(restoreDir, migrationMetadataFilename);
            if (await manager.filesystem.isFile(migrationMetadataPath)) {
              const metadata = await manager.filesystem.readJsonFile(migrationMetadataPath);
              if (!manager.isMigrationBackupState(metadata)) {
                throw new Error('Backup migration metadata is invalid');
              }
              migrationState = metadata;
            }

            await manager.archiveFiles.validateRestoreDirectory(
              path.join(restoreDir, 'user-config'),
              {
                allowSymlinks: true,
                optional: true,
                rejectHardLinks: true,
              },
              runValidationFsOperation,
            );

            const { appInstalledDir, appDataDir } = manager.appFilesManager.getAppPaths(appUrn);
            const restoredUserConfigDir = path.join(restoreDir, 'user-config');
            const userConfigExists = await manager.filesystem.isDirectory(restoredUserConfigDir);
            const userConfigSource = userConfigExists ? restoredUserConfigDir : null;

            const targetState = migrationState ?? { initialized: false, migrationIds: [] };
            await manager.restoreTransaction(appUrn).restore(
              [
                { source: path.join(restoreDir, 'app-data'), destination: appDataDir, error: 'Failed to copy restored app data' },
                { source: path.join(restoreDir, 'app'), destination: appInstalledDir, error: 'Failed to copy restored app files' },
                { source: userConfigSource, destination: userConfigDir, error: 'Failed to copy restored user configuration' },
              ],
              targetState,
              options?.allowPartial,
              backend.info.id !== 'local',
            );

            return migrationState;
          });
        }),
      ),
    );
  }

  private async runHook(appUrn: AppUrn, name: 'backup' | 'restore') {
    const hook = await this.appFilesManager.getAppBackupHook(appUrn, name);
    if (!hook) return;
    try {
      await this.docker.stopAppMigrations(appUrn);
      const services = await this.docker.getEffectiveMigrationServices(appUrn, hook);
      if (Object.keys(services).length !== 1 || typeof services.migration?.image !== 'string') {
        throw new Error(`App ${name} hook must define exactly one service named migration with an image`);
      }
      await this.docker.composeMigration(appUrn, hook, 'pull migration');
      await this.docker.composeMigration(appUrn, hook, 'run --rm --no-TTY --no-deps migration');
    } finally {
      await this.docker.stopAppMigrations(appUrn).catch((error) => this.logger.warn(`Failed to clean ${name} hook for ${appUrn}`, error));
    }
  }

  private async restorePartial(appUrn: AppUrn, restoreDir: string, manifest: BackupManifest, preserveMetadata = false) {
    const extracted = path.join(restoreDir, 'app-data');
    await this.archiveFiles.validateRestoreDirectory(extracted, { allowSymlinks: true, rejectHardLinks: true });
    const source = await fs.promises.realpath(extracted);
    const { appDataDir } = this.appFilesManager.getAppPaths(appUrn);
    for (const selected of manifest.include) await assertBackupPath(source, selected);
    const state = await this.appsRepository.getMigrationState(appUrn);
    assertSameMigrationHistory(manifest, state.migrationIds);
    const roots = await partialRestoreRoots(appDataDir, manifest.include);
    await this.restoreTransaction(appUrn).restore(
      roots.map((selected) => ({
        source: path.join(source, selected),
        destination: path.join(appDataDir, selected),
        error: 'Failed to copy partial restore data',
      })),
      state,
      true,
      preserveMetadata,
    );
  }

  public async reconcileRestore(appUrn: AppUrn, options?: { pendingHook?: 'run' | 'defer' }) {
    await this.restoreTransaction(appUrn).reconcile(options);
  }

  private restoreTransaction(appUrn: AppUrn) {
    const { appDataDir, appInstalledDir } = this.appFilesManager.getAppPaths(appUrn);
    const { userConfigDir } = this.getBackupPaths(appUrn);

    return new RestoreTransaction(appUrn, [appDataDir, appInstalledDir, userConfigDir], this.filesystem, this.appsRepository, this.logger, () =>
      this.runHook(appUrn, 'restore'),
    );
  }

  private isMigrationBackupState(value: unknown): value is MigrationBackupState {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const metadata = value as Record<string, unknown>;
    if (!Array.isArray(metadata.migrationIds)) {
      return false;
    }

    const migrationIds = metadata.migrationIds;
    const validMigrationIds = migrationIds.every((migrationId) => typeof migrationId === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(migrationId));
    const uniqueMigrationIds = validMigrationIds && new Set(migrationIds).size === migrationIds.length;
    return metadata.version === 1 && typeof metadata.initialized === 'boolean' && uniqueMigrationIds;
  }

  public async deleteBackup(appUrn: AppUrn, filename: string, backendId = 'local') {
    return this.withBackend(appUrn, backendId, (backend) => backend.delete(filename));
  }

  public async cleanupOldBackups(appUrn: AppUrn, maxBackups: number) {
    return this.localBackend(appUrn).prune(maxBackups);
  }

  public async deleteAppBackupsByUrn(appUrn: AppUrn): Promise<void> {
    await this.backends?.deleteRepositories(appUrn);
    const local = this.localBackend(appUrn);
    for (const backup of await local.list()) await local.delete(backup.id);
  }

  /** The backend an app's backups go to. Only reads the settings, the backend is not started. */
  public async getSelectedBackendId(appUrn: AppUrn) {
    return this.backends ? this.backends.selectedId(appUrn) : 'local';
  }

  public async listBackupsByAppId(appUrn: AppUrn) {
    return this.localBackend(appUrn).list();
  }

  public async getBackups(appUrn: AppUrn, backendId?: string) {
    return this.withBackend(appUrn, backendId, async (backend) => ({ backend: backend.info, data: await backend.list() }));
  }

  public async getBackupSettings(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) throw new Error('App not found');
    const available = await this.availableBackends();
    const plugins = { ...(app.config.plugins as Record<string, PluginConfig> | undefined) };
    for (const backend of available)
      if (backend.id !== 'local' && !plugins[backend.id]) plugins[backend.id] = (await this.backends?.retainedAppSettings(appUrn, backend.id)) ?? {};
    return {
      selected: this.backends ? await this.backends.selectedId(appUrn) : 'local',
      override: String(app.config.backupBackend || 'inherit'),
      global: this.config.get('userSettings').backupBackend || 'local',
      available,
      plugins,
    };
  }

  public async availableBackends() {
    return this.backends ? this.backends.available() : [{ id: 'local', name: 'Local archive', download: true, fields: [] }];
  }

  public async validateBackend(id: string) {
    if (!(await this.availableBackends()).some((backend) => backend.id === id)) throw new BadRequestException(`Backup backend ${id} is unavailable`);
  }

  // Only the backend selection: `plugins` is validated by PluginsService.resolveAppPluginConfig,
  // which keeps stored backup-backend settings (written by configureBackup) untouched.
  public async validateAppBackupConfig(appUrn: AppUrn, form: { backupBackend?: unknown }) {
    if (!form.backupBackend) return;
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (form.backupBackend !== app?.config.backupBackend) await this.validateBackend(String(form.backupBackend));
  }

  public async configureBackup(appUrn: AppUrn, backendId: string, input: PluginConfig) {
    if (this.config.get('demoMode')) throw new Error('Not allowed in demo mode');
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) throw new Error('App not found');
    const selected = backendId === 'inherit' ? this.config.get('userSettings').backupBackend || 'local' : backendId;
    const values = this.backends ? await this.backends.validateSettings(selected, input) : {};
    const plugins = { ...(app.config.plugins as Record<string, PluginConfig> | undefined), ...(selected === 'local' ? {} : { [selected]: values }) };
    await this.appsRepository.updateAppById(app.id, {
      config: { ...app.config, backupBackend: backendId === 'inherit' ? undefined : backendId, plugins },
    });
  }

  public async getBackupPath(appUrn: AppUrn, filename: string): Promise<string> {
    const { backupPath } = this.getBackupFilePath(appUrn, filename);

    if (!(await this.filesystem.isFile(backupPath))) {
      throw new Error('The backup file does not exist');
    }

    return backupPath;
  }

  public async uploadBackupStream(appUrn: AppUrn, filename: string, source: Readable): Promise<void> {
    const { backupDir, backupPath, sanitizedFilename } = this.getBackupFilePath(appUrn, filename);
    await requireFilesystemSuccess(this.filesystem.createDirectory(backupDir), 'Failed to create backup directory');
    const manager = this;

    await runBackupEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const privateDirectory = yield* manager.resources.temporaryDirectory(path.join(backupDir, '.runtipi-backup-'));
          const privateBackupPath = path.join(privateDirectory, sanitizedFilename);

          yield* backupStep(() => pipeline(source, fs.createWriteStream(privateBackupPath, { flags: 'wx', mode: 0o600 })));
          yield* backupStep(() => manager.publishStagedBackup(privateBackupPath, backupPath));
        }),
      ),
    );

    this.logger.info(`Backup uploaded successfully: ${sanitizedFilename}`);
  }

  public uploadBackup(appUrn: AppUrn, filename: string, fileBuffer: Buffer): Promise<void> {
    return this.uploadBackupStream(appUrn, filename, Readable.from([fileBuffer]));
  }
}
