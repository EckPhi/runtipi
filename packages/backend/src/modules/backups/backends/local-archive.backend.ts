import fs from 'node:fs';
import path from 'node:path';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { sanitizeFilename } from '@/common/helpers/file-helpers';
import type { ArchiveService } from '@/core/archive/archive.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppUrn } from '@runtipi/common/types';
import type { AppJobContext } from '@/modules/app-lifecycle/services/app-job.service';
import { Effect } from 'effect';
import { BackupArchive } from '../backup-archive';
import { BackupResources, backupStep, requireFilesystemSuccess, runBackupEffect } from '../backup-resources';
import type { BackupBackend } from './backup-backend';

export class LocalArchiveBackend implements BackupBackend {
  readonly info = { id: 'local', name: 'Local archive', download: true };
  private readonly archiveFiles: BackupArchive;
  private readonly resources: BackupResources;
  constructor(
    private readonly appUrn: AppUrn,
    private readonly archive: ArchiveService,
    private readonly logger: LoggerService,
    private readonly config: ConfigurationService,
    private readonly filesystem: FilesystemService,
  ) {
    this.archiveFiles = new BackupArchive(filesystem, logger);
    this.resources = new BackupResources(filesystem, logger);
  }
  private getBackupPaths() {
    const { appName, appStoreId } = extractAppUrn(this.appUrn);
    return { appName, appStoreId, backupDir: path.join(this.config.get('directories').dataDir, 'backups', appStoreId, appName) };
  }
  private getBackupFilePath(filename: string) {
    if (sanitizeFilename(filename) !== filename || !filename.endsWith('.tar.gz')) throw new Error('Invalid backup filename');
    return { backupPath: this.filesystem.getSafeFilePath(path.join(this.getBackupPaths().backupDir, filename)) };
  }
  async create(content: string, context?: AppJobContext) {
    const { appName, appStoreId, backupDir } = this.getBackupPaths();
    const filename = `${appName}-${appStoreId}-${Date.now()}.tar.gz`;
    const archivePath = path.join(path.dirname(content), filename);
    context?.progress('archiving');
    await this.archive.createTarGz(content, archivePath, context?.signal);
    this.archiveFiles.validateRestoreArchiveEntries(await this.archive.listTarGz(archivePath));
    await requireFilesystemSuccess(this.filesystem.createDirectory(backupDir), 'Failed to create backup directory');
    const archiveRoot = path.join(this.config.get('directories').dataDir, 'backups', '.staging');
    await fs.promises.mkdir(archiveRoot, { recursive: true });
    const backend = this;
    await runBackupEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const privateDirectory = yield* backend.resources.temporaryDirectory(path.join(archiveRoot, '.runtipi-backup-'));
          const privateArchive = path.join(privateDirectory, filename);
          yield* backupStep(() =>
            requireFilesystemSuccess(backend.filesystem.copyFile(archivePath, privateArchive), 'Failed to copy backup archive'),
          );
          yield* backupStep(async () => {
            context?.disableCancellation();
            context?.progress('saving');
            try {
              await fs.promises.link(privateArchive, path.join(backupDir, filename));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('A backup with this filename already exists');
              throw error;
            }
          });
        }),
      ),
    );
    return { id: filename, size: null, date: Date.now() };
  }
  async restore(id: string, destination: string) {
    const archive = path.join(path.dirname(destination), '.runtipi-restore-archive.tar.gz');
    await this.archiveFiles.copyRestoreArchive(this.getBackupFilePath(id).backupPath, archive);
    const entries = await this.archive.listTarGz(archive);
    this.archiveFiles.validateRestoreArchiveEntries(entries);
    const { stdout, stderr } = await this.archive.extractTarGz(archive, destination);
    this.logger.debug('--- archiveManager.extractTarGz ---');
    this.logger.debug('stderr:', stderr);
    this.logger.debug('stdout:', stdout);
    return entries;
  }
  public async delete(filename: string) {
    const { backupPath } = this.getBackupFilePath(filename);

    if (await this.filesystem.pathExists(backupPath)) {
      await this.filesystem.removeFile(backupPath);
    }
  }

  public async prune(maxBackups: number) {
    if (!maxBackups) {
      return;
    }

    const backups = await this.list();

    if (backups.length <= maxBackups) {
      return;
    }

    backups.sort((a, b) => b.date - a.date);

    const backupsToDelete = backups.slice(maxBackups);
    this.logger.info(`Cleaning up ${backupsToDelete.length} old backup(s) for ${this.appUrn}...`);

    await Promise.all(backupsToDelete.map((backup) => this.delete(backup.id)));
    this.logger.info(`Cleanup completed for ${this.appUrn}`);
  }

  public async list() {
    const { backupDir: backupsDir } = this.getBackupPaths();

    if (!(await this.filesystem.isDirectory(backupsDir))) {
      return [];
    }

    try {
      const list = await this.filesystem.listFiles(backupsDir);

      const backups = await Promise.all(
        list.map(async (backup) => {
          if (sanitizeFilename(backup) !== backup || !backup.endsWith('.tar.gz') || backup.startsWith('.')) {
            return null;
          }

          const backupPath = path.join(backupsDir, backup);

          if (!(await this.filesystem.isFile(backupPath))) {
            return null;
          }

          const stats = await this.filesystem.getStats(backupPath);
          return { id: backup, size: stats.size, date: stats.mtime.getTime() };
        }),
      );

      return backups.filter((backup) => backup !== null);
    } catch (error) {
      this.logger.error(`Error listing backups for app ${this.appUrn}:`, error);
      return [];
    }
  }
}
