import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import type { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import type { PluginsRepository } from '@/modules/plugins/plugins.repository';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { BackupBackendResolver } from '../backup-backend.resolver';
import type { PluginContainerRunner } from '../plugin-container.runner';
import type { BackupBackend } from '../backup-backend';
import { pluginManifestSchema } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';

const urn = 'app:store' as AppUrn;
function setup() {
  const plugins = mock<PluginsRepository>();
  plugins.getPlugins.mockResolvedValue([]);
  const marketplace = mock<MarketplaceService>();
  const apps = mock<AppsRepository>();
  const config = mock<ConfigurationService>();
  config.get.calledWith('userSettings').mockReturnValue(fromPartial({ backupBackend: 'fixture:store' }));
  config.get.calledWith('version').mockReturnValue('4.1.0');
  const runner = mock<PluginContainerRunner>();
  Object.defineProperty(runner, 'root', { value: '/data/backups' });
  runner.run.mockResolvedValue('[]');
  const mutex = new AsyncMutex();
  const resolver = new BackupBackendResolver(plugins, marketplace, apps, config, runner, mutex);
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: {} }));
  const manifest = pluginManifestSchema.assert({
    id: 'fixture',
    urn: 'fixture:store',
    name: 'Fixture',
    version: '1.0.0',
    tipi_version: 1,
    short_desc: '',
    author: 'Test',
    source: 'test',
    capabilities: ['backup-backend'],
    backup_backend: {
      version: 1,
      image: 'fixture:1',
      commands: Object.fromEntries(['create', 'list', 'restore', 'delete', 'prune'].map((op) => [op, ['fixture', op]])),
    },
  });
  marketplace.getInstalledPluginInfo.mockResolvedValue(manifest);
  plugins.getPluginByUrn.mockResolvedValue(fromPartial({ urn: 'fixture:store', enabled: true, globalConfig: {} }));
  return { plugins, marketplace, apps, config, runner, mutex, resolver };
}

test('selection uses app override then global then local', async () => {
  const { resolver, apps, config } = setup();
  expect(await resolver.selectedId(urn)).toBe('fixture:store');
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: { backupBackend: 'local' } }));
  expect(await resolver.selectedId(urn)).toBe('local');
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: {} }));
  config.get.calledWith('userSettings').mockReturnValue(fromPartial({}));
  expect(await resolver.selectedId(urn)).toBe('local');
});
test('disabled selected plugins fail visibly without falling back to archives', async () => {
  const { resolver, plugins } = setup();
  plugins.getPluginByUrn.mockResolvedValue(fromPartial({ enabled: false }));
  const local = mock<BackupBackend>();
  await expect(resolver.withBackend(urn, undefined, local, (backend) => backend.list())).rejects.toThrow('unavailable');
  expect(local.list).not.toHaveBeenCalled();
});
test('plugin commands lock only their own repository, never the plugin lifecycle', async () => {
  const { resolver, runner, mutex, marketplace } = setup();
  await fs.promises.mkdir('/data/backups', { recursive: true });
  const paths: string[] = [];
  const held: string[][] = [];
  runner.run.mockImplementation(async (_definition, _operation, repository) => {
    paths.push(repository);
    held.push([...mutex.resourceLocks.keys()]);
    return '[]';
  });
  for (const app of [urn, 'other:store' as AppUrn])
    await resolver.withBackend(app, undefined, mock<BackupBackend>(), async (backend) => {
      expect(mutex.resourceLocks.has('plugin:fixture:store')).toBe(false);
      expect(backend.info.name).toBe('Fixture');
      return backend.list();
    });
  expect(new Set(paths).size).toBe(2);
  for (const locks of held) {
    expect(locks).toHaveLength(1);
    expect(locks[0]).toMatch(/^backup-repository:[a-f0-9]{64}:[a-f0-9]{64}$/);
  }
  expect(new Set(held.flat()).size).toBe(2);
  expect(mutex.resourceLocks.size).toBe(0);
  expect(marketplace.getPluginInfoFromStore).not.toHaveBeenCalled();
});

