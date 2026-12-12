import fs from 'node:fs';
import path from 'node:path';
import { type } from 'arktype';
import { pluginManifestSchema } from '../packages/common/src/schemas/plugin-manifest';

const catalog = process.argv[2];
if (!catalog) throw new Error('Usage: bun release/validate-catalog.ts /path/to/store/plugins');

let count = 0;
for (const entry of fs.readdirSync(catalog, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const manifest = JSON.parse(fs.readFileSync(path.join(catalog, entry.name, 'plugin.json'), 'utf8'));
  if (manifest.id !== entry.name) throw new Error(`Plugin folder/id mismatch: ${entry.name}`);
  const parsed = pluginManifestSchema({ ...manifest, urn: `${entry.name}:catalog-validation` });
  if (parsed instanceof type.errors) throw new Error(`${entry.name}: ${parsed.summary}`);
  console.info(`${entry.name}: valid (${parsed.capabilities.join(', ')})`);
  count++;
}
if (!count) throw new Error('Catalog contains no plugins');
console.info(`Validated ${count} plugins`);
