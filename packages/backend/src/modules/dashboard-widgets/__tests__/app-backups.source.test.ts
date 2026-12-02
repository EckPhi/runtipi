import type { AppsRepository } from '@/modules/apps/apps.repository';
import type { BackupManager } from '@/modules/backups/backup.manager';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { InstalledAppsReader } from '../installed-apps.reader';
import { AppBackupsSource, getBackupState } from '../sources/app-backups.source';

describe('AppBackupsSource', () => {
  it('lists local archives but never lists a plugin backend, using the recorded outcome instead', async () => {
    const apps = mock<InstalledAppsReader>();
    apps.getApps.mockResolvedValue([
      { id: 1, urn: 'local:store' as AppUrn, name: 'Local', status: 'running' },
      { id: 2, urn: 'restic:store' as AppUrn, name: 'Restic', status: 'running' },
    ]);
    const repository = mock<AppsRepository>();
    repository.getBackupStatuses.mockResolvedValue([
      fromPartial({ appId: 2, lastSuccessAt: 1_000, lastErrorAt: null, lastError: null, lastErrorParams: null }),
    ]);
    const backups = mock<BackupManager>();
    backups.getSelectedBackendId.mockImplementation(async (urn) => (urn === ('restic:store' as AppUrn) ? ('restic:plugins' as AppUrn) : 'local'));
    backups.listBackupsByAppId.mockResolvedValue([
      { id: 'a.tar.gz', size: 100, date: 5_000 },
      { id: 'b.tar.gz', size: null, date: 7_000 },
    ] as never);

    const { apps: result } = await new AppBackupsSource(apps, repository, backups).getSnapshot();

    expect(backups.listBackupsByAppId).toHaveBeenCalledTimes(1);
    expect(backups.listBackupsByAppId).toHaveBeenCalledWith('local:store');
    expect(result).toEqual([
      expect.objectContaining({ urn: 'local:store', count: 2, size: 100, lastBackupAt: 7_000, status: 'ok' }),
      expect.objectContaining({ urn: 'restic:store', count: null, size: null, lastBackupAt: 1_000_000, status: 'ok' }),
    ]);
  });

  it('treats a recorded success as having backups when the count is unknown, and otherwise does not claim there are none', () => {
    expect(getBackupState({ count: null, lastBackupAt: 1_000, lastSuccessAt: 1_000, lastErrorAt: null })).toBe('ok');
    expect(getBackupState({ count: null, lastBackupAt: null, lastSuccessAt: null, lastErrorAt: null })).toBe('unknown');
    expect(getBackupState({ count: 0, lastBackupAt: null, lastSuccessAt: null, lastErrorAt: null })).toBe('none');
    expect(getBackupState({ count: null, lastBackupAt: 1_000, lastSuccessAt: 1_000, lastErrorAt: 2_000 })).toBe('error');
  });
});
