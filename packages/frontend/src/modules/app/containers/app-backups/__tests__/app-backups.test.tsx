import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { renderWithProviders } from '@/modules/plugins/__tests__/plugin-test-utils';
import type { AppInfo } from '@/types/app.types';
import { AppBackups } from '../app-backups';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ userSettings: { timeZone: 'UTC' } }) }));

const fixture = vi.hoisted(() => ({ restore: vi.fn(), remove: vi.fn() }));
vi.mock('../backup-backend-settings', () => ({ BackupBackendSettings: () => <div>Backend settings</div> }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getAppBackupsOptions: () => ({
    queryKey: ['plugin-backups'],
    queryFn: async () => ({
      backend: { id: 'fixture:store', name: 'Fixture', download: false },
      data: [{ id: 'snapshot123', size: null, date: 123, backendId: 'fixture:store', backendName: 'Fixture', download: false }],
      total: 1,
      currentPage: 1,
      lastPage: 1,
    }),
  }),
  backupAppMutation: () => ({ mutationFn: vi.fn() }),
  deleteAppBackupMutation: () => ({ mutationFn: fixture.remove }),
  restoreAppBackupMutation: () => ({ mutationFn: fixture.restore }),
  uploadBackupMutation: () => ({ mutationFn: vi.fn() }),
}));

test('shows plugin identity, hides file transfers and restores the selected backend reference', async () => {
  renderWithProviders(<AppBackups info={{ urn: 'demo:store', name: 'Demo' } as AppInfo} status="stopped" />);
  const restore = await screen.findByRole('button', { name: 'Restore' });
  expect(screen.getByText('Active backend: Fixture')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  expect(screen.queryByRole('button', { name: /upload backup/i })).toBeNull();
  expect(screen.getByText('Unavailable')).toBeTruthy();
  fireEvent.click(restore);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }));
  await waitFor(() =>
    expect(fixture.restore).toHaveBeenCalledWith(
      { path: { urn: 'demo:store' }, body: { backendId: 'fixture:store', id: 'snapshot123' } },
      expect.anything(),
    ),
  );
});
