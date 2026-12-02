import type { BackupBackendDefinition } from '@runtipi/common/schemas';
import { backupIdSchema } from '@runtipi/common/schemas';
import type { AppJobContext } from '@/modules/app-lifecycle/services/app-job.service';
import { inventoryBackupTree, type BackupBackend, type BackupBackendInfo } from './backup-backend';
import type { PluginContainerRunner, BackendOperation } from './plugin-container.runner';
import { parseBackendEntry, parseBackendList } from './plugin-backend.protocol';

export type RepositoryLock = <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

export class PluginBackupBackend implements BackupBackend {
  constructor(
    readonly info: BackupBackendInfo,
    private readonly definition: BackupBackendDefinition,
    private readonly repository: string,
    private readonly environment: Record<string, string>,
    private readonly runner: PluginContainerRunner,
    private readonly lock: RepositoryLock = (operation) => operation(),
  ) {}

  private run(operation: BackendOperation, extra: Record<string, string> = {}, directory?: string, context?: AppJobContext) {
    return this.lock(
      () => this.runner.run(this.definition, operation, this.repository, { ...this.environment, ...extra }, directory, context?.signal),
      context?.signal,
    );
  }
  async create(directory: string, context?: AppJobContext) {
    context?.progress('saving');
    return parseBackendEntry(await this.run('create', {}, directory, context));
  }
  async list() {
    return parseBackendList(await this.run('list'));
  }
  async restore(id: string, destination: string) {
    await this.run('restore', { RUNTIPI_BACKUP_ID: backupIdSchema.assert(id) }, destination);
    return inventoryBackupTree(destination);
  }
  async delete(id: string) {
    await this.run('delete', { RUNTIPI_BACKUP_ID: backupIdSchema.assert(id) });
  }
  async prune(maxBackups: number) {
    if (maxBackups > 0) await this.run('prune', { RUNTIPI_MAX_BACKUPS: String(maxBackups) });
  }
}
