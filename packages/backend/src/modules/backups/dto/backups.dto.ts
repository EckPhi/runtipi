import { type } from 'arktype';
import { createArkDto } from 'nestjs-arktype';
import { backupBackendIdSchema, backupReferenceSchema, formFieldSchema } from '@runtipi/common/schemas';

const backupSchema = type({
  id: 'string',
  size: 'number | null',
  date: 'number',
  backendId: 'string',
  backendName: 'string',
  download: 'boolean',
});

const restoreAppBackupSchema = type({
  '+': 'reject',
  filename: 'string?',
  id: 'string?',
  backendId: backupBackendIdSchema.optional(),
}).narrow((input, ctx) => !(backupReferenceSchema(input) instanceof type.errors) || ctx.mustBe('a filename or an explicit backendId and id'));

const backendInfoSchema = type({ id: 'string', name: 'string', download: 'boolean' });

const getAppBackupsSchema = type({
  data: backupSchema.array(),
  total: 'number',
  currentPage: 'number',
  lastPage: 'number',
  backend: backendInfoSchema,
});

const getAppBackupsQuerySchema = type({
  page: type('number.integer | string.integer.parse').to('number').optional(),
  pageSize: type('number.integer | string.integer.parse').to('number').optional(),
  backendId: backupBackendIdSchema.optional(),
});

const deleteAppBackupBodySchema = restoreAppBackupSchema;

const configureBackupSchema = type({
  backendId: backupBackendIdSchema.or("'inherit'"),
  config: type({ '[string]': 'string | number | boolean' }).default(() => ({})),
});
const backupSettingsSchema = type({
  selected: 'string',
  override: 'string',
  global: 'string',
  available: backendInfoSchema.merge({ fields: formFieldSchema.array() }).array(),
  plugins: { '[string]': { '[string]': 'string | number | boolean' } },
});

const backupRequestSchema = type({
  requestId: 'string.uuid',
});

export class BackupDto extends createArkDto(backupSchema, { name: 'BackupDto' }) {}
export class RestoreAppBackupDto extends createArkDto(restoreAppBackupSchema, { name: 'RestoreAppBackupDto', input: true }) {}
export class GetAppBackupsDto extends createArkDto(getAppBackupsSchema, { name: 'GetAppBackupsDto' }) {}
export class GetAppBackupsQueryDto extends createArkDto(getAppBackupsQuerySchema, { name: 'GetAppBackupsQueryDto', input: true }) {}
export class DeleteAppBackupBodyDto extends createArkDto(deleteAppBackupBodySchema, { name: 'DeleteAppBackupBodyDto', input: true }) {}
export class BackupRequestDto extends createArkDto(backupRequestSchema, { name: 'BackupRequestDto' }) {}
export class ConfigureBackupDto extends createArkDto(configureBackupSchema, { name: 'ConfigureBackupDto', input: true }) {}
export class BackupSettingsDto extends createArkDto(backupSettingsSchema, { name: 'BackupSettingsDto' }) {}
export class BackupBackendsDto extends createArkDto(type({ backends: backendInfoSchema.array() }), { name: 'BackupBackendsDto' }) {}
