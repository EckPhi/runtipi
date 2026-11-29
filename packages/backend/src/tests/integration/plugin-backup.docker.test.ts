import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Dockerode from 'dockerode';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { fromPartial } from '@total-typescript/shoehorn';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { PluginContainerRunner } from '@/modules/backups/backends/plugin-container.runner';
import { PluginBackupBackend } from '@/modules/backups/backends/plugin-backup.backend';
import { backupBackendSchema } from '@runtipi/common/schemas';

vi.unmock('fs');
const enabled = process.env.RUNTIPI_BACKUP_DOCKER_TEST === '1';
const directory = `/data/backups/.fixture-integration-${randomUUID()}`;
const root = path.join(directory, 'backups');
const repository = path.join(root, 'repository');
const source = path.join(root, '.plugin-staging', 'source');
let runner: PluginContainerRunner;
const definition = backupBackendSchema.assert({
  version: 1,
  image: 'runtipi-backup-fixture:1',
  commands: Object.fromEntries(
    ['create', 'list', 'restore', 'delete', 'prune'].map((operation) => [operation, ['python', '/backend.py', operation]]),
  ),
});
const environment = {
  RUNTIPI_APP_URN: 'fixture:integration',
  RUNTIPI_REPOSITORY: '/repository',
  RUNTIPI_SNAPSHOT: '/snapshot',
  RUNTIPI_RESTORE: '/restore',
};
const backend = () =>
  new PluginBackupBackend({ id: 'fixture:integration', name: 'Fixture', download: false }, definition, repository, environment, runner);

beforeAll(async () => {
  if (!enabled) return;
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: directory }));
  runner = new PluginContainerRunner(new Dockerode(), config);
  await fs.promises.mkdir(root, { recursive: true });
  await runner.prepare();
  await fs.promises.mkdir(repository);
  await fs.promises.mkdir(`${source}/app-data`, { recursive: true });
  await fs.promises.mkdir(`${source}/app`);
  await fs.promises.writeFile(`${source}/app/config.json`, '{}');
  await fs.promises.writeFile(`${source}/app-data/data.txt`, 'original data');
  await fs.promises.symlink('/container/path', `${source}/app-data/link`);
});
afterAll(async () => {
  if (enabled) await fs.promises.rm(directory, { recursive: true, force: true });
});

test.skipIf(!enabled)(
  'a real incremental container creates, lists, restores, deletes and prunes app snapshots',
  async () => {
    const storage = backend();
    const first = await storage.create(source);
    expect((await storage.list()).map(({ id }) => id)).toEqual([first.id]);
    const blobs = await fs.promises.readdir(`${repository}/blobs`);
    const second = await storage.create(source);
    expect(await fs.promises.readdir(`${repository}/blobs`)).toEqual(blobs);
    await fs.promises.writeFile(`${source}/app-data/data.txt`, 'changed data');
    const third = await storage.create(source);
    expect((await fs.promises.readdir(`${repository}/blobs`)).length).toBe(blobs.length + 1);
    const destination = `${root}/.plugin-staging/restored`;
    await fs.promises.mkdir(destination);
    const entries = await storage.restore(first.id, destination);
    expect(entries).toContainEqual({ path: 'app-data/link', type: 'l' });
    expect(await fs.promises.readlink(`${destination}/app-data/link`)).toBe('/container/path');
    expect(await fs.promises.readFile(`${destination}/app-data/data.txt`, 'utf8')).toBe('original data');
    await storage.delete(second.id);
    expect((await storage.list()).map(({ id }) => id)).not.toContain(second.id);
    await storage.prune(1);
    expect((await storage.list()).map(({ id }) => id)).toEqual([third.id]);
    const other = `${root}/other-repository`;
    await fs.promises.mkdir(other);
    const otherBackend = new PluginBackupBackend(
      { id: 'fixture:integration', name: 'Fixture', download: false },
      definition,
      other,
      { ...environment, RUNTIPI_APP_URN: 'other:integration' },
      runner,
    );
    expect(await otherBackend.list()).toEqual([]);
    const failing = new PluginBackupBackend(
      { id: 'fixture:integration', name: 'Fixture', download: false },
      definition,
      repository,
      { ...environment, FAIL_CREATE: 'true' },
      runner,
    );
    await expect(failing.create(source)).rejects.toThrow('exit 1');
    expect((await storage.list()).map(({ id }) => id)).toEqual([third.id]);
  },
  120_000,
);

