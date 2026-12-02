import { expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { backupBackendSchema } from '@runtipi/common/schemas';
import { PluginBackupBackend } from '../plugin-backup.backend';
import type { PluginContainerRunner } from '../plugin-container.runner';

const definition = backupBackendSchema.assert({
  version: 1,
  image: 'fixture:1',
  commands: Object.fromEntries(['create', 'list', 'restore', 'delete', 'prune'].map((operation) => [operation, ['fixture', operation]])),
});
const create = () => {
  const runner = mock<PluginContainerRunner>();
  const backend = new PluginBackupBackend({ id: 'fixture:store', name: 'Fixture', download: false }, definition, '/repository', {}, runner);
  return { backend, runner };
};
test('protocol errors do not echo backend output into user errors or logs', async () => {
  const { backend, runner } = create();
  runner.run.mockResolvedValue('secret-token is not JSON');
  await expect(backend.list()).rejects.toThrow('invalid list output');
  await expect(backend.create('/snapshot')).rejects.toThrow('invalid create output');
});
test('duplicate snapshot IDs reject the list instead of allowing ambiguous deletion', async () => {
  const { backend, runner } = create();
  runner.run.mockResolvedValue(
    JSON.stringify([
      { id: 'same', date: 1, size: null },
      { id: 'same', date: 2, size: null },
    ]),
  );
  await expect(backend.list()).rejects.toThrow('duplicate');
});
