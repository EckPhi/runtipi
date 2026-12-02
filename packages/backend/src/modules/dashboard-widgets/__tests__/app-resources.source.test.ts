import type { LoggerService } from '@/core/logger/logger.service';
import type { HostMemoryService } from '@/modules/system/host-memory.service';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { InstalledAppsReader } from '../installed-apps.reader';
import { AppResourcesSource } from '../sources/app-resources.source';

describe('AppResourcesSource', () => {
  it('reads one-shot stats and computes CPU against the previous snapshot', async () => {
    vi.useFakeTimers();
    const samples = [
      { total: 1_000, system: 10_000 },
      { total: 3_000, system: 20_000 },
    ];
    const stats = vi.fn(async () => {
      const sample = samples.shift();
      return {
        cpu_stats: { cpu_usage: { total_usage: sample?.total }, system_cpu_usage: sample?.system },
        memory_stats: { usage: 1_000, stats: { inactive_file: 200 } },
      };
    });
    const docker = {
      listContainers: vi.fn(async () => [{ Id: 'c1', Labels: { 'com.docker.compose.project': 'demo_store' } }]),
      getContainer: vi.fn(() => ({ stats })),
    } as unknown as Dockerode;
    const apps = mock<InstalledAppsReader>();
    apps.getApps.mockResolvedValue([{ id: 1, urn: 'demo:store' as AppUrn, name: 'Demo', status: 'running' }]);
    const hostMemory = mock<HostMemoryService>();
    hostMemory.getMemory.mockResolvedValue({ used: 0, total: 8_000, source: 'host' });
    const source = new AppResourcesSource(docker, apps, hostMemory, mock<LoggerService>());

    const first = await source.getSnapshot();
    expect(stats).toHaveBeenCalledWith({ stream: false, 'one-shot': true });
    expect(first.apps).toEqual([{ urn: 'demo:store', name: 'Demo', cpu: null, memory: 800, containers: 1 }]);

    vi.advanceTimersByTime(11_000);
    const second = await source.getSnapshot();
    expect(second.apps[0]?.cpu).toBe(20);
    vi.useRealTimers();
  });
});
