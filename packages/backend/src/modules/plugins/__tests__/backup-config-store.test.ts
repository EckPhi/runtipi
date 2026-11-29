import fs from 'node:fs';
import { expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { fromPartial } from '@total-typescript/shoehorn';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { BackupConfigStore } from '../backup-config-store';

test('retains repository keys across service recreation with private file permissions', async () => {
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: '/data' }));
  const store = new BackupConfigStore(config);
  expect(await store.read('fixture:store')).toEqual({});
  await store.save('fixture:store', { KEY: 'retained-key', COUNT: 3 });
  expect(await new BackupConfigStore(config).read('fixture:store')).toEqual({ KEY: 'retained-key', COUNT: 3 });
  expect(await store.read('fixture:other')).toEqual({});
  const [filename] = await fs.promises.readdir('/data/backups/.plugin-config');
  expect((await fs.promises.stat(`/data/backups/.plugin-config/${filename}`)).mode & 0o777).toBe(0o600);
});

test('keeps app repository keys separate and retires them only with that app backups', async () => {
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: '/data' }));
  const store = new BackupConfigStore(config);
  await store.save('fixture:store', { KEY: 'app-key' }, 'one:store');
  await store.save('fixture:store', { KEY: 'other-key' }, 'two:store');
  expect(await new BackupConfigStore(config).read('fixture:store', 'one:store')).toEqual({ KEY: 'app-key' });
  await store.removeApp('one:store');
  expect(await store.read('fixture:store', 'one:store')).toEqual({});
  expect(await store.read('fixture:store', 'two:store')).toEqual({ KEY: 'other-key' });
});
