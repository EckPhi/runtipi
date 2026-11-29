import fs from 'node:fs';
import path from 'node:path';

export function mapBackupMount(directory: string, mounts: { Source: string; Destination: string }[]) {
  const target = path.resolve(directory);
  const mount = mounts
    .filter(({ Destination }) => target === Destination || target.startsWith(`${Destination}/`))
    .sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!mount || !path.isAbsolute(mount.Source)) throw new Error('Cannot resolve backup storage mount on the Docker host');
  return path.join(mount.Source, path.relative(mount.Destination, target));
}

export async function ensureBackupDirectory(root: string, directory: string) {
  const relative = path.relative(root, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe backup directory');
  let current = path.resolve(root);
  // The storage root itself may be a bind mount, but none of its ancestors may be symlinks.
  for (const segment of ['', ...relative.split('/').filter(Boolean)]) {
    current = path.join(current, segment);
    await fs.promises.mkdir(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await fs.promises.lstat(current)).isDirectory() || (await fs.promises.realpath(current)) !== current)
      throw new Error('Unsafe backup directory');
  }
  return directory;
}
