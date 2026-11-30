import { relations, sql } from 'drizzle-orm';
import { bigint, boolean, customType, index, integer, jsonb, pgEnum, pgTable, primaryKey, serial, text, varchar } from 'drizzle-orm/pg-core';

export const appStatusEnum = pgEnum('app_status_enum', [
  'running',
  'stopped',
  'installing',
  'uninstalling',
  'stopping',
  'starting',
  'missing',
  'updating',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
]);
export const updateStatusEnum = pgEnum('update_status_enum', ['FAILED', 'SUCCESS']);

export const link = pgTable('link', {
  id: serial().primaryKey().notNull(),
  title: varchar({ length: 20 }).notNull(),
  url: varchar().notNull(),
  iconUrl: varchar('icon_url'),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  updatedAt: integer('updated_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  userId: integer('user_id')
    .notNull()
    .references(() => user.id),
  description: varchar({ length: 50 }),
  isVisibleOnGuestDashboard: boolean('is_visible_on_guest_dashboard').default(false).notNull(),
});

const appConfig = customType<{ data: Record<string, unknown>; driverData: string }>({
  dataType() {
    return 'jsonb';
  },
  toDriver(value: Record<string, unknown>): string {
    return JSON.stringify(value);
  },
});

export type MigrationLedgerState = {
  initialized: boolean;
  migrationIds: string[];
};

export type RestoreDirectory = {
  destination: string;
  staged: string;
  original: string;
  destinationExisted: boolean;
};

export type RestorePhase = 'prepared' | 'prepared-hook-pending' | 'recovered' | 'committed' | 'hooks-pending';

export type MigrationRecovery = {
  backupFilename: string;
  migrationIds: string[];
};

export const app = pgTable('app', {
  id: serial().primaryKey().notNull(),
  status: appStatusEnum().default('stopped').notNull(),
  config: appConfig('config').notNull(),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  updatedAt: integer('updated_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  version: integer().default(1).notNull(),
  ignoredVersion: integer('ignored_version'),
  exposed: boolean().default(false).notNull(),
  domain: varchar(),
  isVisibleOnGuestDashboard: boolean('is_visible_on_guest_dashboard').default(false).notNull(),
  migrationsBaselined: boolean('migrations_baselined').default(false).notNull(),
  migrationRecovery: jsonb('migration_recovery').$type<MigrationRecovery>(),
  openPort: boolean('open_port').default(true).notNull(),
  port: integer(),
  exposedLocal: boolean('exposed_local').default(false).notNull(),
  appStoreSlug: varchar('app_store_slug').notNull(),
  appName: varchar('app_name').notNull(),
  enableAuth: boolean('enable_auth').default(false).notNull(),
  subnet: varchar().unique(),
  localSubdomain: varchar('local_subdomain'),
  pendingRestart: boolean('pending_restart').default(false).notNull(),
  userConfigEnabled: boolean('user_config_enabled').default(true).notNull(),
  maxBackups: integer('max_backups'),
  templateUrn: varchar('template_urn'),
  lastTemplateSyncAt: integer('last_template_sync_at'),
  templateVersion: integer('template_version'),
});

export const appRelations = relations(app, ({ one }) => ({
  appStore: one(appStore, {
    fields: [app.appStoreSlug],
    references: [appStore.slug],
  }),
}));

export const appMigration = pgTable(
  'app_migration',
  {
    appId: integer('app_id')
      .notNull()
      .references(() => app.id, { onDelete: 'cascade' }),
    migrationId: varchar('migration_id').notNull(),
  },
  (table) => [primaryKey({ columns: [table.appId, table.migrationId] })],
);

export const appRestoreJournal = pgTable('app_restore_journal', {
  appId: integer('app_id')
    .primaryKey()
    .notNull()
    .references(() => app.id, { onDelete: 'cascade' }),
  previousState: jsonb('previous_state').$type<MigrationLedgerState>().notNull(),
  targetState: jsonb('target_state').$type<MigrationLedgerState>().notNull(),
  directories: jsonb('directories').$type<RestoreDirectory[]>().notNull(),
  phase: varchar().$type<RestorePhase>().default('prepared').notNull(),
});

/** Outcome of the latest backups of an app, shown by dashboard widgets. Backup files themselves stay on disk. */
export const appBackupStatus = pgTable('app_backup_status', {
  appId: integer('app_id')
    .primaryKey()
    .notNull()
    .references(() => app.id, { onDelete: 'cascade' }),
  lastSuccessAt: integer('last_success_at'),
  lastErrorAt: integer('last_error_at'),
  /** The error message, or a translation key when `lastErrorParams` is set. */
  lastError: text('last_error'),
  lastErrorParams: jsonb('last_error_params').$type<Record<string, string>>(),
});

/** Periodic samples of the size of an app's app-data folder, used to show storage growth. */
export const appStorageSample = pgTable(
  'app_storage_sample',
  {
    appId: integer('app_id')
      .notNull()
      .references(() => app.id, { onDelete: 'cascade' }),
    sampledAt: integer('sampled_at').notNull(),
    bytes: bigint({ mode: 'number' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.appId, table.sampledAt] }), index('app_storage_sample_sampled_at_idx').on(table.sampledAt)],
);

export const user = pgTable('user', {
  id: serial().primaryKey().notNull(),
  username: varchar().notNull(),
  password: varchar().notNull(),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  updatedAt: integer('updated_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  operator: boolean().default(false).notNull(),
  totpSecret: text('totp_secret'),
  totpEnabled: boolean('totp_enabled').default(false).notNull(),
  salt: text(),
  locale: varchar().default('en').notNull(),
  hasSeenWelcome: boolean('has_seen_welcome').default(false).notNull(),
});

/** Per-user dashboard settings. */
export const userDashboardPreference = pgTable('user_dashboard_preference', {
  userId: integer('user_id')
    .primaryKey()
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  /** Keys (`<plugin urn>/<widget id>`) of the plugin dashboard widgets the user has hidden. */
  hiddenWidgets: jsonb('hidden_widgets').$type<string[]>().default([]).notNull(),
});

export const appStore = pgTable('app_store', {
  slug: varchar().notNull().primaryKey(),
  hash: varchar().notNull().unique(),
  name: varchar({ length: 16 }).notNull(),
  enabled: boolean().default(true).notNull(),
  url: varchar().notNull(),
  branch: varchar().default('main').notNull(),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  updatedAt: integer('updated_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
});

export const plugin = pgTable('plugin', {
  id: serial().primaryKey().notNull(),
  urn: varchar().notNull().unique(),
  pluginId: varchar('plugin_id').notNull(),
  pluginStoreSlug: varchar('plugin_store_slug')
    .notNull()
    .references(() => appStore.slug),
  installedVersion: varchar('installed_version').notNull(),
  tipiVersion: integer('tipi_version').notNull(),
  enabled: boolean().default(true).notNull(),
  globalConfig: jsonb('global_config').$type<Record<string, string | number | boolean>>().default({}).notNull(),
  createdAt: integer('created_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
  updatedAt: integer('updated_at')
    .notNull()
    .default(sql`extract(epoch from now())`),
});

export const pluginRelations = relations(plugin, ({ one }) => ({
  appStore: one(appStore, {
    fields: [plugin.pluginStoreSlug],
    references: [appStore.slug],
  }),
}));

export const agentCredential = pgTable('agent_credential', {
  id: varchar().primaryKey().notNull(),
  userId: integer('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  name: varchar({ length: 80 }).notNull(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  accountFingerprint: varchar('account_fingerprint', { length: 64 }).notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  lastUsedAt: integer('last_used_at'),
});
