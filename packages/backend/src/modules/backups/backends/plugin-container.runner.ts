import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { DOCKERODE } from '@/modules/docker/docker.constants';
import type { BackupBackendDefinition } from '@runtipi/common/schemas';
import { ensureBackupDirectory, mapBackupMount } from './backup-mounts';

export type BackendOperation = keyof BackupBackendDefinition['commands'];
const maximumOutput = 4 * 1024 * 1024;
const operationTimeout = 60 * 60 * 1000;
const requestTimeout = 10000;
const label = 'runtipi.backup.instance';

// A timed-out read must not hold a job forever. The original promise always has
// a rejection handler, including when the operation is cancelled first.
export async function bounded<T>(operation: Promise<T>, signal?: AbortSignal, milliseconds = requestTimeout): Promise<T> {
  signal?.throwIfAborted();
  let cancel: () => void = () => {};
  let timer: ReturnType<typeof setTimeout>;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal?.reason ?? new Error('Backup cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => reject(new Error('Backup Docker request timed out')), milliseconds);
  });
  try {
    return await Promise.race([operation, interrupted]);
  } finally {
    clearTimeout(timer!);
    signal?.removeEventListener('abort', cancel);
  }
}

@Injectable()
export class PluginContainerRunner implements OnModuleInit {
  private initialized?: Promise<{ mounts: { Source: string; Destination: string }[]; instance: string }>;
  private readonly quarantined = new Map<string, Promise<unknown> | undefined>();
  private reconciling?: Promise<void>;
  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly config: ConfigurationService,
    @Optional() private readonly logger?: LoggerService,
  ) {}

  get root() {
    return path.join(this.config.get('directories').dataDir, 'backups');
  }
  get stagingRoot() {
    return path.join(this.root, '.plugin-staging');
  }

  async onModuleInit() {
    try {
      // A never-used plugin system needs no Docker work at startup. Once used,
      // cleanup must run even if its plugin was subsequently disabled/removed.
      await fs.promises.lstat(this.stagingRoot);
      await this.prepare();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger?.warn('Could not reconcile backup containers at startup', error);
    }
  }

  private async remove(name: string) {
    try {
      await bounded(this.docker.getContainer(name).remove({ force: true, v: true }));
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
  }

  private initialize() {
    this.initialized ??= (async () => {
      const { Mounts: mounts } = await bounded(this.docker.getContainer(os.hostname()).inspect());
      const instance = createHash('sha256').update(mapBackupMount(this.root, mounts)).digest('hex');
      const containers = await bounded(this.docker.listContainers({ all: true, filters: { label: [`${label}=${instance}`] } }));
      for (const container of containers) await this.remove(container.Id);
      await ensureBackupDirectory(this.root, this.stagingRoot);
      for (const entry of await fs.promises.readdir(this.stagingRoot))
        await fs.promises.rm(path.join(this.stagingRoot, entry), { recursive: true, force: true });
      return { mounts, instance };
    })().catch((error) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  private reconcile() {
    this.reconciling ??= (async () => {
      for (const [name, pendingCreation] of this.quarantined) {
        if (pendingCreation) await bounded(pendingCreation.catch(() => {}));
        await this.remove(name);
        this.quarantined.delete(name);
      }
    })().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  async prepare(signal?: AbortSignal) {
    await bounded(this.initialize(), signal, requestTimeout * 3);
    await bounded(this.reconcile(), signal, requestTimeout * 3);
  }

  async run(
    definition: BackupBackendDefinition,
    operation: BackendOperation,
    repository: string,
    environment: Record<string, string>,
    directory?: string,
    signal?: AbortSignal,
  ) {
    await this.prepare(signal);
    signal?.throwIfAborted();
    const { mounts, instance } = await this.initialize();
    const exists = await fs.promises
      .lstat(repository)
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
    if (!exists && operation !== 'create') {
      if (operation === 'list') return '[]';
      if (operation === 'delete' || operation === 'prune') return '';
      throw new Error('Backup repository does not exist');
    }
    await ensureBackupDirectory(this.root, repository);
    const [executable, ...args] = definition.commands[operation];
    const writableRepository = operation === 'create' || operation === 'delete' || operation === 'prune';
    const binds = [`${mapBackupMount(repository, mounts)}:/repository:${writableRepository ? 'rw' : 'ro'}`];
    if (directory) binds.push(`${mapBackupMount(directory, mounts)}:${operation === 'restore' ? '/restore:rw' : '/snapshot:ro'}`);
    const abort = new AbortController();
    const cancel = () => abort.abort(signal?.reason ?? new Error('Backup cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => abort.abort(new Error('Backup backend operation timed out')), operationTimeout);
    const name = `runtipi-backup-${randomUUID()}`;
    let creation: Promise<Dockerode.Container> | undefined;
    let container: Dockerode.Container | undefined;
    let stream: NodeJS.ReadableStream | undefined;
    let failed = false;
    let failure: unknown;
    let cleanupFailure = false;
    let output = '';
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: Buffer[] = [];
    let bytes = 0;
    const append = (chunk: Buffer, capture: boolean) => {
      bytes += chunk.length;
      if (bytes > maximumOutput) abort.abort(new Error('Backup backend output exceeded 4 MiB'));
      else if (capture) chunks.push(chunk);
    };
    stdout.on('data', (chunk: Buffer) => append(chunk, true));
    stderr.on('data', (chunk: Buffer) => append(chunk, false));
    try {
      try {
        await bounded(this.docker.getImage(definition.image).inspect(), abort.signal);
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404) throw error;
        const pull = await bounded(this.docker.pull(definition.image, { abortSignal: abort.signal }), abort.signal);
        try {
          await bounded(
            new Promise<void>((resolve, reject) => this.docker.modem.followProgress(pull, (error) => (error ? reject(error) : resolve()))),
            abort.signal,
            operationTimeout,
          );
        } finally {
          if ('destroy' in pull && typeof pull.destroy === 'function') pull.destroy();
        }
      }
      abort.signal.throwIfAborted();
      // Do not abort the create request: retain the promise and preassigned name
      // until a late daemon response can be reconciled, instead of losing its ID.
      creation = this.docker.createContainer({
        name,
        Image: definition.image,
        Entrypoint: [executable!],
        Cmd: args,
        Tty: false,
        Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
        Labels: { [label]: instance },
        HostConfig: {
          Binds: binds,
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=64m' },
          SecurityOpt: ['no-new-privileges:true'],
        },
      });
      container = await bounded(creation, abort.signal);
      stream = await bounded(container.attach({ stream: true, stdout: true, stderr: true, abortSignal: abort.signal }), abort.signal);
      this.docker.modem.demuxStream(stream, stdout, stderr);
      const outputFinished = new Promise<void>((resolve, reject) => {
        stream!.on('end', resolve);
        stream!.on('error', reject);
      });
      void outputFinished.catch(() => {});
      await bounded(container.start({ abortSignal: abort.signal }), abort.signal);
      const [result] = await bounded(Promise.all([container.wait({ abortSignal: abort.signal }), outputFinished]), abort.signal, operationTimeout);
      abort.signal.throwIfAborted();
      if (result.StatusCode !== 0) throw new Error(`Backup backend ${operation} failed (exit ${result.StatusCode})`);
      output = Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      try {
        if (container) await bounded(container.remove({ force: true, v: true }));
        else if (creation) {
          this.quarantined.set(name, creation);
          await this.reconcile();
        }
      } catch (error) {
        this.quarantined.set(name, container ? undefined : creation);
        cleanupFailure = true;
        this.logger?.warn('Backup container cleanup failed; repository access is blocked until recovery', error);
      } finally {
        if (stream && 'destroy' in stream && typeof stream.destroy === 'function') stream.destroy();
        stdout.destroy();
        stderr.destroy();
      }
    }
    if (failed) throw failure;
    if (cleanupFailure) throw new Error('Backup container cleanup failed; further operations are blocked until recovery');
    return output;
  }
}
