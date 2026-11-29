import fs from 'node:fs';
import path from 'node:path';

export async function applyBackupMetadata(stats: fs.Stats, destination: string) {
  if (stats.isSymbolicLink()) {
    if (!(await fs.promises.lstat(destination)).isSymbolicLink()) throw new Error('Backup metadata type changed');
    await fs.promises.lchown(destination, stats.uid, stats.gid);
    return;
  }
  const handle = await fs.promises.open(destination, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const target = await handle.stat();
    if (target.isFile() !== stats.isFile() || target.isDirectory() !== stats.isDirectory()) throw new Error('Backup metadata type changed');
    await handle.chown(stats.uid, stats.gid);
    await handle.chmod(stats.mode & 0o7777);
    await handle.utimes(stats.atime, stats.mtime);
  } finally {
    await handle.close();
  }
}

// Only used on private, validated snapshot trees after the writer has stopped.
export async function copyBackupMetadata(source: string, destination: string) {
  const stats = await fs.promises.lstat(source);
  if (stats.isDirectory()) {
    for (const name of await fs.promises.readdir(destination)) await copyBackupMetadata(path.join(source, name), path.join(destination, name));
  }
  await applyBackupMetadata(stats, destination);
}
