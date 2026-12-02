import { ArchiveModule } from '@/core/archive/archive.module';
import { Module } from '@nestjs/common';
import { AppsModule } from '../apps/apps.module';
import { DockerModule } from '../docker/docker.module';
import { BackupManager } from './backup.manager';
import { PluginsModule } from '../plugins/plugins.module';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { BackupBackendResolver } from './backends/backup-backend.resolver';
import { PluginContainerRunner } from './backends/plugin-container.runner';

@Module({
  imports: [AppsModule, ArchiveModule, DockerModule, PluginsModule, MarketplaceModule],
  providers: [BackupManager, BackupBackendResolver, PluginContainerRunner],
  exports: [BackupManager],
})
export class BackupManagerModule {}
