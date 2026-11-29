import { backupEntrySchema } from '@runtipi/common/schemas';

export function parseBackendEntry(output: string) {
  try {
    return backupEntrySchema.assert(JSON.parse(output));
  } catch {
    throw new Error('Backup backend returned invalid create output');
  }
}

export function parseBackendList(output: string) {
  let entries;
  try {
    entries = backupEntrySchema.array().assert(JSON.parse(output));
  } catch {
    throw new Error('Backup backend returned invalid list output');
  }
  if (new Set(entries.map(({ id }) => id)).size !== entries.length) throw new Error('Backup backend returned duplicate snapshot IDs');
  return entries;
}
