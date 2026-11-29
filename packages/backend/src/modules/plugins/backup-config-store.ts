import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import { type } from 'arktype';
import { ConfigurationService } from '@/core/config/configuration.service';
import { ensureBackupDirectory } from '../backups/backends/backup-mounts';
import type { PluginConfig } from './plugin-config.helpers';

const schema = type({ '[string]': 'string | number | boolean' });

// Kept outside installed plugin files, which removal deletes. Repository keys
// must survive removal/reinstallation just as the repositories themselves do.
@Injectable()
export class BackupConfigStore {
  constructor(private readonly config: ConfigurationService) {}
  private paths(urn: string, appUrn?: string) {
    const root = path.join(this.config.get('directories').dataDir, 'backups');
    const directory = appUrn
      ? path.join(root, '.plugin-config', 'apps', createHash('sha256').update(appUrn).digest('hex'))
      : path.join(root, '.plugin-config');
    return { root, directory, filename: path.join(directory, `${createHash('sha256').update(urn).digest('hex')}.json`) };
  }
  async read(urn: string, appUrn?: string): Promise<PluginConfig> {
    const { root, directory, filename } = this.paths(urn, appUrn);
    try {
      if (!(await fs.promises.lstat(filename)).isFile()) throw new Error('Unsafe retained backup configuration');
      await ensureBackupDirectory(root, directory);
      if ((await fs.promises.realpath(filename)) !== filename) throw new Error('Unsafe retained backup configuration');
      return schema.assert(JSON.parse(await fs.promises.readFile(filename, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }
  async save(urn: string, values: PluginConfig, appUrn?: string) {
    const { root, directory, filename } = this.paths(urn, appUrn);
    await fs.promises.mkdir(root, { recursive: true });
    await ensureBackupDirectory(root, directory);
    const temporary = path.join(directory, `.${randomUUID()}.json`);
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(schema.assert(values)), { flag: 'wx', mode: 0o600 });
      await fs.promises.rename(temporary, filename);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
  async removeApp(appUrn: string) {
    const { root, directory } = this.paths('', appUrn);
    try {
      await fs.promises.lstat(directory);
      await ensureBackupDirectory(root, directory);
      await fs.promises.rm(directory, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
