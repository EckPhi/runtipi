import { Module } from '@nestjs/common';
import { MarketplaceModule } from '../marketplace/marketplace.module';
import { PluginsController } from './plugins.controller';
import { PluginsRepository } from './plugins.repository';
import { BackupConfigStore } from './backup-config-store';
import { PluginsService } from './plugins.service';

@Module({
  imports: [MarketplaceModule],
  controllers: [PluginsController],
  providers: [PluginsService, PluginsRepository, BackupConfigStore],
  exports: [PluginsService, PluginsRepository, BackupConfigStore],
})
export class PluginsModule {}
