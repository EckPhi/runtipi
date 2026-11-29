import path from 'node:path';
import fs from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { app, plugin } from '../../packages/backend/src/core/database/drizzle/schema';
import { createTestUser, installApp, loginUser } from '../fixtures/fixtures';
import { testUser } from '../helpers/constants';
import { clearDatabase, db } from '../helpers/db';
import { deleteFile, readFile, writeFile } from '../helpers/settings';

test.beforeEach(async ({ page, context }, testInfo) => {
  await clearDatabase();
  if (testInfo.title.startsWith('a plugin backend')) {
    test.setTimeout(120000);
    // This smoke test covers backup behavior; authenticate without racing the
    // login page's asynchronous cache invalidation/navigation.
    await createTestUser();
    const login = await page.request.post('/api/auth/login', { data: { username: testUser.email, password: testUser.password } });
    expect(login.ok()).toBe(true);
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 60000 });
  } else await loginUser(page, context);
});

test('user can backup and restore an app', async ({ page, isMobile }) => {
  test.slow();

  const store = await db.query.appStore.findFirst();
  if (!store) {
    throw new Error('No store found');
  }

  // Update the version of the app
  let file = await readFile(path.join('repos', store.slug, 'apps', 'whoami', 'config.json'));
  let config = JSON.parse(file);
  config.tipi_version = 0;
  await writeFile(path.join('repos', store.slug, 'apps', 'whoami', 'config.json'), JSON.stringify(config));

  await installApp(page, store.slug, 'whoami');

  // Ensure the app has version 0
  let dbapp = await db.query.app.findFirst({ where: eq(app.appName, 'whoami') });
  expect(dbapp?.version).toBe(0);

  await page.goto('/settings');

  await page.getByRole('button', { name: 'Update' }).click();
  await expect(page.getByText('This will reset your appstores')).toBeVisible();
  await page.getByRole('button', { name: 'Update' }).click();
  await expect(page.getByText('Appstores updated successfully')).toBeVisible({ timeout: 10000 });

  // Set the config to version 1 for the update
  file = await readFile(path.join('repos', store.slug, 'apps', 'whoami', 'config.json'));
  config = JSON.parse(file);
  config.tipi_version = 1;
  await writeFile(path.join('repos', store.slug, 'apps', 'whoami', 'config.json'), JSON.stringify(config));

  await page.goto(`/app-store/${store.slug}/whoami`);

  await page.locator('button[name="more"]').press('ArrowDown');
  await page.getByRole('menuitem', { name: 'Update', exact: true }).click();

  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByText('Review the new configuration of the app')).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('switch', { name: 'Backup', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Update' }).click();

  await expect(page.getByText('App whoami updated successfully')).toBeVisible({ timeout: 100000 });

  dbapp = await db.query.app.findFirst({ where: eq(app.appName, 'whoami') });
  expect(dbapp?.version).toBe(1);

  if (isMobile) {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Backups' }).click();
  } else {
    await page.getByRole('tab', { name: 'Backups' }).click();
  }

  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Do you really want to restore backup')).toBeVisible();
  await page.getByRole('button', { name: 'Restore' }).click();

  await expect
    .poll(
      async () => {
        const restoredApp = await db.query.app.findFirst({ where: eq(app.appName, 'whoami') });
        return restoredApp?.version;
      },
      { timeout: 60000 },
    )
    .toBe(0);

  await expect
    .poll(
      async () => {
        const restoredFile = await readFile(path.join('apps', store.slug, 'whoami', 'config.json'));
        return JSON.parse(restoredFile).tipi_version;
      },
      { timeout: 60000 },
    )
    .toBe(0);
});

test('user config is preserved when restoring from a backup', async ({ page, isMobile }) => {
  test.slow();

  const store = await db.query.appStore.findFirst();
  if (!store) {
    throw new Error('No store found');
  }

  await installApp(page, store.slug, 'whoami', { visibleOnGuestDashboard: false });
  await writeFile(path.join('user-config', store.slug, 'whoami', 'docker-compose.yml'), 'version: "3.9"');

  // Create a backup
  if (isMobile) {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Backups' }).click();
  } else {
    await page.getByRole('tab', { name: 'Backups' }).click();
  }

  await expect(page.getByRole('button', { name: 'Restore' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Backup now' }).click();
  await expect(page.getByText('Backup Whoami')).toBeVisible();
  await page.getByRole('button', { name: 'Backup' }).click();

  // Wait for backup to complete
  await expect(page.getByRole('button', { name: 'Restore' })).toHaveCount(1, { timeout: 60000 });

  await deleteFile(path.join('user-config', store.slug, 'whoami', 'docker-compose.yml'));

  const notFound = await readFile(path.join('user-config', store.slug, 'whoami', 'docker-compose.yml')).catch(() => {
    return true;
  });

  expect(notFound).toBe(true);

  // Restore from backup
  await page.getByRole('button', { name: 'Restore' }).click();
  await page.getByRole('button', { name: 'Restore' }).click();

  // Wait for restore to complete
  await expect
    .poll(
      async () => {
        const file = await readFile(path.join('user-config', store.slug, 'whoami', 'docker-compose.yml')).catch(() => null);
        return file;
      },
      { timeout: 60000 },
    )
    .toBe('version: "3.9"');
});

test('a plugin backend creates, restores and deletes app backups through the UI', async ({ page, isMobile }, testInfo) => {
  test.skip(process.env.RUNTIPI_BACKUP_DOCKER_TEST !== '1', 'Requires the built runtipi-backup-fixture:1 image');
  test.slow();
  const store = await db.query.appStore.findFirst();
  if (!store) throw new Error('No app store found');
  const pluginId = 'incremental-fixture';
  const pluginUrn = `${pluginId}:${store.slug}`;
  const manifest = JSON.parse(await fs.readFile('examples/backup-backends/content-addressed/plugin.json', 'utf8'));
  manifest.urn = pluginUrn;
  await writeFile(path.join('plugins', store.slug, pluginId, 'plugin.json'), JSON.stringify(manifest));
  await db
    .insert(plugin)
    .values({ urn: pluginUrn, pluginId, pluginStoreSlug: store.slug, installedVersion: '1.0.0', tipiVersion: 1, enabled: true, globalConfig: {} })
    .onConflictDoUpdate({ target: plugin.urn, set: { enabled: true, globalConfig: {} } });
  const appUrn = `whoami:${store.slug}`;
  const headers = { Origin: new URL(page.url()).origin };
  try {
    const install = await page.request.post(`/api/app-lifecycle/${appUrn}/install`, { headers, data: { openPort: false } });
    expect(install.ok(), await install.text()).toBe(true);
    await expect.poll(async () => (await db.query.app.findFirst({ where: eq(app.appName, 'whoami') }))?.status, { timeout: 60000 }).toBe('running');
    await writeFile(path.join('app-data', store.slug, 'whoami', 'fixture.txt'), 'original plugin snapshot');
    await page.goto(`/app-store/${store.slug}/whoami`);
    if (isMobile) {
      await page.getByRole('button', { name: 'More' }).click();
      await page.getByRole('menuitem', { name: 'Backups' }).click();
    } else await page.getByRole('tab', { name: 'Backups' }).click();
    await page.getByRole('combobox', { name: 'Backup backend', exact: true }).click();
    await page.getByRole('option', { name: 'Incremental fixture', exact: true }).click();
    await page.getByRole('button', { name: 'Save backend', exact: true }).click();
    await expect(page.getByText('Active backend: Incremental fixture')).toBeVisible();
    await expect(page.getByRole('button', { name: /upload backup/i })).toHaveCount(0);
    await page.getByRole('button', { name: 'Backup now' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Backup', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(1, { timeout: 60000 });
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('plugin-backups.png'), fullPage: true });
    await writeFile(path.join('app-data', store.slug, 'whoami', 'fixture.txt'), 'changed live data');
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Restore', exact: true }).click();
    await expect
      .poll(() => readFile(path.join('app-data', store.slug, 'whoami', 'fixture.txt')), { timeout: 60000 })
      .toBe('original plugin snapshot');
    await expect.poll(async () => (await db.query.app.findFirst({ where: eq(app.appName, 'whoami') }))?.status, { timeout: 60000 }).toBe('running');
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toHaveCount(0);
    const uninstall = await page.request.delete(`/api/app-lifecycle/${appUrn}/uninstall`, { headers, data: { removeBackups: true } });
    expect(uninstall.ok(), await uninstall.text()).toBe(true);
    await expect.poll(() => db.query.app.findFirst({ where: eq(app.appName, 'whoami') }), { timeout: 60000 }).toBeUndefined();
  } finally {
    await db.delete(plugin).where(eq(plugin.urn, pluginUrn));
    await fs.rm(path.join(process.env.BASE_PATH || '.internal', 'plugins', store.slug, pluginId), { recursive: true, force: true });
  }
});