test.skipIf(!enabled)(
  'manager staging and transactional restore preserve non-root ownership, modes and links',
  async () => {
    const { BackupManager } = await import('@/modules/backups/backup.manager');
    const { ArchiveService } = await import('@/core/archive/archive.service');
    const { FilesystemService } = await import('@/core/filesystem/filesystem.service');
    const logger = mock<import('@/core/logger/logger.service').LoggerService>();
    const apps = mock<import('@/modules/apps/apps.repository').AppsRepository>();
    const files = mock<import('@/modules/apps/app-files-manager').AppFilesManager>();
    const docker = mock<import('@/modules/docker/docker.service').DockerService>();
    const appUrn = 'manager:integration' as import('@runtipi/common/types').AppUrn;
    const live = `${directory}/live`;
    const appDataDir = `${live}/app-data`;
    const appInstalledDir = `${live}/app`;
    await fs.promises.mkdir(`${appDataDir}/database`, { recursive: true });
    await fs.promises.mkdir(appInstalledDir);
    await fs.promises.writeFile(`${appDataDir}/database/data`, 'non-root data');
    await fs.promises.writeFile(`${appInstalledDir}/config.json`, '{}');
    await fs.promises.symlink('/container/data', `${appDataDir}/link`);
    for (const file of [appDataDir, `${appDataDir}/database`, `${appDataDir}/database/data`]) await fs.promises.chown(file, 1001, 1002);
    await fs.promises.lchown(`${appDataDir}/link`, 1001, 1002);
    await fs.promises.chmod(appDataDir, 0o750);
    await fs.promises.chmod(`${appDataDir}/database`, 0o700);
    await fs.promises.chmod(`${appDataDir}/database/data`, 0o640);
    files.getAppPaths.mockReturnValue({ appDataDir, appInstalledDir });
    files.getAppBackupPolicy.mockResolvedValue({ stop: true });
    files.getAppBackupHook.mockResolvedValue(null);
    apps.getAppByUrn.mockResolvedValue(fromPartial({ config: {}, maxBackups: 0 }));
    apps.getMigrationState.mockResolvedValue({ initialized: true, migrationIds: ['v1'] });
    let journal: Awaited<ReturnType<typeof apps.getRestoreJournal>>;
    apps.getRestoreJournal.mockImplementation(async () => journal);
    apps.createRestoreJournal.mockImplementation(async (_urn, previousState, targetState, directories) => {
      journal = fromPartial({ phase: 'prepared', previousState, targetState, directories });
    });
    apps.finishRestore.mockImplementation(async (_urn, _state, phase) => {
      if (journal) journal.phase = phase;
    });
    apps.clearRestoreJournal.mockImplementation(async () => {
      journal = undefined;
    });
    const config = mock<ConfigurationService>();
    config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: directory }));
    const storage = new PluginBackupBackend(
      { id: 'fixture:integration', name: 'Fixture', download: false },
      definition,
      `${root}/manager-repository`,
      { ...environment, RUNTIPI_APP_URN: appUrn },
      runner,
    );
    const manager = new BackupManager(new ArchiveService(logger), logger, config, new FilesystemService(logger), files, apps, docker);
    Object.defineProperty(manager, 'backends', {
      value: {
        withBackend: async (_urn: unknown, _id: unknown, _local: unknown, task: (selected: typeof storage) => Promise<unknown>) => task(storage),
      },
    });
    const id = await manager.backupApp(appUrn, true);
    expect(docker.composeApp).toHaveBeenLastCalledWith(appUrn, 'up --detach --remove-orphans');
    await fs.promises.writeFile(`${appDataDir}/database/data`, 'changed');
    await fs.promises.chown(`${appDataDir}/database/data`, 0, 0);
    await manager.restoreApp(appUrn, id, { allowPartial: false, backendId: 'fixture:integration' });
    expect(await fs.promises.readFile(`${appDataDir}/database/data`, 'utf8')).toBe('non-root data');
    for (const [file, mode] of [
      [appDataDir, 0o750],
      [`${appDataDir}/database`, 0o700],
      [`${appDataDir}/database/data`, 0o640],
    ] as const) {
      const stats = await fs.promises.lstat(file);
      expect([stats.uid, stats.gid, stats.mode & 0o777]).toEqual([1001, 1002, mode]);
    }
    const link = await fs.promises.lstat(`${appDataDir}/link`);
    expect([link.uid, link.gid, link.isSymbolicLink()]).toEqual([1001, 1002, true]);
    expect(await fs.promises.readlink(`${appDataDir}/link`)).toBe('/container/data');
  },
  120_000,
);
