import { expect, test } from 'vitest';

test('plugin response DTOs can extend the manifest with backend validation', async () => {
  const { SearchPluginsDto } = await import('../dto/plugins.dto');
  expect(SearchPluginsDto.schema).toBeDefined();
});
