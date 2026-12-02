import fs from 'node:fs';
import { expect, test } from 'vitest';
import { type } from 'arktype';
import { backupBackendSchema, backupEntrySchema, backupReferenceSchema } from '@runtipi/common/schemas';
import { inventoryBackupTree } from '../backup-backend';

const commands = Object.fromEntries(['create', 'list', 'restore', 'delete', 'prune'].map((operation) => [operation, ['fixture', operation]]));
test('accepts only complete, versioned declarative backend definitions', () => {
  expect(backupBackendSchema({ version: 1, image: 'fixture:1', commands })).not.toBeInstanceOf(type.errors);
  for (const invalid of [
    { version: 2, image: 'fixture:1', commands },
    { version: 1, image: 'fixture:1', commands: { ...commands, prune: [] } },
    { version: 1, image: 'fixture:1', commands, privileged: true },
  ]) {
    expect(backupBackendSchema(invalid)).toBeInstanceOf(type.errors);
  }
});
test('snapshot IDs are opaque bounded values and sizes can be unknown', () => {
  expect(backupEntrySchema({ id: 'abc123', date: 123, size: null })).not.toBeInstanceOf(type.errors);
  for (const id of ['', '../file', '-option', 'a\nsecret', 'a'.repeat(257)])
    expect(backupEntrySchema({ id, date: 123, size: 0 })).toBeInstanceOf(type.errors);
  expect(backupEntrySchema({ id: 'abc', date: -1, size: 0 })).toBeInstanceOf(type.errors);
});
test('legacy filenames are local references and plugin references are unambiguous', () => {
  expect(backupReferenceSchema({ filename: 'old.tar.gz' })).not.toBeInstanceOf(type.errors);
  expect(backupReferenceSchema({ backendId: 'fixture:store', id: 'abc' })).not.toBeInstanceOf(type.errors);
  expect(backupReferenceSchema({ filename: 'old.tar.gz', backendId: 'fixture:store', id: 'abc' })).toBeInstanceOf(type.errors);
  expect(backupReferenceSchema({ filename: '../old.tar.gz' })).toBeInstanceOf(type.errors);
});
test('tree inventory does not follow symlinks and rejects hard links and unexpected roots', async () => {
  const root = '/tmp/plugin-restore';
  await fs.promises.mkdir(`${root}/app-data`, { recursive: true });
  await fs.promises.writeFile(`${root}/app-data/file`, 'data');
  await fs.promises.symlink('/outside', `${root}/app-data/link`);
  const entries = await inventoryBackupTree(root);
  expect(entries).toContainEqual(expect.objectContaining({ path: 'app-data/link', type: 'l' }));
  await fs.promises.link(`${root}/app-data/file`, `${root}/app-data/other`);
  await expect(inventoryBackupTree(root)).rejects.toThrow('unsupported');
  await fs.promises.unlink(`${root}/app-data/other`);
  await fs.promises.writeFile(`${root}/unexpected`, 'bad');
  await expect(inventoryBackupTree(root)).rejects.toThrow('unsupported');
});

test('rejects malformed backend URNs and non-archive explicit local references before restore admission', () => {
  for (const backendId of ['bare', 'plugin:store:extra', '../plugin:store', 'plugin:/store', '']) {
    expect(backupReferenceSchema({ backendId, id: 'snapshot' })).toBeInstanceOf(type.errors);
  }
  expect(backupReferenceSchema({ backendId: 'local', id: 'snapshot' })).toBeInstanceOf(type.errors);
  expect(backupReferenceSchema({ backendId: 'local', id: '_legacy:backup.tar.gz' })).not.toBeInstanceOf(type.errors);
});
