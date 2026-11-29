import { type } from 'arktype';
import { arkAppUrn } from '../types/app-urn.js';

const argument = type('string').narrow((value, ctx) => !value.includes('\0') || ctx.mustBe('an argument without NUL bytes'));
const command = argument
  .array()
  .atLeastLength(1)
  .narrow((args, ctx) => !!args[0] || ctx.mustBe('a command with an executable'));
const pluginBackendIdSchema = type('string')
  .narrow((value, ctx) => /^[a-z0-9][a-z0-9-]*:[a-z0-9_][a-z0-9_-]*$/.test(value) || ctx.mustBe('a full plugin URN'))
  .as<typeof arkAppUrn.infer>();
export const backupBackendIdSchema = type("'local'").or(pluginBackendIdSchema);
export const backupIdSchema = type('string').narrow(
  (id, ctx) => (/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(id) && !id.includes('..')) || ctx.mustBe('a safe backup identifier'),
);
export const backupEntrySchema = type({
  '+': 'reject',
  id: backupIdSchema,
  date: type('number.integer >= 0').narrow((value) => Number.isSafeInteger(value)),
  size: type('number.integer >= 0')
    .narrow((value) => Number.isSafeInteger(value))
    .or('null'),
});
export const backupBackendSchema = type({
  '+': 'reject',
  version: '1',
  image: type('string > 0').narrow((value, ctx) => !/[\s\0]/.test(value) || ctx.mustBe('a container image reference')),
  commands: { '+': 'reject', create: command, list: command, restore: command, delete: command, prune: command },
  environment: type({ '[string]': { '+': 'reject', scope: "'global' | 'per_app'", setting: 'string > 0' } }).default(() => ({})),
});
export const backupReferenceSchema = type({
  '+': 'reject',
  filename: type('string').narrow((value, ctx) => /^[a-zA-Z0-9._:-]*\.tar\.gz$/.test(value) || ctx.mustBe('a local backup filename')),
})
  .or({ '+': 'reject', backendId: pluginBackendIdSchema, id: backupIdSchema })
  .or({ '+': 'reject', backendId: "'local'", id: type('string').narrow((value) => /^[a-zA-Z0-9._:-]*\.tar\.gz$/.test(value)) });

export type BackupBackendDefinition = typeof backupBackendSchema.infer;
export type BackupEntry = typeof backupEntrySchema.infer;
export type BackupReference = typeof backupReferenceSchema.infer;
