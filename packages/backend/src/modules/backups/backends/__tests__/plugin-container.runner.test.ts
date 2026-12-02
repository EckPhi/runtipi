import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type Dockerode from 'dockerode';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { fromPartial } from '@total-typescript/shoehorn';
import { PluginContainerRunner } from '../plugin-container.runner';
import { backupBackendSchema } from '@runtipi/common/schemas';

beforeEach(async () => {
  await fs.promises.mkdir('/data/backups/repo', { recursive: true });
});

const definition = backupBackendSchema.assert({
  version: 1,
  image: 'fixture:1',
  commands: Object.fromEntries(['create', 'list', 'restore', 'delete', 'prune'].map((op) => [op, ['fixture', op]])),
});
function setup(exitCode = 0, output = '[]') {
  const stream = new PassThrough();
  const container = mock<Dockerode.Container>();
  container.attach.mockResolvedValue(stream);
  container.start.mockImplementation(async () => {
    stream.end(output);
  });
  container.wait.mockResolvedValue({ StatusCode: exitCode });
  container.inspect.mockResolvedValue(fromPartial({ Mounts: [{ Source: '/srv/backups', Destination: '/data/backups' }] }));
  container.remove.mockResolvedValue(undefined);
  const docker = mock<Dockerode>();
  docker.getContainer.mockReturnValue(container);
  const image = mock<Dockerode.Image>();
  image.inspect.mockResolvedValue(fromPartial({ Id: 'image' }));
  docker.getImage.mockReturnValue(image);
  docker.listContainers.mockResolvedValue([]);
  docker.createContainer.mockResolvedValue(container);
  docker.pull.mockResolvedValue(new PassThrough());
  Object.defineProperty(docker, 'modem', {
    value: {
      followProgress: (_stream: unknown, done: () => void) => done(),
      demuxStream: (source: PassThrough, stdout: PassThrough) => source.pipe(stdout),
    },
  });
  const config = mock<ConfigurationService>();
  config.get.calledWith('directories').mockReturnValue(fromPartial({ dataDir: '/data' }));
  return { docker, container, stream, runner: new PluginContainerRunner(docker, config) };
}

test('mounts the daemon storage paths with operation-specific access and removes the container', async () => {
  const { docker, container, runner } = setup();
  await expect(runner.run(definition, 'create', '/data/backups/repo', {}, '/data/backups/.plugin-staging/work')).resolves.toBe('[]');
  expect(docker.createContainer).toHaveBeenCalledWith(
    expect.objectContaining({
      Entrypoint: ['fixture'],
      Cmd: ['create'],
      HostConfig: expect.objectContaining({
        Binds: ['/srv/backups/repo:/repository:rw', '/srv/backups/.plugin-staging/work:/snapshot:ro'],
        NetworkMode: 'none',
        ReadonlyRootfs: true,
      }),
    }),
  );
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});
test('reports nonzero exit without disclosing stderr secrets and cleans up', async () => {
  const { runner, container } = setup(2, '');
  await expect(runner.run(definition, 'list', '/data/backups/repo', { TOKEN: 'secret' })).rejects.toThrow('exit 2');
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});
test('cancelled operations never create a container', async () => {
  const { runner, docker } = setup();
  await expect(runner.run(definition, 'list', '/data/backups/repo', {}, undefined, AbortSignal.abort(new Error('cancelled')))).rejects.toThrow(
    'cancelled',
  );
  expect(docker.createContainer).not.toHaveBeenCalled();
});

test('cancellation during container execution removes the running container', async () => {
  const { runner, container } = setup();
  const controller = new AbortController();
  container.start.mockImplementation(async () => {
    controller.abort(new Error('cancel execution'));
  });
  container.wait.mockImplementation(() => new Promise(() => {}));
  await expect(runner.run(definition, 'create', '/data/backups/repo', {}, '/data/backups/.plugin-staging/work', controller.signal)).rejects.toThrow(
    'cancel execution',
  );
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});
test('oversized output aborts and removes the container', async () => {
  const { runner, container } = setup(0, 'x'.repeat(4 * 1024 * 1024 + 1));
  await expect(runner.run(definition, 'list', '/data/backups/repo', {})).rejects.toThrow('exceeded');
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});
test('startup removes orphan containers before clearing their working directories', async () => {
  const { runner, docker, container } = setup();
  docker.listContainers.mockResolvedValue([fromPartial({ Id: 'orphan' })]);
  await runner.prepare();
  expect(docker.getContainer).toHaveBeenCalledWith('orphan');
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});

test('failed removal preserves the backend error and quarantines further operations', async () => {
  const { runner, container, docker, stream } = setup(2);
  container.remove.mockRejectedValue(new Error('daemon cleanup unavailable'));
  await expect(runner.run(definition, 'list', '/data/backups/repo', {})).rejects.toThrow('exit 2');
  expect(stream.destroyed).toBe(true);
  await expect(runner.run(definition, 'list', '/data/backups/repo', {})).rejects.toThrow('daemon cleanup unavailable');
  expect(docker.createContainer).toHaveBeenCalledOnce();
});
test('cancellation while inspecting an image does not wait for a hung daemon read', async () => {
  const { runner, docker } = setup();
  const image = mock<Dockerode.Image>();
  image.inspect.mockImplementation(() => new Promise(() => {}));
  docker.getImage.mockReturnValue(image);
  const controller = new AbortController();
  const operation = runner.run(definition, 'list', '/data/backups/repo', {}, undefined, controller.signal);
  const rejected = operation.catch((error: unknown) => error);
  await vi.waitFor(() => expect(image.inspect).toHaveBeenCalled());
  controller.abort(new Error('cancel inspection'));
  expect(await rejected).toMatchObject({ message: 'cancel inspection' });
  expect(docker.createContainer).not.toHaveBeenCalled();
});
test('stream errors during start are handled and remove the container', async () => {
  const { runner, container, stream } = setup();
  container.start.mockImplementation(async () => {
    stream.emit('error', new Error('broken stream'));
  });
  container.wait.mockImplementation(() => new Promise(() => {}));
  await expect(runner.run(definition, 'list', '/data/backups/repo', {})).rejects.toThrow('broken stream');
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
});
test('startup reconciles old containers without requiring an enabled backend selection', async () => {
  const { runner, container, docker } = setup();
  await fs.promises.mkdir('/data/backups/.plugin-staging/stale', { recursive: true });
  docker.listContainers.mockResolvedValue([fromPartial({ Id: 'old-operation' })]);
  await runner.onModuleInit();
  expect(docker.getContainer).toHaveBeenCalledWith('old-operation');
  expect(container.remove).toHaveBeenCalledWith({ force: true, v: true });
  expect(await fs.promises.readdir('/data/backups/.plugin-staging')).toEqual([]);
});
