import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const localDrive = file => process.platform === 'win32' && /^[a-z]:\\/i.test(file);

// mkdtemp also needs an extended prefix on Windows. Return a regular
// absolute path so the same directory and ownership checks still apply.
export function sqliteScratch(prefix) {
  if (!localDrive(prefix) || prefix.length + 6 < 248) return fs.mkdtempSync(prefix);
  const dir = fs.mkdtempSync(path.toNamespacedPath(prefix));
  return path.join(path.dirname(prefix), path.basename(dir));
}

// Windows also needs room for SQLite's "-journal" suffix. The long-path
// VFS preserves normal locks. Escape the entire extended filename so its
// literal '?' cannot start the query or change the caller's open mode.
export function sqlitePath(file, mode) {
  if (localDrive(file) && file.length + '-journal'.length >= 260) {
    const name = encodeURIComponent(path.toNamespacedPath(file));
    return 'file:' + name + '?vfs=win32-longpath' + (mode ? '&mode=' + mode : '');
  }
  return mode ? pathToFileURL(file).href + '?mode=' + mode : file;
}
