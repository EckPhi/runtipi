import fs from 'node:fs';
import { expect, test } from 'vitest';
import { mapBackupMount, ensureBackupDirectory } from '../backup-mounts';

test('maps backend paths through the most specific daemon mount', () => {
  const mounts = [
    { Source: '/srv/tipi', Destination: '/data' },
    { Source: '/mnt/custom/backups', Destination: '/data/backups' },
  ];
  expect(mapBackupMount('/data/backups/.staging/work', mounts)).toBe('/mnt/custom/backups/.staging/work');
  expect(() => mapBackupMount('/tmp/private', mounts)).toThrow('mount');
  expect(() => mapBackupMount('/data/backups/../state', [mounts[1]!])).toThrow('mount');
});
test('repository paths cannot escape through symlink ancestors', async () => {
  await fs.promises.mkdir('/data/backups', { recursive: true });
  await fs.promises.mkdir('/outside', { recursive: true });
  await fs.promises.symlink('/outside', '/data/backups/.repositories');
  await expect(ensureBackupDirectory('/data/backups', '/data/backups/.repositories/plugin/app')).rejects.toThrow('Unsafe backup');
});
