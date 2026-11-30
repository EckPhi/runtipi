import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { PluginsRepository } from '@/modules/plugins/plugins.repository';
import { PluginsService } from '@/modules/plugins/plugins.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { dynamicComposeSchemaYaml, pluginManifestSchema } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppFilesManager } from '../app-files-manager';
import { AppsRepository } from '../apps.repository';
import { AppsService } from '../apps.service';

it.each([true, false])('uses architecture overrides to show plugin sections (installed: %s)', async (installed) => {
  const { service } = setup(installed, false);

  const result = await service.getApp('demo:store' as AppUrn);

  expect(result.pluginSections).toEqual([expect.objectContaining({ title: 'Tailscale', applicableServices: ['web'] })]);
});

it.each([true, false])('hides plugin sections when the architecture override uses network_mode (installed: %s)', async (installed) => {
  const { service } = setup(installed, true);

  const result = await service.getApp('demo:store' as AppUrn);

  expect(result.pluginSections).toEqual([]);
});

const setup = (installed: boolean, networkMode: boolean) => {
  const apps = mock<AppsRepository>();
  const files = mock<AppFilesManager>();
  const logger = mock<LoggerService>();
  const marketplace = mock<MarketplaceService>();
  const config = mock<ConfigurationService>();
  const pluginsRepository = mock<PluginsRepository>();
  const plugins = new PluginsService(pluginsRepository, marketplace, config, logger, new AsyncMutex());
  const compose = dynamicComposeSchemaYaml.assert({
    'x-runtipi': {
      schema_version: 2,
      overrides: [
        {
          architecture: 'arm64',
          services: { web: { image: 'nginx', 'x-runtipi': { is_main: true }, ...(networkMode ? { network_mode: 'host' } : {}) } },
        },
      ],
    },
    services: networkMode ? { web: { image: 'nginx', 'x-runtipi': { is_main: true } } } : { sidecar: { image: 'busybox', network_mode: 'host' } },
  });
  const manifest = pluginManifestSchema.assert({
    id: 'tailscale',
    urn: 'tailscale:store',
    name: 'Tailscale',
    version: '1.0.0',
    tipi_version: 1,
    short_desc: 'Tailscale',
    author: 'runtipi',
    source: 'https://example.com',
    capabilities: ['compose'],
    settings: { per_app: [{ type: 'boolean', label: 'Enabled', env_variable: 'ENABLED' }] },
    app_settings: { applies_to: { services: 'main', exclude_network_mode: true } },
  });
  pluginsRepository.getPlugins.mockResolvedValue([fromPartial({ urn: 'tailscale:store', enabled: true })]);
  marketplace.getInstalledPluginInfo.mockResolvedValue(manifest);
  marketplace.getAppUpdateInfo.mockResolvedValue(fromPartial({ latestVersion: 1 }));
  config.getConfig.mockReturnValue(fromPartial({ architecture: 'arm64' }));
  apps.getAppByUrn.mockResolvedValue(installed ? fromPartial({ id: 1 }) : undefined);
  files.getInstalledAppInfo.mockResolvedValue(fromPartial({ id: 'demo' }));
  files.getUserComposeFile.mockResolvedValue(fromPartial({ content: null }));
  files.getUserEnv.mockResolvedValue(fromPartial({ content: null }));
  files.getSourceDockerComposeYaml.mockResolvedValue({ path: 'docker-compose.yml', content: compose });
  marketplace.getSourceDockerComposeYaml.mockResolvedValue({ path: 'docker-compose.yml', content: compose });

  return { service: new AppsService(apps, files, logger, marketplace, config, plugins) };
};