test('a long command on one app does not block other apps or plugin settings changes', async () => {
  const { resolver, runner, mutex } = setup();
  let finish!: () => void;
  const blocked = new Promise<string>((resolve) => {
    finish = () => resolve('[]');
  });
  runner.run.mockImplementationOnce(() => blocked).mockResolvedValue('[]');
  const long = resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1));
  await expect(resolver.withBackend('other:store' as AppUrn, undefined, mock<BackupBackend>(), (backend) => backend.list())).resolves.toEqual([]);
  await expect(resolver.reserve('other:store' as AppUrn)).resolves.toMatchObject({ backendId: 'fixture:store' });
  const release = await mutex.acquire('plugin:fixture:store');
  release();
  finish();
  await expect(long).resolves.toEqual([]);
});

test('a backend with an unsaved random per-app key requires initialization', async () => {
  const { resolver, marketplace, runner } = setup();
  const manifest = await marketplace.getInstalledPluginInfo('fixture:store' as AppUrn);
  marketplace.getInstalledPluginInfo.mockResolvedValue({
    ...manifest!,
    settings: { global: [], per_app: [{ type: 'random', label: 'Key', env_variable: 'KEY', required: false }] },
  });
  await expect(resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list())).rejects.toThrow('Save');
  expect(runner.prepare).not.toHaveBeenCalled();
});
test('uninstall ignores backend plugins the app has never used', async () => {
  const { resolver, plugins } = setup();
  plugins.getPlugins.mockResolvedValue([fromPartial({ urn: 'fixture:store', enabled: true })]);
  expect(await resolver.repositoryCandidates(urn)).toEqual([]);
});
test('empty read-only lists do not create retained repository markers', async () => {
  const { resolver } = setup();
  await fs.promises.mkdir('/data/backups', { recursive: true });
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  expect(await resolver.repositoryCandidates(urn)).toEqual([]);
});

test('queued reservations keep the accepted command and configuration after a plugin changes', async () => {
  const { resolver, marketplace, runner, plugins } = setup();
  const selection = await resolver.reserve(urn);
  marketplace.getInstalledPluginInfo.mockResolvedValue(null);
  plugins.getPluginByUrn.mockResolvedValue(undefined);
  runner.run.mockResolvedValue('[]');
  await resolver.withBackend(urn, selection.backendId, mock<BackupBackend>(), (backend) => backend.list(), selection.reservationId);
  expect(runner.run).toHaveBeenCalledWith(
    expect.objectContaining({ image: 'fixture:1' }),
    'list',
    expect.any(String),
    expect.objectContaining({ RUNTIPI_APP_URN: urn }),
    undefined,
    undefined,
  );
  await expect(
    resolver.withBackend(urn, selection.backendId, mock<BackupBackend>(), (backend) => backend.list(), selection.reservationId),
  ).rejects.toThrow('expired');
});

test('retains per-app repository keys when an app is uninstalled without deleting its backups', async () => {
  const { BackupConfigStore } = await import('@/modules/plugins/backup-config-store');
  const { plugins, marketplace, apps, config, runner, mutex } = setup();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: '/data' }));
  const manifest = await marketplace.getInstalledPluginInfo('fixture:store' as AppUrn);
  marketplace.getInstalledPluginInfo.mockResolvedValue({
    ...manifest!,
    settings: { global: [], per_app: [{ type: 'random', label: 'Key', env_variable: 'KEY', required: false }] },
    backup_backend: { ...manifest!.backup_backend!, environment: { KEY: { scope: 'per_app', setting: 'KEY' } } },
  });
  const resolver = new BackupBackendResolver(plugins, marketplace, apps, config, runner, mutex, new BackupConfigStore(config));
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: { plugins: { 'fixture:store': { KEY: 'saved-app-key' } } } }));
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: {} }));
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  expect(runner.run).toHaveBeenLastCalledWith(
    expect.anything(),
    'list',
    expect.any(String),
    expect.objectContaining({ KEY: 'saved-app-key' }),
    undefined,
    undefined,
  );
});

