import { pLimit } from '@/common/helpers/file-helpers';
import { LoggerService } from '@/core/logger/logger.service';
import { Inject, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { DOCKERODE } from '../../docker/docker.constants';
import { HostMemoryService } from '../../system/host-memory.service';
import { getUsedCgroupMemory } from '../../system/metrics/cgroup';
import { CachedValue } from '../cached-value';
import { InstalledAppsReader } from '../installed-apps.reader';

export type AppResourceUsage = {
  urn: AppUrn;
  name: string;
  /** Share of the host's total CPU capacity, 0-100. `null` until a container has been read twice. */
  cpu: number | null;
  /** Used memory in bytes, without reclaimable page cache. */
  memory: number;
  containers: number;
};

export type AppResourcesSnapshot = {
  sampledAt: number;
  apps: AppResourceUsage[];
  memoryTotal: number | null;
};

type ContainerStats = Pick<Dockerode.ContainerStats, 'cpu_stats' | 'memory_stats'>;

/** Cumulative CPU time of a container and of the host, in nanoseconds. */
export type CpuSample = { total: number; system: number };

const CACHE_MS = 10_000;
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

/** The compose project name Runtipi gives an app, as used by `DockerService.getAppRuntime`. */
export const getComposeProject = (urn: AppUrn) => urn.replace(':', '_');

export const getCpuSample = (stats: ContainerStats): CpuSample | null => {
  const total = stats.cpu_stats?.cpu_usage?.total_usage;
  const system = stats.cpu_stats?.system_cpu_usage;

  return Number.isFinite(total) && Number.isFinite(system) && system > 0 ? { total, system } : null;
};

/**
 * CPU a container used between two samples, as a share of the whole host (all cores). `null` without an earlier
 * sample, or when the container restarted in between.
 */
export const getCpuShare = (current: CpuSample | null, previous: CpuSample | undefined): number | null => {
  if (!current || !previous) return null;

  const cpuDelta = current.total - previous.total;
  const systemDelta = current.system - previous.system;

  if (systemDelta <= 0 || cpuDelta < 0) return null;

  return Math.min((cpuDelta / systemDelta) * 100, 100);
};

export const getMemoryUsage = (stats: ContainerStats): number | null => {
  const memory = stats.memory_stats;

  if (!Number.isFinite(memory?.usage) || memory.usage < 0) {
    return null;
  }

  return memory.stats ? getUsedCgroupMemory(memory.usage, memory.stats as unknown as Record<string, number>) : memory.usage;
};

/**
 * Per-app CPU and memory, summed over each app's running containers. Stats are read one-shot, which Docker answers
 * right away, and CPU is computed against the previous snapshot. Without one-shot Docker waits about a second per
 * container for a second sample, which made a refresh take many seconds on hosts with many containers.
 */
@Injectable()
export class AppResourcesSource {
  private readonly snapshot: CachedValue<AppResourcesSnapshot>;
  private cpuSamples = new Map<string, CpuSample>();

  constructor(
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly apps: InstalledAppsReader,
    private readonly hostMemory: HostMemoryService,
    private readonly logger: LoggerService,
  ) {
    this.snapshot = new CachedValue(CACHE_MS, () => this.read());
  }

  public getSnapshot() {
    return this.snapshot.get();
  }

  private async read(): Promise<AppResourcesSnapshot> {
    const [apps, containers, memoryTotal] = await Promise.all([
      this.apps.getApps(),
      this.docker.listContainers({ filters: { status: ['running'], label: [COMPOSE_PROJECT_LABEL] } }),
      this.hostMemory
        .getMemory()
        .then((memory) => memory.total)
        .catch(() => null),
    ]);

    const appsByProject = new Map(apps.map((app) => [getComposeProject(app.urn), app]));
    const usage = new Map<AppUrn, AppResourceUsage>();
    const cpuSamples = new Map<string, CpuSample>();
    const limit = pLimit(10);

    await Promise.all(
      containers.map((container) =>
        limit(async () => {
          const app = appsByProject.get(container.Labels[COMPOSE_PROJECT_LABEL] ?? '');
          if (!app) return;

          let stats: ContainerStats;
          try {
            stats = await this.docker.getContainer(container.Id).stats({ stream: false, 'one-shot': true });
          } catch (error) {
            if (!(error instanceof Error && 'statusCode' in error && error.statusCode === 404)) {
              this.logger.debug(`Unable to read stats of container ${container.Id}:`, error);
            }
            return;
          }

          const sample = getCpuSample(stats);
          if (sample) cpuSamples.set(container.Id, sample);
          const cpu = getCpuShare(sample, this.cpuSamples.get(container.Id));

          const entry = usage.get(app.urn) ?? { urn: app.urn, name: app.name, cpu: null, memory: 0, containers: 0 };
          if (cpu !== null) entry.cpu = (entry.cpu ?? 0) + cpu;
          entry.memory += getMemoryUsage(stats) ?? 0;
          entry.containers += 1;
          usage.set(app.urn, entry);
        }),
      ),
    );

    // Only running containers are kept, so the map does not grow with removed containers.
    this.cpuSamples = cpuSamples;

    return { sampledAt: Date.now(), apps: [...usage.values()], memoryTotal };
  }
}
