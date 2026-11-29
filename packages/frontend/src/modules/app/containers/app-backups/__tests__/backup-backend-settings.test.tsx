import { screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { renderWithProviders } from '@/modules/plugins/__tests__/plugin-test-utils';
import { BackupBackendSettings } from '../backup-backend-settings';

vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getBackupSettingsOptions: () => ({
    queryKey: ['backup-settings'],
    queryFn: async () => ({
      selected: 'missing:store',
      override: 'missing:store',
      global: 'local',
      plugins: {},
      available: [{ id: 'local', name: 'Local archive', download: true, fields: [] }],
    }),
  }),
  configureBackupMutation: () => ({ mutationFn: vi.fn() }),
}));
test('keeps the settings control available when the selected plugin has disappeared', async () => {
  renderWithProviders(<BackupBackendSettings appUrn="demo:store" disabled={false} onChanged={vi.fn()} />);
  await waitFor(() => expect(screen.getByText(/unavailable/i)).toBeTruthy());
  expect(screen.getByRole('button', { name: /save backend/i })).toBeTruthy();
});