test('explicit remove-all retires incremental blobs only for the app repository', async () => {
  const { createHash } = await import('node:crypto');
  const { resolver, plugins } = setup();
  plugins.getPlugins.mockResolvedValue([fromPartial({ urn: 'fixture:store', enabled: true })]);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const repository = `/data/backups/.repositories/${hash('fixture:store')}/${hash(urn)}`;
  await fs.promises.mkdir(`${repository}/blobs`, { recursive: true });
  await fs.promises.writeFile(`${repository}/blobs/data`, 'retained app data');
  expect(await resolver.repositoryCandidates(urn)).toEqual([hash('fixture:store')]);
  await resolver.deleteRepositories(urn);
  await expect(fs.promises.lstat(repository)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('remove-all reconciles cleanup again after acquiring a contended plugin lock', async () => {
  const { createHash } = await import('node:crypto');
  const { resolver, plugins, runner } = setup();
  plugins.getPlugins.mockResolvedValue([fromPartial({ urn: 'fixture:store', enabled: true })]);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const repository = `/data/backups/.repositories/${hash('fixture:store')}/${hash(urn)}`;
  await fs.promises.mkdir(repository, { recursive: true });
  await fs.promises.writeFile(`${repository}/data`, 'retained app data');
  runner.prepare.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('orphan still running'));
  await expect(resolver.deleteRepositories(urn)).rejects.toThrow('orphan still running');
  expect(await fs.promises.readFile(`${repository}/data`, 'utf8')).toBe('retained app data');
});

test('remove-all retires repositories of backends that are no longer installed', async () => {
  const { createHash } = await import('node:crypto');
  const { resolver, plugins, marketplace } = setup();
  plugins.getPlugins.mockResolvedValue([]);
  plugins.getPluginByUrn.mockResolvedValue(undefined);
  marketplace.getInstalledPluginInfo.mockResolvedValue(null);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const repository = `/data/backups/.repositories/${hash('removed:store')}/${hash(urn)}`;
  const otherApp = `/data/backups/.repositories/${hash('removed:store')}/${hash('other:store')}`;
  await fs.promises.mkdir(repository, { recursive: true });
  await fs.promises.mkdir(otherApp, { recursive: true });
  await fs.promises.writeFile(`${repository}/data`, 'orphaned');
  await fs.promises.writeFile(`${otherApp}/data`, 'kept');
  await resolver.deleteRepositories(urn);
  await expect(fs.promises.lstat(repository)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.promises.readFile(`${otherApp}/data`, 'utf8')).toBe('kept');
});

test('listing does not rewrite unchanged retained per-app settings', async () => {
  const { BackupConfigStore } = await import('@/modules/plugins/backup-config-store');
  const { plugins, marketplace, apps, config, runner, mutex } = setup();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: '/data' }));
  const manifest = await marketplace.getInstalledPluginInfo('fixture:store' as AppUrn);
  marketplace.getInstalledPluginInfo.mockResolvedValue({
    ...manifest!,
    settings: { global: [], per_app: [{ type: 'text', label: 'Key', env_variable: 'KEY', required: false }] },
  });
  const store = new BackupConfigStore(config);
  const save = vi.spyOn(store, 'save');
  const resolver = new BackupBackendResolver(plugins, marketplace, apps, config, runner, mutex, store);
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: { plugins: { 'fixture:store': { KEY: 'one' } } } }));
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  expect(save).toHaveBeenCalledTimes(1);
  apps.getAppByUrn.mockResolvedValue(fromPartial({ config: { plugins: { 'fixture:store': { KEY: 'two' } } } }));
  await resolver.withBackend(urn, undefined, mock<BackupBackend>(), (backend) => backend.list());
  expect(save).toHaveBeenCalledTimes(2);
});
