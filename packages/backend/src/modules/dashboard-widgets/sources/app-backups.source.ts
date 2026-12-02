import { pLimit } from '@/common/helpers/file-helpers';
import { Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { AppsRepository } from '../../apps/apps.repository';
import { BackupManager } from '../../backups/backup.manager';
import { CachedValue } from '../cached-value';
import { InstalledAppsReader } from '../installed-apps.reader';

/** `unknown`: an app on a plugin backend that Runtipi has not backed up since it started recording outcomes. */
export type AppBackupState = 'ok' | 'error' | 'none' | 'unknown';

export type AppBackupStatus = {
  urn: AppUrn;
  name: string;
  /** `null` for a plugin backend: listing it runs the backend's container, too costly for a dashboard. */
  count: number | null;
  /** Total size of the app's backups, in bytes. `null` for a plugin backend. */
  size: number | null;
  /** Time of the newest backup, in milliseconds. */
  lastBackupAt: number | null;
  lastError: string | null;
  /** Set when `lastError` is a translation key. */
  lastErrorParams: Record<string, string> | null;
  lastErrorAt: number | null;
  status: AppBackupState;
};

export type AppBackupsSnapshot = { sampledAt: number; apps: AppBackupStatus[] };

const CACHE_MS = 30_000;

/**
 * An app's backups are failing when the latest recorded attempt failed: there is an error newer than both the last
 * success and the newest archive (an archive can also come from an upload or an update). Without a count (plugin
 * backends), a recorded success means the app has backups, and no recorded outcome means we cannot tell: its
 * repository may hold backups made before outcomes were recorded.
 */
export const getBackupState = (params: {
  count: number | null;
  lastBackupAt: number | null;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
}) => {
  const lastGood = Math.max(params.lastBackupAt ?? 0, params.lastSuccessAt ?? 0);

  if (params.lastErrorAt !== null && params.lastErrorAt > lastGood) return 'error';
  if (params.count === null) return params.lastSuccessAt !== null ? 'ok' : 'unknown';
  return params.count > 0 ? 'ok' : 'none';
};

/** Backup count, size, last backup time and last error per app. */
@Injectable()
export class AppBackupsSource {
  private readonly snapshot: CachedValue<AppBackupsSnapshot>;

  constructor(
    private readonly apps: InstalledAppsReader,
    private readonly appsRepository: AppsRepository,
    private readonly backups: BackupManager,
  ) {
    this.snapshot = new CachedValue(CACHE_MS, () => this.read());
  }

  public getSnapshot() {
    return this.snapshot.get();
  }

  private async read(): Promise<AppBackupsSnapshot> {
    const [apps, statuses] = await Promise.all([this.apps.getApps(), this.appsRepository.getBackupStatuses()]);
    const statusByApp = new Map(statuses.map((status) => [status.appId, status]));
    const limit = pLimit(5);

    const result = await Promise.all(
      apps.map((app) =>
        limit(async (): Promise<AppBackupStatus> => {
          const status = statusByApp.get(app.id);
          const lastSuccessAt = status?.lastSuccessAt ? status.lastSuccessAt * 1000 : null;
          const lastErrorAt = status?.lastErrorAt ? status.lastErrorAt * 1000 : null;
          // Local archives are read from disk. A plugin backend is only listed by running its container, so for those
          // the widget relies on the recorded outcome of the backups Runtipi ran.
          const local = (await this.backups.getSelectedBackendId(app.urn).catch(() => 'local')) === 'local';
          const files = local ? await this.backups.listBackupsByAppId(app.urn) : null;
          const count = files ? files.length : null;
          const size = files ? files.reduce((total, file) => total + (file.size ?? 0), 0) : null;
          const lastBackupAt = files ? (files.length > 0 ? Math.max(...files.map((file) => file.date)) : null) : lastSuccessAt;

          return {
            urn: app.urn,
            name: app.name,
            count,
            size,
            lastBackupAt,
            lastError: status?.lastError ?? null,
            lastErrorParams: status?.lastErrorParams ?? null,
            lastErrorAt,
            status: getBackupState({ count, lastBackupAt, lastSuccessAt, lastErrorAt }),
          };
        }),
      ),
    );

    return { sampledAt: Date.now(), apps: result };
  }
}
