import fs from 'node:fs';
import path from 'node:path';
import type { ArchiveEntry } from '@/core/archive/archive.service';
import type { AppJobContext } from '@/modules/app-lifecycle/services/app-job.service';
import type { BackupEntry } from '@runtipi/common/schemas';
import { backupManifestFilename } from '../backup-policy';
import { migrationMetadataFilename } from '../backup-archive';

export type BackupBackendInfo = { id: string; name: string; download: boolean };
export interface BackupBackend {
  readonly info: BackupBackendInfo;
  create(directory: string, context?: AppJobContext): Promise<BackupEntry>;
  list(): Promise<BackupEntry[]>;
  restore(id: string, destination: string): Promise<ArchiveEntry[]>;
  delete(id: string): Promise<void>;
  prune(maxBackups: number): Promise<void>;
}

// Plugin output has no tar header to validate. Inventory it without following links,
// enforce the same roots/types, and reject hard links before reading any metadata.
export async function inventoryBackupTree(root: string): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  const walk = async (directory: string, relative = '') => {
    const stats = await fs.promises.lstat(directory);
    if (!stats.isDirectory()) throw new Error('Backup contains unsupported file types');
    for (const name of await fs.promises.readdir(directory)) {
      const entryPath = path.join(directory, name);
      const entry = relative ? `${relative}/${name}` : name;
      const stat = await fs.promises.lstat(entryPath);
      const metadata = name === backupManifestFilename || name === migrationMetadataFilename;
      if (!relative && !['app-data', 'app', 'user-config'].includes(name) && !metadata) throw new Error('Backup contains unsupported file types');
      if ((!relative && metadata && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) throw new Error('Backup contains unsupported file types');
      if (stat.isDirectory()) {
        entries.push({ path: entry, type: 'd' });
        await walk(entryPath, entry);
      } else if (stat.isFile()) entries.push({ path: entry, type: '-' });
      else if (stat.isSymbolicLink() && relative) entries.push({ path: entry, type: 'l' });
      else throw new Error('Backup contains unsupported file types');
    }
  };
  await walk(root);
  return entries;
}
