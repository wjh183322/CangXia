import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getSystemErrorName, promisify } from 'node:util';
import { safeName } from '../shared/work-model.mjs';
import { singleRow } from './sqlite-statement.mjs';
import { SourceError } from './source-error.mjs';

export function currentHDCover(db, workId) {
  const row = db
    .prepare(
      `SELECT h.body FROM hd_covers h
    JOIN archive_resources v ON v.work_id=h.work_id AND v.key='video' AND v.sha256=h.video_sha
    LEFT JOIN archive_resources c ON c.work_id=h.work_id AND c.key='cover'
    JOIN archive_resources output ON output.work_id=h.work_id AND output.key=json_extract(h.body,'$.key') AND output.sha256=json_extract(h.body,'$.sha256')
    WHERE h.work_id=? AND coalesce(c.sha256,'')=h.cover_sha`
    )
    .get(workId);
  return row && JSON.parse(row.body);
}

const metadataName = '作品信息.json';
const metadataEscrow = 'displaced.json';
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const stageName = /^payload\.(?:mp4|jpg|png|webp|avif|mp3|aac|wav|m4a|bin|json)(?:\.part)?$/;
const locks = new Map();
const problem = (code, message) => new SourceError(code, message);
const review = () => problem('NAS_FILE_REVIEW', '文件或目录的身份与登记不一致，已保留现场供核对。');
const unsafe = () => problem('NAS_FILE_PATH', '归档路径超出已核对的 NAS 目录。');
const missing = () => problem('NAS_FILE_MISSING', '已登记的文件或其目录缺失。');
// Only a specific registered file inside its verified parent may produce this
// evidence. An inaccessible directory or generic review error is insufficient.
class RegisteredFileConflict extends SourceError {}
function registeredConflict(reason, identity) {
  // Legacy records without a physical file identity are not enough evidence.
  return identity?.dev != null && identity.ino != null
    ? new RegisteredFileConflict(reason.code, reason.message)
    : reason;
}
const idOf = (stat) => ({ dev: String(stat.dev), ino: String(stat.ino) });
const same = (stat, identity) =>
  !!stat && !!identity && String(stat.dev) === identity.dev && String(stat.ino) === identity.ino;
const portable = (...parts) => parts.join('/');
const homePath = (home) => portable(home.folder, home.workFolder);
const lower = (value) => value.replaceAll('\\', '/').toLowerCase();
const storageCodes = ['ENOSPC', 'EIO', 'EACCES', 'EPERM', 'EROFS', 'EMFILE', 'ENFILE', 'EDQUOT', 'EBUSY'];
const photoExtensions = ['.jpg', '.png', '.webp', '.avif'];
const execute = promisify(execFile);
const renameAt2 = [
  'import ctypes, errno, os, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'rename = getattr(libc, "renameat2", None)',
  'if rename is None: sys.exit(errno.ENOSYS)',
  'rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
  'rename.restype = ctypes.c_int',
  'result = rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), int(sys.argv[3]))',
  'sys.exit(ctypes.get_errno() if result else 0)'
].join('\n');
const winMoveFile = Buffer.from(
  [
    'try { [System.IO.File]::Move($env:CANGXIA_NAS_MOVE_FROM, $env:CANGXIA_NAS_MOVE_TO); exit 0 }',
    'catch { exit ($_.Exception.InnerException.HResult -band 65535) }'
  ].join('\n'),
  'utf16le'
).toString('base64');
const winReplaceFile = Buffer.from(
  [
    'try { [System.IO.File]::Replace($env:CANGXIA_NAS_MOVE_FROM, $env:CANGXIA_NAS_MOVE_TO, $env:CANGXIA_NAS_DISPLACED); exit 0 }',
    'catch { exit ($_.Exception.InnerException.HResult -band 65535) }'
  ].join('\n'),
  'utf16le'
).toString('base64');

export function fileReason(error) {
  if (error instanceof SourceError) return { code: error.code, message: error.message };
  if (error?.code === 'ENOSPC') return { code: error.code, message: 'NAS 磁盘空间不足。' };
  if (storageCodes.includes(error?.code))
    return { code: error.code, message: 'NAS 存储操作失败，请检查磁盘与权限。' };
  return { code: 'NAS_FILE_OPERATION', message: 'NAS 文件操作未完成，请检查后重试。' };
}

function components(relative) {
  if (
    typeof relative !== 'string' ||
    !relative ||
    relative.split('/').some((part) => part === '.' || part === '..' || !part || safeName(part, 255) !== part)
  )
    throw unsafe();
  return relative.split('/');
}

async function status(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function retry(operation) {
  for (const wait of [0, 25, 50, 100]) {
    if (wait) await delay(wait);
    try {
      return await operation();
    } catch (error) {
      if (wait === 100 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

async function directory(root, relative = '', { create = false, guard } = {}) {
  const top = await status(root);
  if (!top?.isDirectory()) throw unsafe();
  let current = root;
  let stat = top;
  for (const part of relative ? components(relative) : []) {
    current = path.join(current, part);
    if (process.platform === 'win32' && current.length > 32760)
      throw problem('NAS_PATH_TOO_LONG', 'The archive path is too long for the portable download layout.');
    stat = await status(current);
    if (!stat && create) {
      guard?.();
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = await status(current);
    }
    if (!stat) throw missing();
    if (!stat.isDirectory() || stat.dev !== top.dev) throw unsafe();
  }
  return { file: current, stat };
}

async function roots(layout) {
  layout.assertCurrent();
  if (
    !path.isAbsolute(layout.root) ||
    layout.media !== path.join(layout.root, 'media') ||
    layout.staging !== path.join(layout.media, '.cangxia-staging')
  )
    throw unsafe();
  return {
    media: await directory(layout.root, 'media'),
    staging: await directory(layout.media, '.cangxia-staging')
  };
}

async function fileAt(root, relative) {
  const parts = components(relative);
  const name = parts.pop();
  const parent = await directory(root, parts.join('/'));
  const file = path.join(parent.file, name);
  if (process.platform === 'win32' && file.length > 32760)
    throw problem('NAS_PATH_TOO_LONG', 'The archive path is too long for the portable download layout.');
  const stat = await status(file);
  if (stat && (!stat.isFile() || stat.dev !== parent.stat.dev || stat.nlink > 2n)) throw review();
  return { file, stat, parent };
}

async function syncDirectory(dir) {
  let handle;
  try {
    handle = await fs.open(dir, constants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    if (
      process.platform !== 'win32' ||
      !['EPERM', 'EACCES', 'EISDIR', 'EINVAL', 'EBADF'].includes(error.code)
    )
      throw error;
  } finally {
    await handle?.close();
  }
}

async function runLinuxRename(from, to, flags, unsupported) {
  if (process.platform !== 'linux') throw unsupported;
  try {
    await execute('python3', ['-I', '-S', '-c', renameAt2, from, to, String(flags)], { timeout: 5000 });
  } catch (error) {
    const code =
      Number.isInteger(error.code) && error.code > 0 ? getSystemErrorName(-error.code) : error.code;
    if (['EEXIST', 'ENOENT', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(code)) throw review();
    if (storageCodes.includes(code)) throw Object.assign(new Error('Native file rename failed.'), { code });
    throw unsupported;
  }
}

function runWindowsRename(command, from, to, displaced) {
  return execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', command], {
    env: {
      ...process.env,
      CANGXIA_NAS_MOVE_FROM: from,
      CANGXIA_NAS_MOVE_TO: to,
      ...(displaced && { CANGXIA_NAS_DISPLACED: displaced })
    },
    timeout: 5000,
    windowsHide: true
  });
}

export async function moveExclusive(from, to, { directory = false } = {}) {
  // Windows rejects renaming a directory over an existing directory. Linux
  // needs the exclusive flag even for a target that appears empty.
  if (process.platform === 'win32') {
    if (directory) return fs.rename(from, to);
    try {
      await runWindowsRename(winMoveFile, from, to);
      return;
    } catch (error) {
      if (await status(to)) throw review();
      if ([5, 32].includes(error.code))
        throw Object.assign(new Error('Exclusive file move failed.'), { code: 'EACCES' });
      throw problem(
        'NAS_FILE_MOVE_UNSUPPORTED',
        'The archive volume could not perform an exclusive file move.'
      );
    }
  }
  return runLinuxRename(
    from,
    to,
    1,
    problem('NAS_FILE_MOVE_UNSUPPORTED', 'The archive volume could not perform an exclusive move.')
  );
}

async function exchangeMetadata(staged, formal, displaced) {
  const unsupported = problem(
    'NAS_FILE_EXCHANGE_UNSUPPORTED',
    'The archive volume could not atomically replace the work metadata.'
  );
  if (process.platform !== 'win32') return runLinuxRename(staged, formal, 2, unsupported);
  try {
    await runWindowsRename(winReplaceFile, staged, formal, displaced);
  } catch (error) {
    if ([5, 32].includes(error.code))
      throw Object.assign(new Error('Atomic file replacement failed.'), { code: 'EACCES' });
    if ([2, 3, 80, 183].includes(error.code)) throw review();
    throw unsupported;
  }
}

const workLockKey = (layout,workId) => path.resolve(layout.root) + '\0' + workId;
// The current tail settles when its owner leaves the critical section.
// Callers must still recheck before dispatch because another owner can queue.
export function workFileBarrier(layout,workId) {
  return locks.get(workLockKey(layout,workId));
}

export async function withWorkFiles(layout, workId, callback) {
  const key = workLockKey(layout,workId);
  const before = locks.get(key);
  const task = Promise.resolve(before)
    .catch(() => {})
    .then(callback);
  locks.set(key, task);
  try {
    return await task;
  } finally {
    if (locks.get(key) === task) locks.delete(key);
  }
}

function validHome(home) {
  if (
    !home ||
    !['collection', 'author'].includes(home.kind) ||
    typeof home.id !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(home.id)
  )
    throw unsafe();
  if (components(home.workFolder).length !== 1) throw unsafe();
  const parts = components(home.folder);
  if (parts.length !== 1 && !(home.kind === 'author' && parts.length === 2 && parts[0] === '作者作品'))
    throw unsafe();
  return home;
}

function authorFolder(id, name) {
  return '作者作品/' + safeName(name, 32) + '-' + createHash('sha256').update(id).digest('hex').slice(0, 10);
}
export function recordedAuthorFolder(db, id, name) {
  const source = db
    .prepare("SELECT json_extract(body,'$.folder') AS folder FROM read_sources WHERE source_id=?")
    .get('author:' + id);
  if (source?.folder) return source.folder;
  const prior = db
    .prepare(
      "SELECT json_extract(body,'$.home.folder') AS folder FROM archive_homes WHERE json_extract(body,'$.home.kind')='author' AND json_extract(body,'$.home.id')=? ORDER BY rowid LIMIT 1"
    )
    .get(id);
  return prior?.folder || authorFolder(id, name);
}

export function planDestination({
  work,
  source = { kind: 'total', id: '__all__' },
  existingHome,
  owners = new Map()
}) {
  if (existingHome?.kind === 'author') return validHome(existingHome);
  const author = source.kind === 'author';
  const folder =
    source.folder ||
    (author
      ? authorFolder(source.id, source.name ?? work.author?.nickname)
      : source.id === '__all__'
        ? '收藏'
        : source.name
          ? safeName(source.name, 52)
          : '收藏夹-' + source.id);
  const base = safeName(work.name, 52) + '-' + safeName(work.author?.nickname, 24);
  const occupied = (leaf) =>
    [...(owners.get(lower(portable(folder, leaf))) ?? [])].some((owner) => owner !== work.id);
  const workFolder = occupied(base) ? base + '-' + work.id : base;
  if (occupied(workFolder)) throw review();
  return validHome({ kind: author ? 'author' : 'collection', id: source.id, folder, workFolder });
}

const readRevision = singleRow('SELECT revision FROM archive_state WHERE work_id=?');
const readHome = singleRow('SELECT body FROM archive_homes WHERE work_id=?');

export function archiveRevision(store, workId) {
  return readRevision(store.db, workId)?.revision ?? 0;
}

function savedHome(store, workId) {
  const row = readHome(store.db, workId);
  return row ? JSON.parse(row.body) : null;
}
function saveHome(db, workId, value) {
  db.prepare('INSERT OR REPLACE INTO archive_homes VALUES(?,?)').run(workId, JSON.stringify(value));
}
// Old libraries may not yet have a folder field from directory discovery.
function collectionFolder(db, id, name) {
  const assigned = new Set(['收藏']);
  for (const row of db
    .prepare("SELECT source_id,name,body FROM read_sources WHERE source_id LIKE 'folder:%' ORDER BY rowid")
    .iterate()) {
    const folderId = row.source_id.slice(7);
    const label = safeName(row.name, 52);
    const folder =
      JSON.parse(row.body).folder ||
      (assigned.has(label.toLowerCase()) ? label + '-' + folderId.slice(-6) : label);
    if (folderId === id) return folder;
    assigned.add(folder.toLowerCase());
  }
  return name && safeName(name, 52);
}

function sourceFor(store, work, saved) {
  if (saved?.home.kind === 'author') {
    const row = store.db
      .prepare('SELECT name FROM read_sources WHERE source_id=?')
      .get('author:' + saved.home.id);
    return { ...saved.home, name: row?.name || saved.collectionName };
  }
  const ref = store.db
    .prepare(
      `SELECT m.source_id,s.name FROM source_members m LEFT JOIN read_sources s USING(source_id)
    WHERE work_id=? AND (s.source_id IS NULL OR (s.added=1 AND s.missing=0))
    ORDER BY CASE WHEN m.source_id LIKE 'folder:%' THEN 0 WHEN m.source_id='total' THEN 1 ELSE 2 END,CASE WHEN m.source_id LIKE 'author:%' THEN m.source_id END,m.rowid LIMIT 1`
    )
    .get(work.id);
  if (ref?.source_id.startsWith('folder:'))
    return {
      kind: 'collection',
      id: ref.source_id.slice(7),
      name: ref.name,
      folder: collectionFolder(store.db, ref.source_id.slice(7), ref.name)
    };
  if (saved?.home.kind === 'collection' && saved.home.id !== '__all__') {
    const key = 'folder:' + saved.home.id;
    const old = store.db.prepare('SELECT name,missing FROM read_sources WHERE source_id=?').get(key);
    const complete = store.db
      .prepare(
        "SELECT 1 FROM read_steps WHERE source_id=? AND mode='full' AND outcome='end' AND status IN ('complete','finalizing') LIMIT 1"
      )
      .get(key);
    if (old && (old.missing || !complete || ref?.source_id !== 'total'))
      return {
        kind: 'collection',
        id: saved.home.id,
        name: old.name,
        folder: collectionFolder(store.db, saved.home.id, old.name)
      };
  }
  if (!saved && ref?.source_id.startsWith('author:')) {
    const id = ref.source_id.slice(7);
    return {
      kind: 'author',
      id,
      name: ref.name,
      folder: recordedAuthorFolder(store.db, id, ref.name ?? work.author?.nickname)
    };
  }
  return { kind: 'total', id: '__all__', name: '收藏' };
}
const archiveOwnerIndexes = new WeakMap();
export const hasArchiveOwners=db=>archiveOwnerIndexes.has(db);

// Only the connection-local table keeps a copy. Never compare a truncated
// record. Recompute the path for up to 64 oversized rows or rebuild instead.
const ownerCopyBytes = 1024;
const ownerPathIndex = 'CREATE INDEX IF NOT EXISTS temp.archive_owner_by_path ON archive_owner_paths(path)';
const ownerRows = `SELECT rowid,work_id,archive_owner_key(body),
  CASE WHEN octet_length(body)<=${ownerCopyBytes} THEN body END FROM main.archive_homes`;
const ownerChange = `INSERT OR REPLACE INTO archive_owner_paths(rowid,work_id,path,prior)
  VALUES(NEW.rowid,NEW.work_id,archive_owner_key(NEW.body),
    CASE WHEN octet_length(NEW.body)<=${ownerCopyBytes} THEN NEW.body END)`;

// The prefix probe can only reject a partial build. A changed pass
// always requires the exact check against the whole live snapshot.
function matchingOwners(prefix) {
  const range = prefix ? 'WHERE rowid < :next' : '';
  const bound = prefix ? 'a.rowid < :next AND' : '';
  return `SELECT CASE WHEN
      (SELECT count(*) FROM temp.archive_owner_paths ${range})=(SELECT count(*) FROM main.archive_homes ${range})
      AND NOT EXISTS(SELECT 1 FROM temp.archive_owner_paths WHERE prior IS NULL LIMIT 1 OFFSET 64)
    THEN NOT EXISTS(SELECT 1 FROM main.archive_homes a NOT INDEXED LEFT JOIN temp.archive_owner_paths b
      ON b.rowid=a.rowid WHERE ${bound} (b.rowid IS NULL OR b.work_id IS NOT a.work_id
        OR CASE WHEN b.prior IS NULL THEN b.path IS NOT archive_owner_key(a.body)
                ELSE b.prior IS NOT a.body END))
    ELSE 0 END AS ok`;
}

function archiveOwnerIndex(db) {
  let index = archiveOwnerIndexes.get(db);
  if (index) return index;
  // Keep invalid ledger entries visible to allocation without making unrelated writes fail.
  db.function('archive_owner_key', (body) => {
    try {
      return lower(homePath(validHome(JSON.parse(body).home)));
    } catch {
      return null;
    }
  });
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS archive_owner_paths(work_id TEXT PRIMARY KEY, path TEXT, prior TEXT);
    CREATE TEMP TRIGGER IF NOT EXISTS archive_owner_insert AFTER INSERT ON main.archive_homes BEGIN
      ${ownerChange};
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS archive_owner_update AFTER UPDATE ON main.archive_homes BEGIN
      DELETE FROM archive_owner_paths WHERE work_id=OLD.work_id;
      ${ownerChange};
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS archive_owner_delete AFTER DELETE ON main.archive_homes BEGIN
      DELETE FROM archive_owner_paths WHERE work_id=OLD.work_id;
    END;
  `);
  index = {
    version: null,
    currentVersion: db.prepare('PRAGMA main.data_version'),
    // An unrelated writer can change data_version. Every row must have
    // the same owner and exact body (or a freshly validated path). The
    // ordinary lookup below also rejects invalid paths after a match.
    unchanged: db.prepare(matchingOwners(false)),
    lookup: db.prepare('SELECT work_id,path FROM temp.archive_owner_paths WHERE path IN (?,?) OR path IS NULL')
  };
  archiveOwnerIndexes.set(db, index);
  return index;
}

// The home allocation lock serializes lookups. Local edits continue to
// run the temporary triggers. After an external commit publish only
// a verified mapping or let ownerMap reload. Never yield in a transaction.
async function prepareOwnerPaths(db, index, version, guard) {
  const first = db.prepare('SELECT min(rowid) AS id FROM main.archive_homes');
  const next = db.prepare('SELECT rowid AS id FROM main.archive_homes WHERE rowid>=? ORDER BY rowid LIMIT 1 OFFSET ?');
  // The first unread row can be negative or outside the safe integer
  // range. Use it directly, without incrementing a 64-bit maximum.
  first.setReadBigInts(true);
  next.setReadBigInts(true);
  let start = first.get().id;
  let size = 1024;
  if (start === null || !next.get(start, size)) return;

  const insert = db.prepare(
    `INSERT OR REPLACE INTO temp.archive_owner_paths(rowid,work_id,path,prior)
      ${ownerRows} WHERE rowid>=? ORDER BY rowid LIMIT ?`
  );
  index.version = null;
  let copied = 0;
  let remaining;
  do {
    db.exec('SAVEPOINT rebuild_archive_owners');
    try {
      if (copied === 0) {
        // A live statement on this connection can prevent schema changes.
        // Keep the existing index in that case and maintain it as we write.
        try {
          db.exec('DROP INDEX IF EXISTS temp.archive_owner_by_path');
        } catch (error) {
          // SQLITE_LOCKED on DROP only. A rolled-back transaction must fail.
          if (error.code !== 'ERR_SQLITE_ERROR' || error.errcode !== 6 || !db.isTransaction) throw error;
        }
        db.exec('DELETE FROM temp.archive_owner_paths');
      }
      insert.run(start, size);
      start = next.get(start, size)?.id;
      db.exec('RELEASE rebuild_archive_owners');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO rebuild_archive_owners; RELEASE rebuild_archive_owners');
      throw error;
    }
    copied += size;
    await new Promise((resolve) => setImmediate(resolve));
    guard?.();
    if (db.isTransaction) return;
    if (start === undefined) break;
    // Only once. Reject a detected conflict now, and never let
    // continual external appends stretch the remaining pass.
    if (remaining !== undefined) {
      remaining -= size;
      if (remaining <= 0) return;
    } else if (index.currentVersion.get().data_version !== version) {
      // An early rebuild is cheaper than finishing and validating
      // a mostly empty map. Use the count only to cap work, never to
      // accept a result. Both checks still compare exact records.
      if (copied === size) return; // Never add a probe after just the first slice.
      remaining = db.prepare('SELECT count(*) AS n FROM main.archive_homes').get().n - copied;
      if (remaining > copied || remaining <= 0 || !db.prepare(matchingOwners(true)).get({ next: start }).ok) return;
    }
    size = 4096;
  } while (true);
  const latest = index.currentVersion.get().data_version;
  if (latest !== version && !index.unchanged.get().ok) return;
  db.exec(ownerPathIndex);
  index.version = latest;
}

function ownerMap(db, base, workId) {
  const key = lower(homePath(base));
  const suffix = lower(homePath(base) + '-' + workId);
  const owners = new Map();
  const add = (path, id) => {
    if (!owners.has(path)) owners.set(path, new Set());
    owners.get(path).add(id);
  };
  // A caller inside its own transaction can see a different snapshot, including uncommitted changes.
  if (db.isTransaction) {
    for (const row of db.prepare('SELECT work_id,body FROM archive_homes').iterate()) {
      const path = lower(homePath(validHome(JSON.parse(row.body).home)));
      if (path === key || path === suffix) add(path, row.work_id);
    }
    return owners;
  }
  const index = archiveOwnerIndex(db);
  const { data_version: version } = index.currentVersion.get();
  if (version !== index.version) {
    // Other connections do not run our TEMP triggers. Rebuild from a single committed snapshot.
    db.exec('SAVEPOINT rebuild_archive_owners');
    try {
      db.exec(`DELETE FROM temp.archive_owner_paths;
        INSERT INTO temp.archive_owner_paths(rowid,work_id,path,prior)
          ${ownerRows};
        ${ownerPathIndex};
        RELEASE rebuild_archive_owners`);
      index.version = version;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO rebuild_archive_owners; RELEASE rebuild_archive_owners');
      throw error;
    }
  }
  for (const row of index.lookup.all(key, suffix)) {
    if (row.path === null) throw unsafe();
    add(row.path, row.work_id);
  }
  return owners;
}
function collectionName(source) {
  return source.name || (source.id === '__all__' ? '收藏' : source.folder || '收藏夹-' + source.id);
}

async function chooseHome({ store, work, saved, layout, guard }) {
  const db = store.db;
  if (!db.isTransaction) {
    const index = archiveOwnerIndex(db);
    const version = index.currentVersion.get().data_version;
    if (version !== index.version) {
      if (index.version !== null && index.unchanged.get().ok) index.version = version;
      else await prepareOwnerPaths(db, index, version, guard);
    }
  }
  const source = sourceFor(store, work, saved);
  const existingHome = saved?.home;
  const base = planDestination({ work, source, existingHome });
  // Check data_version again even after a successful comparison. A
  // concurrent commit must not let a stale or partial table escape.
  const owners = ownerMap(db, base, work.id);
  let home = planDestination({ work, source, owners, existingHome });
  const media = (await roots(layout)).media.file;
  const parent = await directory(media, home.folder, { create: true, guard });
  const candidate = await status(path.join(parent.file, home.workFolder));
  if (candidate && homePath(home) !== (existingHome && homePath(existingHome))) {
    // A directory which isn't in our home ledger must never be adopted.
    owners.set(lower(homePath(home)), new Set(['external']));
    home = planDestination({ work, source, owners, existingHome });
    if (
      (!existingHome || homePath(home) !== homePath(existingHome)) &&
      (await status(path.join(parent.file, home.workFolder)))
    )
      throw review();
  }
  return { home, collectionName: collectionName(source), media };
}

export function assertWorkFiles(store, workId) {
  const work = store.work(workId);
  if (!work) throw problem('NAS_FILES_PROTECTED', '作品记录已不存在。');
  return work;
}

export async function ensureHome({ store, layout, workId,guard }) {
  guard?.();
  const work = assertWorkFiles(store, workId);
  const existing = savedHome(store, workId);
  if (existing) {
    const current = await directory(layout.media, homePath(validHome(existing.home)));
    if (!same(current.stat, existing.identity)) throw review();
    return existing;
  }
  // Filename allocation is shared by different works with the same title and author.
  return withWorkFiles(layout, '\0home-allocation', async () => {
    const { home, media, collectionName: name } = await chooseHome({ store, layout, work,guard });
    const file = path.join(media, ...components(homePath(home)));
    if (process.platform === 'win32' && file.length > 32760)
      throw problem('NAS_PATH_TOO_LONG', 'The archive path is too long for the portable download layout.');
    try {
      guard?.();
      await fs.mkdir(file, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') throw review();
      throw error;
    }
    const owned = await directory(media, homePath(home));
    await syncDirectory(path.dirname(file));
    const value = { home, identity: idOf(owned.stat), collectionName: name };
    store.withWrite((db) => {
      guard?.();
      assertWorkFiles(store, workId);
      saveHome(db, workId, value, store.nextRevision());
    });
    return value;
  });
}

function putCommit(db, commit, revision) {
  db.prepare(
    'INSERT INTO file_commits VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
      'stage=excluded.stage,body=excluded.body,revision=excluded.revision'
  ).run(commit.id, commit.workId, commit.resourceId, commit.stage, JSON.stringify(commit.body), revision);
  commit.revision = revision;
}

function updateCommit(store, commit, stage = commit.stage) {
  commit.stage = stage;
  store.withWrite((db) => putCommit(db, commit, store.nextRevision()));
}

function markCommitForReview(store, commit) {
  if (['registered', 'review'].includes(commit.stage)) return;
  store.withWrite((db) => {
    const current = store.fileCommit(commit.id, commit.workId);
    if (!current || current.stage !== commit.stage || current.revision !== commit.revision) return;
    commit.stage = 'review';
    putCommit(db, commit, store.nextRevision());
  });
}

async function commitDirectory(layout, commit) {
  const { staging } = await roots(layout);
  if (!tokenPattern.test(commit.id)) throw review();
  const result = await directory(staging.file, portable('commits', commit.id));
  if (!same(result.stat, commit.body.directory)) throw review();
  return result.file;
}

// Older writers linked an already tracked payload.part to a second name and then
// unlinked the first before recording the second. Only its original inode proves
// ownership; a copied file with identical bytes does not.
async function recoverLegacyStage(dir, commit, cleanupGuard) {
  if (commit.body.transfer || commit.body.kind === 'metadata') return;
  for (const [part, identity] of Object.entries(commit.body.files)) {
    if (!stageName.test(part) || !part.endsWith('.part')) continue;
    const name = part.slice(0, -5);
    if (commit.body.files[name]) continue;
    const from = path.join(dir, name),
      to = path.join(dir, part);
    const alias = await status(from),
      original = await status(to);
    if (!alias?.isFile() || !same(alias, identity)) continue;
    cleanupGuard?.();
    if (!original && alias.nlink === 1n) await moveExclusive(from, to);
    else if (original?.isFile() && same(original, identity) && original.nlink === 2n && alias.nlink === 2n)
      await fs.unlink(from);
    else continue;
    await syncDirectory(dir);
  }
}

function checkStageEntries(dir, commit) {
  return fs.readdir(dir).then(async (names) => {
    for (const name of names) {
      if (!stageName.test(name)) throw review();
      const stat = await status(path.join(dir, name));
      if (!stat?.isFile() || stat.nlink !== 1n || !same(stat, commit.body.files?.[name])) throw review();
    }
  });
}

export async function assertFileStage(stage, layout) {
  const dir = await commitDirectory(layout, stage.commit);
  if (dir !== stage.dir) throw review();
  await checkStageEntries(dir, stage.commit);
}

export async function openFileStage({
  store,
  layout,
  jobId,
  workId,
  key,
  kind,
  resourceIdentity,
  observationIdentity,
  urlHash,
  group,
  guard
}) {
  guard?.();
  const previous = store
    .pendingFileCommits(workId)
    .findLast(
      (entry) =>
        entry.stage === 'staged' &&
        entry.body.jobId === jobId &&
        entry.body.key === key &&
        entry.body.resourceIdentity === resourceIdentity &&
        entry.body.observationIdentity === observationIdentity &&
        (!entry.body.transfer || entry.body.transfer.urlHash === urlHash) &&
        entry.body.group === group &&
        (kind === 'metadata' || !Object.keys(entry.body.files).some((name) => !name.endsWith('.part')))
    );
  if (previous) {
    previous.body.observationIdentity = observationIdentity;
    const stage = { commit: previous, dir: await commitDirectory(layout, previous) };
    await recoverLegacyStage(stage.dir, previous);
    await assertFileStage(stage, layout);
    return stage;
  }

  const id = randomUUID();
  const commit = {
    id,
    workId,
    resourceId: kind === 'metadata' ? workId + ':metadata' : workId + ':' + key,
    stage: 'allocating',
    body: { key, kind, jobId, resourceIdentity, observationIdentity, group, files: {} }
  };
  updateCommit(store, commit);
  const { staging } = await roots(layout);
  const parent = await directory(staging.file, 'commits', { create: true, guard });
  const dir = path.join(parent.file, id);
  guard?.();
  await fs.mkdir(dir, { mode: 0o700 });
  const stat = (await directory(parent.file, id)).stat;
  await syncDirectory(parent.file);
  commit.body.directory = idOf(stat);
  updateCommit(store, commit, 'staged');
  return { commit, dir };
}

// Verify the opened handle before allowing a truncate, even on a fresh non-Range response.
export async function openStagedPartial(stage, file, layout) {
  await assertFileStage(stage, layout);
  const name = path.basename(file);
  if (path.dirname(file) !== stage.dir || !stageName.test(name) || !name.endsWith('.part')) throw review();
  const stat = await status(file),
    owned = stage.commit.body.files[name];
  if (stat && (!stat.isFile() || stat.nlink !== 1n || !same(stat, owned))) throw review();
  const handle = await fs.open(file, stat ? constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) : 'wx+', 0o600);
  try {
    const opened = await handle.stat({ bigint: true }),
      named = await status(file);
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      !same(named, idOf(opened)) ||
      (stat && !same(opened, owned))
    )
      throw review();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export function trackStagedFile(store, { commit, dir }, file, opened) {
  const name = path.basename(file);
  if (path.dirname(file) !== dir || !stageName.test(name)) throw review();
  const stat = lstatSync(file, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    Number(stat.dev) !== Number(opened.dev) ||
    Number(stat.ino) !== Number(opened.ino)
  )
    throw review();
  if (!same(stat, commit.body.files[name])) {
    commit.body.files[name] = idOf(stat);
    updateCommit(store, commit);
  }
}

export async function sealTransfer({ store, layout, stage, result, urlHash, guard }) {
  await assertFileStage(stage, layout);
  const { file, size, sha256, extension } = result,
    name = path.basename(file),
    stat = await status(file);
  if (
    path.dirname(file) !== stage.dir ||
    name !== 'payload' + extension + '.part' ||
    !stageName.test(name) ||
    !stat?.isFile() ||
    stat.nlink !== 1n ||
    !same(stat, stage.commit.body.files[name]) ||
    Number(stat.size) !== size
  )
    throw review();
  guard();
  const transfer = {
    name,
    size,
    sha256,
    extension,
    urlHash,
    identity: idOf(stat),
    mtimeNs: String(stat.mtimeNs)
  };
  stage.commit.body.transfer = transfer;
  delete stage.commit.body.checkpoint;
  updateCommit(store, stage.commit);
  store.fileHook('afterStagedDigest', { workId: stage.commit.workId, file });
}
export async function stagedTransfer(stage, urlHash, signal) {
  const proof = stage.commit.body.transfer;
  if (!proof) return null;
  if (!stageName.test(proof.name) || proof.name !== 'payload' + proof.extension + '.part') throw review();
  if (proof.urlHash !== urlHash) return null;
  const file = path.join(stage.dir, proof.name);
  await assertDigest({ file, stat: await status(file) }, proof, 1, signal);
  return { file, size: proof.size, sha256: proof.sha256, extension: proof.extension };
}
export function discardInvalidTransfer(store, stage) {
  if (stage.commit.body.transfer) updateCommit(store, stage.commit, 'rejected');
}
export function stageCheckpoints(store, { commit }) {
  return {
    get: () => commit.body.checkpoint,
    set(_key, value) {
      commit.body.checkpoint = value;
      updateCommit(store, commit);
    },
    delete() {
      if (commit.body.checkpoint) {
        delete commit.body.checkpoint;
        updateCommit(store, commit);
      }
    }
  };
}

async function digestFile(file, expected, limitLinks, signal) {
  signal?.throwIfAborted();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const first = await handle.stat({ bigint: true });
    if (!first.isFile() || first.nlink > BigInt(limitLinks) || !same(first, expected)) throw review();
    const hash = createHash('sha256');
    let remaining = Number(first.size), whole;
    const chunk = Buffer.allocUnsafe(Math.min(remaining, 512 * 1024));
    while (remaining > 0) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, remaining), null);
      if (!bytesRead) throw review();
      hash.update(chunk.subarray(0, bytesRead));
      // Only retain the existing buffer if one read filled it with the whole file.
      if (bytesRead === Number(first.size)) whole = chunk;
      remaining -= bytesRead;
    }
    signal?.throwIfAborted();
    const last = await handle.stat({ bigint: true });
    const named = await status(file);
    if (
      !same(named, expected) ||
      first.size !== last.size ||
      first.ctimeNs !== last.ctimeNs || first.ctimeNs !== named.ctimeNs ||
      first.mtimeNs !== last.mtimeNs ||
      first.size !== named.size ||
      first.mtimeNs !== named.mtimeNs
    )
      throw review();
    return { size: Number(first.size), sha256: hash.digest('hex'),changeNs:String(last.ctimeNs), whole };
  } finally {
    await handle.close();
  }
}

async function assertDigest({ file, stat }, spec, links = 1, signal, onVerified) {
  if (!stat || !same(stat, spec.identity)) throw review();
  if (Number(stat.size) !== spec.size || (spec.mtimeNs && String(stat.mtimeNs) !== spec.mtimeNs))
    throw review();
  const actual = await digestFile(file, spec.identity, links, signal);
  if (actual.sha256 !== spec.sha256 || actual.size !== spec.size) throw review();
  if (actual.whole) onVerified?.(actual.whole);
  return actual.changeNs;
}

async function chooseFilename(dir, filename, kind) {
  const extension = path.extname(filename);
  const base = filename.slice(0, -extension.length);
  const extensions = kind === 'image' ? photoExtensions : [extension];
  // Match the current app's common basename for all supported extensions.
  const occupied = new Set((await fs.readdir(dir)).map(lower));
  for (let number = 0; number < 1000; number++) {
    const name = base + (number ? '-补存' + (number === 1 ? '' : '-' + number) : '');
    if (extensions.every((ext) => !occupied.has(lower(name + ext)))) return name + extension;
  }
  throw review();
}

export async function verifyAndPlace({
  store,
  layout,
  stage,
  transferred,
  mime,
  filename,
  home,
  previous,
  signal,
  guard,
  dimensions,
  onRegistered
}) {
  signal?.throwIfAborted();
  const { commit, dir } = stage;
  assertWorkFiles(store, commit.workId);
  const { file, sha256, size } = transferred;
  const name = path.basename(file);
  const stat = await status(file);
  if (
    path.dirname(file) !== dir ||
    !stageName.test(name) ||
    !stat?.isFile() ||
    stat.nlink !== 1n ||
    !same(stat, commit.body.files[name])
  )
    throw review();
  const { media } = await roots(layout);
  const workDirectory = await directory(media.file, homePath(home.home));
  if (!same(workDirectory.stat, home.identity)) throw review();
  if (previous?.missing) {
    const old = path.posix.basename(previous.relative);
    if (
      path.extname(old) !== path.extname(filename) ||
      path.posix.dirname(previous.relative) !== homePath(home.home)
    )
      throw review();
    filename = old;
  } else if (commit.body.kind !== 'metadata')
    filename = await chooseFilename(workDirectory.file, filename, commit.body.kind);
  const relative = portable(homePath(home.home), filename);
  const destination = await fileAt(media.file, relative);
  if (!same(destination.parent.stat, home.identity)) throw review();
  if (destination.stat && (!previous || previous.missing)) throw review();
  const details = {
    stagedName: name,
    relative,
    identity: idOf(stat),
    mtimeNs: String(stat.mtimeNs),
    size,
    sha256,
    mime,
    homeIdentity: home.identity,
    previous,
    dimensions
  };
  await assertDigest({ file, stat }, details, 1, signal);
  signal?.throwIfAborted();
  guard?.();
  Object.assign(commit.body, details);
  updateCommit(store, commit, 'verified');
  return placeVerified({ store, layout, commit, guard, signal, onRegistered });
}

function registerFile(store, commit, hdGuard, authorize) {
  const { workId, resourceId, body } = commit;
  return store.withWrite((db) => {
    authorize(db);
    assertWorkFiles(store, workId);
    hdGuard?.();
    const previous = store.resources(workId).find((asset) => asset.key === body.key);
    if (
      previous
        ? previous.id !== resourceId
        : db.prepare('SELECT 1 FROM media_files WHERE id=?').get(resourceId)
    )
      throw review();
    if (
      Boolean(previous) !== Boolean(body.previous) ||
      (previous &&
        (previous.relative_path !== body.previous.relative ||
          previous.sha256 !== body.previous.sha256 ||
          previous.revision !== body.previous.revision ||
          (body.kind !== 'metadata' && !body.previous.missing && !body.previous.superseded)))
    )
      throw review();
    const revision = store.nextRevision();
    db.prepare(
      `INSERT INTO media_files VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      relative_path=excluded.relative_path,size=excluded.size,sha256=excluded.sha256`
    ).run(resourceId, workId, body.relative, body.size, body.sha256);
    db.prepare('INSERT OR REPLACE INTO archive_assets VALUES(?,?,?,?,?)').run(
      resourceId,
      body.key,
      body.kind,
      body.mime,
      revision
    );
    commit.stage = 'registered';
    if (body.exchange || body.previous?.superseded) body.discardPrevious = true;
    putCommit(db, commit, revision);
    return { id: commit.id, workId, stage: commit.stage };
  });
}

async function restoreMissingMetadata({ dir, destination, displaced, previous }) {
  if (await status(destination.file)) throw review();
  await assertDigest({ file: displaced, stat: await status(displaced) }, previous);
  await moveExclusive(displaced, destination.file);
  await syncDirectory(dir);
  await syncDirectory(destination.parent.file);
  destination.stat = await status(destination.file);
  await assertDigest(destination, previous);
}

async function placeMetadataReplacement({ store, commit, dir, destination, staged, recoverOnly, guard, onRegistered }) {
  const { body } = commit;
  if (body.kind !== 'metadata') throw review();
  const windows = process.platform === 'win32';
  const mode = windows ? 'windows-replace' : 'linux-exchange';
  if (body.exchange && body.exchange !== mode) throw review();
  const displaced = windows ? path.join(dir, metadataEscrow) : staged.file;
  try {
    if (!same(destination.stat, body.identity)) {
      if (commit.stage === 'placed') throw review();
      const backup = windows && (await status(displaced));
      if (backup && !destination.stat && commit.stage === 'swapping') {
        // ReplaceFileW can report a native partial failure after creating its backup.
        await restoreMissingMetadata({ dir, destination, displaced, previous: body.previous });
        throw review();
      }
      if (backup) throw review();
      await assertDigest(destination, body.previous);
      await assertDigest(staged, body);
      if (recoverOnly) return null;
      store.fileHook('beforeMetadataExchange', { file: destination.file, displaced });
      if (windows && (await status(displaced))) throw review();
      guard?.();
      body.exchange = mode;
      if (commit.stage !== 'swapping') updateCommit(store, commit, 'swapping');
      try {
        await exchangeMetadata(staged.file, destination.file, displaced);
      } catch (error) {
        if (windows && !(await status(destination.file)) && (await status(displaced))) {
          await restoreMissingMetadata({ dir, destination, displaced, previous: body.previous });
          throw review();
        }
        throw error;
      }
      await syncDirectory(dir);
      await syncDirectory(destination.parent.file);
      store.fileHook('afterMetadataExchange', { file: destination.file, displaced });
    }
    if (!body.exchange || !['swapping', 'placed'].includes(commit.stage)) throw review();
    await assertDigest({ file: displaced, stat: await status(displaced) }, body.previous);
    return await settlePlacement({ store, commit, destination, dir, onRegistered });
  } catch (error) {
    if (error.code === 'NAS_FILE_REVIEW') markCommitForReview(store, commit);
    throw error;
  }
}

// A scoped offline repair may settle one already published JSON. It must
// never create a link, initiate an exchange or recover another resource.
export async function registerLinkedMetadata({ store, workId, commit, guard, afterRegistration }) {
  const { body } = commit;
  const home = savedHome(store, workId);
  const exchanged = !!body.exchange;
  const retiring = commit.stage === 'registered';
  if (!home || commit.workId !== workId || commit.resourceId !== workId + ':metadata' ||
      (retiring ? !exchanged || body.recoveredExchange !== true || body.discardPrevious !== true :
       ![exchanged ? 'swapping' : 'verified','placed'].includes(commit.stage) || body.discardPrevious) ||
      body.kind !== 'metadata' || body.key !== 'metadata' || body.hdInputs ||
      body.stagedName !== 'payload.json' || body.mime !== 'application/json' ||
      body.resourceIdentity !== body.sha256 || body.relative !== portable(homePath(home.home), metadataName) ||
      !Number.isSafeInteger(body.archiveRevision) || body.archiveRevision < 0 ||
      body.archiveRevision > archiveRevision(store, workId)) throw review();
  const dir = await commitDirectory(store.layout, commit);
  const staged = { file: path.join(dir, body.stagedName) };
  const destination = await fileAt(store.layout.media, body.relative);
  if (!same(destination.parent.stat, home.identity) || !same(destination.parent.stat, body.homeIdentity) ||
      !same(destination.stat, body.identity) || !same(destination.stat, body.files?.[body.stagedName])) throw review();
  const names = await fs.readdir(dir);
  if (!exchanged) {
    if (body.previous !== null || readResource(store.db, workId, 'metadata') ||
        names.some(name => name !== body.stagedName)) throw review();
    return settlePlacement({ store, commit, destination, dir, staged, localGuard: guard });
  }

  // Windows puts the old file in escrow. Linux leaves it at the staged
  // name. Only the exact post-exchange pair can resume this download.
  const windows = process.platform === 'win32';
  const oldName = windows ? metadataEscrow : body.stagedName;
  if (body.exchange !== (windows ? 'windows-replace' : 'linux-exchange') ||
      names.some(name => name !== oldName) || !body.previous || body.previous.missing ||
      body.previous.superseded || body.previous.relative !== body.relative) throw review();
  let version;
  if (!retiring) {
    const old = path.join(dir, oldName);
    const oldChange = await assertDigest({file:old,stat:await status(old)}, body.previous);
    await syncDirectory(dir);
    // Only this bounded recovery can leave a disposal for a fresh inspection.
    body.recoveredExchange = true;
    version = await settlePlacement({ store, commit, destination, dir, localGuard(db) {
      guard(db);
      assertSingleFile(old, body.previous, oldChange);
    }});
  }
  // Finish only the original download's discardPrevious obligation. Its
  // registration changed the work version, so use the version it produced.
  const registered = JSON.stringify(commit.body);
  await discardPrevious(store, store.layout, commit, () => {
    if (retiring) guard(store.db);
    else afterRegistration(store.db, version);
    const [current, other] = store.cleanupFileCommits(workId);
    if (other || current?.id !== commit.id || current.stage !== 'registered' ||
        current.resourceId !== commit.resourceId || current.revision !== commit.revision ||
        JSON.stringify(current.body) !== registered)
      throw problem('NAS_ARCHIVE_STALE','原任务的归档登记已变化，请重新检查。');
  }, retiring ? 'resume' : 'registered');
}

function assertSingleFile(file, expected, changeNs) {
  const stat = lstatSync(file, {bigint:true, throwIfNoEntry:false});
  if (!same(stat, expected.identity) || stat.nlink !== 1n || String(stat.ctimeNs) !== changeNs) throw review();
}

async function settlePlacement({ store, commit, destination, dir, staged, hdGuard, onRegistered, localGuard }) {
  const { body } = commit;
  const authorize = localGuard ?? (db => store.assertDownloadSource?.(db,commit.workId,body.jobId));
  authorize(store.db);
  destination.stat = await status(destination.file);
  const stagingAlias = staged && (await status(staged.file));
  if (destination.stat?.nlink === 2n && (!same(stagingAlias, body.identity) || stagingAlias.nlink !== 2n))
    throw review();
  if (stagingAlias && !same(stagingAlias, body.identity)) throw review();
  let changeNs = await assertDigest(destination, body, stagingAlias ? 2 : 1);
  await syncDirectory(destination.parent.file);
  if (stagingAlias) {
    await retry(async () => {
      if (localGuard) {
        store.fileHook('beforeStagingUnlink', {workId:commit.workId, file:destination.file});
        authorize(store.db);
        // Either name could have been replaced while the directory was syncing.
        // Never remove a sole remaining link or an unrelated staging file.
        for (const file of [destination.file, staged.file]) {
          const stat = lstatSync(file, { bigint:true, throwIfNoEntry:false });
          if (!same(stat, body.identity) || stat.nlink !== 2n || String(stat.ctimeNs) !== changeNs) throw review();
        }
      } else {
        const stat = await status(staged.file);
        if (!same(stat, body.identity) || stat.nlink !== 2n) throw review();
        authorize(store.db);
      }
      await fs.unlink(staged.file);
    });
    await syncDirectory(dir);
    store.fileHook('afterStagingUnlink', { workId: commit.workId, file: destination.file });
    changeNs = await assertDigest({file:destination.file,stat:await status(destination.file)},body);
  }
  const final = await status(destination.file);
  if (!same(final, body.identity) || final.nlink !== 1n || String(final.mtimeNs) !== body.mtimeNs)
    throw review();
  if(String(final.ctimeNs)!==changeNs)throw review();
  body.registeredChangeNs = changeNs;
  // Keep the exact inspected journal on failure. No new file was published
  // during recovery. The final guard runs inside the registration write.
  if (localGuard) return store.withWrite(db => {
    registerFile(store, commit, undefined, localGuard);
    if (body.exchange)
      return db.prepare('SELECT revision FROM download_work_versions WHERE work_id=?').get(commit.workId).revision;
  });
  // The file and both directories are durable. Commit placement and catalogue registration together.
  // If the catalogue write fails, retain just the placement proof for the existing recovery path.
  let registrationError;
  const result = store.withWrite(db => {
    commit.stage = 'placed';
    putCommit(db, commit, store.nextRevision());
    db.exec('SAVEPOINT register_placed_file');
    try {
      const registered = registerFile(store, commit, hdGuard, authorize);
      onRegistered?.();
      db.exec('RELEASE register_placed_file');
      return registered;
    } catch (error) {
      if (!db.isTransaction) throw error;
      db.exec('ROLLBACK TO register_placed_file; RELEASE register_placed_file');
      Object.assign(commit, store.fileCommit(commit.id, commit.workId));
      registrationError = error;
    }
  });
  if (registrationError) throw registrationError;
  return result;
}

const withheldName = 'withheld-hd';

// A derived image is publishable only while both its source observation and the
// physical inputs used by the matcher are current. Ordinary transfers retain
// their existing recovery rules for bytes already put in place.
async function hdPublicationGuard({ store, layout, commit, guard, signal }) {
  const verified = [];
  const check = () => {
    guard?.();
    if (!store.hdCommitCurrent?.(commit)) throw problem('NAS_MEDIA_SET_REVIEW', '归档媒体来源已变更。');
    for (const { asset, ctimeNs } of verified) {
      const current = lstatSync(asset.file, { bigint: true, throwIfNoEntry: false });
      if (!current || current.ctimeNs !== ctimeNs) throw review();
      assertResourceCurrent({ store, resource: asset, stat: current });
    }
  };
  check();
  for (const [key, sha256] of Object.entries(commit.body.hdInputs)) {
    const asset = await resolveResource({ store, layout, workId: commit.workId, key, signal });
    if (!asset || asset.sha256 !== sha256) throw review();
    const stat = await status(asset.file);
    if (!stat) throw missing();
    assertResourceCurrent({ store, resource: asset, stat });
    await assertDigest({ file: asset.file, stat }, asset, 1, signal);
    verified.push({ asset, ctimeNs: stat.ctimeNs });
    check();
  }
  return check;
}

async function withholdHD({ store, layout, commit, cleanupGuard }) {
  const { body } = commit;
  if (!body.hdInputs || body.key !== 'cover-hd' || !stageName.test(body.stagedName)) throw review();
  if (commit.stage !== 'hd-withdrawing') updateCommit(store, commit, 'hd-withdrawing');
  const dir = await commitDirectory(layout, commit);
  const staged = path.join(dir, body.stagedName),
    withheld = path.join(dir, withheldName);
  const parts = components(body.relative);
  const leaf = parts.pop();
  const parent = await directory(layout.media, parts.join('/'));
  if (!same(parent.stat, body.homeIdentity)) throw review();
  const formal = path.join(parent.file, leaf);
  const formalStat = await status(formal),
    stagedStat = await status(staged);
  let quarantine = await status(withheld);
  if (!quarantine && formalStat?.isFile() && same(formalStat, body.identity)) {
    const alias = stagedStat?.isFile() && same(stagedStat, body.identity);
    if (formalStat.nlink !== BigInt(alias ? 2 : 1)) throw review();
    await assertDigest({ file: formal, stat: formalStat }, body, alias ? 2 : 1);
    if (!same(await status(formal), body.identity) || !same(await status(parent.file), body.homeIdentity))
      throw review();
    // An old journal may contain an unrelated file in staging. Only attempt
    // automatic return for a move armed while its recovery name was vacant.
    cleanupGuard?.();
    body.hdWithdrawalArmed = true;
    updateCommit(store, commit);
    store.fileHook('beforeHDWithdrawal', { file: formal });
    cleanupGuard?.();
    await moveExclusive(formal, withheld);
    store.fileHook('afterHDWithdrawal', { file: formal });
    await syncDirectory(parent.file);
    await syncDirectory(dir);
    quarantine = await status(withheld);
  }
  if (quarantine && !same(quarantine, body.identity)) {
    const location = portable('.cangxia-staging', 'commits', commit.id, withheldName);
    const retained = problem('NAS_FILE_REVIEW', `请核对外部文件。保留位置为媒体目录下的 ${location}。`);
    if (!body.hdWithdrawalArmed || !same(await status(parent.file), body.homeIdentity)) throw retained;
    // The source name was replaced after validation. Returning by exclusive
    // rename leaves both entries intact if another writer now owns that name.
    try {
      await moveExclusive(withheld, formal);
    } catch {
      throw retained;
    }
    quarantine = null;
  }
  // A prior process may have returned the foreign entry and exited before
  // syncing its directories. Make that rename durable before closing the journal.
  if (!quarantine && body.hdWithdrawalArmed) {
    await syncDirectory(parent.file);
    await syncDirectory(dir);
  }
  if (quarantine) {
    if (!quarantine.isFile()) throw review();
    const alias = await status(staged);
    const linked = alias?.isFile() && same(alias, body.identity);
    if (quarantine.nlink !== BigInt(linked ? 2 : 1)) throw review();
    await assertDigest({ file: withheld, stat: quarantine }, body, linked ? 2 : 1);
    if (linked) {
      if (!same(await status(staged), body.identity)) throw review();
      await fs.unlink(staged);
      await syncDirectory(dir);
    }
  }
  updateCommit(store, commit, 'hd-withheld');
}

async function placeVerified(options) {
  const { store, layout, commit } = options;
  if (!commit.body.hdInputs) return placeBytes(options);
  if (options.recoverOnly || commit.stage === 'hd-withdrawing') {
    await withholdHD(options);
    return null;
  }
  try {
    const guard = await hdPublicationGuard(options);
    return await placeBytes({ ...options, guard });
  } catch (error) {
    if (
      [
        'NAS_FILE_REVIEW',
        'NAS_FILE_PATH',
        'NAS_FILE_MISSING',
        'NAS_MEDIA_SET_REVIEW',
        'NAS_DOWNLOAD_STOP',
        'NAS_FILE_RECOVERY_PAUSED',
        'LOGIN_REQUIRED'
      ].includes(error.code)
    ) {
      await withholdHD({ store, layout, commit });
    }
    throw error;
  }
}

async function placeBytes({ store, layout, commit, recoverOnly = false, guard, onRegistered }) {
  assertWorkFiles(store, commit.workId);
  const { body } = commit;
  const dir = await commitDirectory(layout, commit);
  if (
    !stageName.test(body.stagedName) ||
    (body.stagedName.endsWith('.part') &&
      (body.transfer?.name !== body.stagedName ||
        body.transfer.sha256 !== body.sha256 ||
        body.transfer.size !== body.size))
  )
    throw review();
  const staged = { file: path.join(dir, body.stagedName) };
  staged.stat = await status(staged.file);
  const { media } = await roots(layout);
  const destination = await fileAt(media.file, body.relative);
  if (!same(destination.parent.stat, body.homeIdentity)) throw review();
  if (body.previous && !body.previous.missing && !body.previous.superseded) {
    return placeMetadataReplacement({ store, commit, dir, destination, staged, recoverOnly, guard, onRegistered });
  }
  if (!same(destination.stat, body.identity)) {
    if (commit.stage === 'placed' || destination.stat) throw review();
    if (recoverOnly) return null;
    await assertDigest(staged, body);
    store.fileHook('beforeFormalPlacement', { workId: commit.workId, file: destination.file });
    guard?.();
    try {
      await fs.link(staged.file, destination.file);
    } catch (error) {
      if (error.code === 'EEXIST') throw review();
      throw error;
    }
    store.fileHook('afterFilePlacement', {
      workId: commit.workId,
      kind: body.kind,
      file: destination.file,
      staged: staged.file
    });
  }
  return settlePlacement({
    store,
    commit,
    destination,
    dir,
    staged,
    onRegistered,
    hdGuard: body.hdInputs ? guard : undefined
  });
}

const readProof = singleRow(`SELECT body FROM file_commits WHERE work_id=? AND resource_id=?
  AND stage='registered' AND json_extract(body,'$.sha256')=? AND json_extract(body,'$.size')=?
  ORDER BY revision DESC LIMIT 1`);
const readPermit = singleRow('SELECT 1 FROM works WHERE id=?');
const readRegistration = singleRow("SELECT * FROM archive_resources WHERE id=? AND work_id=? AND key=? AND state='complete'");
const readResource = singleRow("SELECT * FROM archive_resources WHERE work_id=? AND key=? AND state='complete' ORDER BY id LIMIT 1");

export function registeredAssetProof(db, workId, asset) {
  const row = readProof(db, workId, asset.id, asset.sha256, asset.size);
  return row && JSON.parse(row.body);
}

function permitsResource(store, workId) {
  return !!readPermit(store.db, workId);
}

function assertResourceRegistration(store, resource) {
  const row = readRegistration(store.db, resource.id, resource.work_id, resource.key);
  if (
    !row ||
    ['id', 'revision', 'relative_path', 'size', 'sha256', 'mime', 'kind'].some(
      (key) => row[key] !== resource[key]
    )
  )
    throw review();
}

// Call after opening, using the stat of the actual handle that will be streamed.
// The registry and scope checks can also be repeated synchronously during reads.
export function assertResourceCurrent({ store, resource, stat }) {
  if (!permitsResource(store, resource.work_id)) {
    throw problem('NAS_FILES_PROTECTED', 'The work or its media scope is unavailable.');
  }
  assertResourceRegistration(store, resource);
  if (
    stat !== undefined &&
    (!stat.isFile() ||
      stat.nlink !== 1n ||
      !same(stat, resource.identity) ||
      stat.size !== BigInt(resource.size) ||
      String(stat.mtimeNs) !== resource.mtimeNs)
  )
    throw review();
}

export async function resolveResource(options) {
  const { store, workId, key } = options;
  const row = readResource(store.db, workId, key);
  if (!row) return null;
  return resolveRegisteredResource(options, row, registeredAssetProof(store.db, workId, row));
}

async function resolveRegisteredResource({ store, layout, workId, verify, allowMissing, signal, onMetadata, onStampChange }, row, proof) {
  if (!permitsResource(store, workId)) return null;
  if (!proof) throw review();
  // Refresh the store pins for every asset. Never reuse the work directory
  // or leaf identity, even for two assets in the same album.
  const media = layout.checkedMediaRoot?.() ?? (await roots(layout)).media.file;
  const located = await fileAt(media, row.relative_path);
  if (!permitsResource(store, workId)) return null;
  const home = savedHome(store, workId);
  if (!home || !same(located.parent.stat, home.identity)) throw review();
  const asset = {
    ...row,
    file: located.file,
    identity: proof.identity,
    mtimeNs: proof.mtimeNs,
    registeredChangeNs: proof.registeredChangeNs,
    resourceIdentity: proof.resourceIdentity,
    legacyObservation:proof.legacyObservation,
    observationIdentity: proof.observationIdentity,
    ...proof.dimensions
  };
  if (!located.stat) {
    if (allowMissing) {
      assertResourceRegistration(store, asset);
      return { ...asset, missing: true };
    }
    assertResourceRegistration(store, asset);
    throw registeredConflict(missing(), proof.identity);
  }
  if (
    !same(located.stat, proof.identity) ||
    located.stat.nlink !== 1n ||
    Number(located.stat.size) !== row.size ||
    String(located.stat.mtimeNs) !== proof.mtimeNs
  ) {
    assertResourceRegistration(store, asset);
    throw registeredConflict(review(), proof.identity);
  }
  // A quick collection read may reuse the digest taken after final placement.
  // Path, parent, inode, link count, size and mtime have already been checked above.
  const unchanged = verify === 'if-changed' && located.stat.ctimeNs > 0n &&
    proof.registeredChangeNs === String(located.stat.ctimeNs);
  let verifiedStamp;
  if (verify && !unchanged) {
    store.fileHook('beforeResourceVerify', asset);
    verifiedStamp = await assertDigest(located, proof, 1, signal, row.kind === 'metadata' ? onMetadata : undefined);
  }
  signal?.throwIfAborted();
  if (!permitsResource(store, workId)) return null;
  assertResourceRegistration(store, asset);
  // Only an explicit full inventory collects these. A quick read, GET or
  // legacy registration cannot authorize a new media version.
  if (onStampChange && verify === true && row.kind !== 'metadata' && proof.registeredChangeNs) {
    if (verifiedStamp !== String(located.stat.ctimeNs)) throw review();
    if (verifiedStamp !== proof.registeredChangeNs) {
      if (typeof proof.registeredChangeNs !== 'string' || !/^[1-9]\d*$/.test(proof.registeredChangeNs) || located.stat.ctimeNs <= 0n) throw review();
      onStampChange({asset, verifiedStamp, homeIdentity:home.identity});
    }
  }
  return asset;
}

// Untyped registrations have a path, length and digest, but no persisted inode.
const retainedProofs = new WeakMap();
export async function openRetainedPlayback({store, layout, row, version, signal, verifyFormat}) {
  const {media} = await roots(layout);
  if (components(row.relative_path).some(part => part.startsWith('.'))) throw unsafe();
  const locate = () => fileAt(media.file, row.relative_path);
  const located = await locate();
  if (!located.stat || located.stat.nlink !== 1n || located.stat.size !== BigInt(row.size)) throw review();
  const identity = idOf(located.stat);
  const changeNs = located.stat.ctimeNs;
  const handle = await fs.open(located.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const guard = async () => {
    signal.throwIfAborted();
    layout.assertCurrent();
    const [opened, named] = await Promise.all([handle.stat({bigint:true}), locate()]);
    for (const stat of [opened, named.stat]) {
      if (!same(stat, identity) || stat.nlink !== 1n || stat.ctimeNs !== changeNs || stat.size !== BigInt(row.size))
        throw review();
    }
  };
  try {
    await guard();
    let proofs = retainedProofs.get(store);
    if (!proofs) {
      proofs = new Map();
      retainedProofs.set(store, proofs);
    }
    const prior = proofs.get(row.id);
    if (prior?.version === version) {
      if (!same(located.stat, prior.identity) || prior.changeNs !== changeNs) throw review();
      await prior.verified;
    } else {
      const verified = (async () => {
        store.fileHook('beforeResourceVerify', row);
        await assertDigest(located, {...row, identity}, 1, signal);
        await verifyFormat(handle);
        await guard();
      })();
      const proof = {version, identity, changeNs, verified};
      proofs.set(row.id, proof);
      try {
        await verified;
      } catch (error) {
        if (proofs.get(row.id) === proof) proofs.delete(row.id);
        throw error;
      }
    }
    return {handle, guard};
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Version 10-12 registration records predate the change-time stamp. Before serving one,
// verify its registered digest once and bind that result to this immutable resource version.
const verifiedLegacy = new WeakMap();
export async function playbackChangeStamp(store,resource,signal) {
  if(resource.registeredChangeNs)return resource.registeredChangeNs;
  let stamps=verifiedLegacy.get(store);
  if(!stamps){stamps=new Map();verifiedLegacy.set(store,stamps);}
  const key=JSON.stringify([resource.id,resource.revision,resource.sha256,resource.identity]);
  let promise=stamps.get(key);
  if(!promise){
    store.fileHook('beforeResourceVerify',resource);
    promise=(async()=>assertDigest({file:resource.file,stat:await status(resource.file)},resource,1,signal))();
    stamps.set(key,promise);
    promise.catch(()=>stamps.delete(key));
  }
  return promise;
}

// Cleanup errors cross the desktop/diagnostic boundary. Do not persist paths,
// native error text or names found in a staging directory.
const cleanupReasons = {
  directory: '暂存目录身份尚未确认，已保留现场。',
  scan: '暂存目录读取未完成，可稍后重试。',
  verify: '暂存文件身份核对未完成，已保留现场。',
  unlink: '暂存文件清理未完成，请检查占用和权限后重试。',
  unowned: '暂存目录仍有未确认归属的文件，已保留，请核对后重试。',
  confirm: '清理后的目录复查未完成，请核对暂存目录后重试。',
  previous: '旧版本文件清理未完成，已保留登记依据。'
};

export function cleanupReason(step) {
  if (typeof step !== 'string' || !Object.hasOwn(cleanupReasons, step)) return null;
  return {code:'CLEANUP_PENDING', cleanupStep:step, message:cleanupReasons[step]};
}

async function discardPrevious(store, layout, commit, checkOwner, scoped = false) {
  const { body, workId } = commit;
  const current = await resolveResource({ store, layout, workId, key: body.key, verify: true });
  if (!current || current.sha256 !== body.sha256) throw review();
  let old;
  if (body.previous.superseded) old = await fileAt(layout.media, body.previous.relative);
  else {
    const dir = await commitDirectory(layout, commit),
      file = path.join(dir, body.exchange === 'windows-replace' ? metadataEscrow : body.stagedName);
    old = { file, stat: await status(file) };
  }
  if (scoped && !old.stat && scoped !== 'resume') throw review();
  if (old.stat) {
    const change = await assertDigest(old, body.previous);
    if (scoped) {
      store.fileHook('beforeDisplacedCleanup', {workId, file:old.file});
      const dir = await commitDirectory(layout, commit);
      const names = await fs.readdir(dir);
      if (names.length !== 1 || names[0] !== path.basename(old.file) ||
          !same((await fileAt(layout.media, body.relative)).parent.stat, body.homeIdentity)) throw review();
    }
    checkOwner();
    if (scoped) {
      assertSingleFile(current.file, body, body.registeredChangeNs);
      assertSingleFile(old.file, body.previous, change);
    }
    await fs.unlink(old.file);
    if (scoped) store.fileHook('afterDisplacedCleanup', {workId, file:old.file});
  }
  if (old.stat || scoped) await syncDirectory(path.dirname(old.file));
  if (scoped && (await fs.readdir(await commitDirectory(layout, commit))).length) throw review();
  store.withWrite(db => {
    if (scoped) {
      checkOwner();
      assertSingleFile(current.file, body, body.registeredChangeNs);
    }
    delete body.recoveredExchange;
    delete body.discardPrevious;
    putCommit(db, commit, store.nextRevision());
  });
}

export async function cleanFileStages({
  store, layout, workId, jobId, key, onReview, stillCurrent, registrationPending = false
}) {
  const checkOwner = () => {
    if (stillCurrent && !stillCurrent()) throw review();
  };
  let pending = false;
  for (const commit of store.cleanupFileCommits(workId)) {
    if (stillCurrent && !stillCurrent()) return true;
    if (
      commit.stage === 'registered' &&
      commit.body.jobId === jobId &&
      (!key || commit.body.key === key) &&
      commit.body.discardPrevious
    ) {
      try {
        await discardPrevious(store, layout, commit, checkOwner);
      } catch {
        onReview?.(cleanupReason('previous'));
        pending = true;
      }
      continue;
    }
    if (
      commit.body.jobId === jobId &&
      (!key || commit.body.key === key) &&
      commit.body.hdInputs &&
      ['verified', 'placed', 'hd-withdrawing'].includes(commit.stage)
    ) {
      try {
        await withholdHD({ store, layout, commit, cleanupGuard:checkOwner });
      } catch (error) {
        if (error.code === 'NAS_FILE_REVIEW') onReview?.(fileReason(error));
        pending = true;
        continue;
      }
    }
    if (
      commit.body.jobId !== jobId ||
      (key && commit.body.key !== key) ||
      !['staged', 'rejected', 'allocating', 'verified', 'cancel-cleanup', 'hd-withheld'].includes(
        commit.stage
      )
    )
      continue;
    // An initial or missing JSON may already have its final name before
    // 'placed' is durable. Only recovery can verify and retire that journal.
    const { body } = commit;
    if (commit.stage === 'verified' && body.kind === 'metadata' && (!body.previous || body.previous.missing)) {
      try {
        const target = await fileAt((await roots(layout)).media.file, body.relative);
        if (!same(target.parent.stat, body.homeIdentity)) throw review();
        if (same(target.stat, body.identity)) {
          if (!registrationPending) pending = true;
          continue;
        }
      } catch {
        onReview?.(cleanupReason('verify'));
        pending = true;
        continue;
      }
    }
    let step = 'directory';
    try {
      const dir = await retry(() => commitDirectory(layout, commit));
      await recoverLegacyStage(dir, commit, checkOwner);
      step = 'scan';
      const names = await retry(async () => {
        store.fileHook('beforeCleanupScan', { workId });
        return fs.readdir(await commitDirectory(layout, commit));
      });
      let unowned = false;
      for (const name of names) {
        step = 'verify';
        const file = path.join(dir, name);
        const withheld = !!commit.body.hdInputs && name === withheldName;
        const owned = withheld ? commit.body.identity : commit.body.files?.[name];
        const stat = await retry(() => status(file));
        if (
          (!stageName.test(name) && !withheld) ||
          !stat?.isFile() ||
          stat.nlink !== 1n ||
          !same(stat, owned)
        ) {
          unowned = true;
          continue;
        }
        step = 'unlink';
        store.fileHook('beforeFileCleanup', { workId, file });
        await retry(async () => {
          await commitDirectory(layout, commit);
          const current = await status(file);
          if (!current) return;
          if (!current.isFile() || current.nlink !== 1n || !same(current, owned)) throw review();
          if (commit.body.hdInputs && (withheld || name === commit.body.stagedName))
            await assertDigest({ file, stat: current }, commit.body);
          checkOwner();
          await fs.unlink(file);
        });
      }
      step = 'confirm';
      // A prior listing can include an entry already moved away by the user.
      // Only an empty, still-owned directory can retire this commit.
      const remains = await retry(async () => {
        store.fileHook('beforeCleanupConfirm', { workId });
        const current = await commitDirectory(layout, commit);
        const entries = await fs.readdir(current);
        await commitDirectory(layout, commit);
        return entries.length > 0;
      });
      if (remains) {
        pending = true;
        onReview?.(cleanupReason(unowned ? 'unowned' : 'confirm'));
      }
      checkOwner();
      delete commit.body.checkpoint;
      updateCommit(store, commit, remains ? 'cancel-cleanup' : 'cancelled');
    } catch (error) {
      if (stillCurrent && !stillCurrent()) return true;
      onReview?.(cleanupReason(['NAS_FILE_REVIEW','NAS_FILE_PATH'].includes(error.code) ? 'verify' : step));
      pending = true;
      updateCommit(store, commit, 'cancel-cleanup');
    }
  }
  return pending;
}

export async function recoverFileCommits({ store, layout, workId, jobId, guard }) {
  const results = [];
  const stages = ['verified', 'swapping', 'placed', 'moving', 'hd-withdrawing'];
  for (const candidate of store.pendingFileCommits(workId)) {
    if (!stages.includes(candidate.stage) || (jobId && candidate.body.jobId !== jobId)) continue;
    const result = await withWorkFiles(layout, candidate.workId, async () => {
      const commit = store.fileCommit(candidate.id, candidate.workId);
      if (!commit || !stages.includes(commit.stage) || commit.revision !== candidate.revision) return null;
      try {
        const isStopping = () => {
          const job =
            commit.body.jobId &&
            store.db.prepare('SELECT state FROM download_jobs WHERE id=?').get(commit.body.jobId);
          return (
            job &&
            (!['queued', 'running'].includes(job.state) || !store.canPublishDownload?.(commit.body.jobId, commit.body))
          );
        };
        const hdChanged = commit.body.hdInputs && !store.hdCommitCurrent?.(commit);
        const obsolete =
          hdChanged ||
          (commit.body.archiveRevision !== undefined &&
            commit.body.archiveRevision !== archiveRevision(store, commit.workId));
        const options = {
          store,
          layout,
          commit,
          recoverOnly: isStopping() || obsolete,
          guard() {
            guard?.();
            if (commit.body.hdInputs && !store.hdCommitCurrent?.(commit))
              throw problem('NAS_MEDIA_SET_REVIEW', '归档媒体来源已变更。');
            if (
              commit.body.archiveRevision !== undefined &&
              commit.body.archiveRevision !== archiveRevision(store, commit.workId)
            )
              throw problem('NAS_ARCHIVE_STALE', '作品信息已更新。');
            if (isStopping())
              throw problem('NAS_FILE_RECOVERY_PAUSED', 'The stopped job has no new file work to recover.');
            assertWorkFiles(store, commit.workId);
          }
        };
        const result = await (commit.stage === 'moving' ? applyMove(options) : placeVerified(options));
        const cancelling =
          commit.stage === 'moving' &&
          commit.body.jobId &&
          store.db.prepare('SELECT state FROM download_jobs WHERE id=?').get(commit.body.jobId)?.state ===
            'cancelling';
        if (!result && commit.stage !== 'hd-withheld' && (obsolete || cancelling))
          updateCommit(store, commit, commit.stage === 'moving' ? 'cancelled' : 'rejected');
        return result;
      } catch (error) {
        if (error.code === 'NAS_FILE_RECOVERY_PAUSED') return null;
        if (
          error.code === 'NAS_FILE_REVIEW' &&
          !['moving', 'hd-withdrawing', 'hd-withheld'].includes(commit.stage)
        )
          markCommitForReview(store, commit);
        return { id: commit.id, workId: commit.workId, stage: commit.stage, error: fileReason(error),
          ...(error instanceof RegisteredFileConflict ? { registeredConflict:true } : {}) };
      }
    });
    if (result) results.push(result);
  }
  return results;
}

function moveInventory(store, workId, home) {
  const rows = store.resources(workId);
  if (rows.length !== store.db.prepare('SELECT count(*) AS n FROM media_files WHERE work_id=?').get(workId).n)
    throw review();
  return rows.map((asset) => {
    const proof = registeredAssetProof(store.db, workId, asset);
    if (!proof || path.posix.dirname(asset.relative_path) !== homePath(home)) throw review();
    return {
      name: path.posix.basename(asset.relative_path),
      id: asset.id,
      revision: asset.revision,
      identity: proof.identity,
      mtimeNs: proof.mtimeNs,
      size: asset.size,
      sha256: asset.sha256
    };
  });
}

async function verifyMoveDirectory({ store, layout, commit, where, guard }) {
  const { body, workId } = commit;
  const inventory = moveInventory(store, workId, body.before.home);
  if (body.inventory && JSON.stringify(inventory) !== JSON.stringify(body.inventory)) throw review();
  const dir = await directory(layout.media, homePath(where));
  if (!same(dir.stat, body.before.identity)) throw review();
  const names = inventory.map((item) => item.name).sort();
  const verified = [];
  for (const item of inventory) {
    guard?.();
    const located = await fileAt(layout.media, portable(homePath(where), item.name));
    if (!same(located.parent.stat, body.before.identity)) throw review();
    // Only before the rename. A conflict after publication requires recovery.
    if (where === body.before.home && (!located.stat || !same(located.stat, item.identity) ||
        Number(located.stat.size) !== item.size || (item.mtimeNs && String(located.stat.mtimeNs) !== item.mtimeNs)))
      throw registeredConflict(review(), item.identity);
    await assertDigest(located, item);
    verified.push([located.file, located.stat]);
  }
  for (const [file, stat] of verified) {
    const current = await status(file);
    if (
      !same(current, idOf(stat)) ||
      current.nlink !== 1n ||
      current.ctimeNs !== stat.ctimeNs ||
      current.mtimeNs !== stat.mtimeNs ||
      current.size !== stat.size
    )
      throw review();
  }
  if (
    !same(await status(dir.file), body.before.identity) ||
    JSON.stringify((await fs.readdir(dir.file)).sort()) !== JSON.stringify(names)
  )
    throw review();
}

async function applyMove({ store, layout, commit, recoverOnly = false, guard }) {
  const { workId, body } = commit;
  assertWorkFiles(store, workId);
  const { media } = await roots(layout);
  const original = validHome(body.before.home);
  const target = validHome(body.after.home);
  const oldParent = await directory(media.file, original.folder);
  const nextParent = await directory(media.file, target.folder);
  const from = path.join(oldParent.file, original.workFolder);
  const to = path.join(nextParent.file, target.workFolder);
  if (process.platform === 'win32' && to.length > 32760)
    throw problem('NAS_PATH_TOO_LONG', 'The archive path is too long for the portable download layout.');
  let previous = await status(from);
  let placed = await status(to);
  if (previous) {
    if (!previous.isDirectory() || !same(previous, body.before.identity) || placed) throw review();
    if (recoverOnly) return null;
    await retry(async () => {
      store.fileHook('beforeFileMove', { workId, file: to });
      await verifyMoveDirectory({ store, layout, commit, where: original, guard });
      if (!same(await status(from), body.before.identity) || (await status(to))) throw review();
      if (
        !same(await status(oldParent.file), idOf(oldParent.stat)) ||
        !same(await status(nextParent.file), idOf(nextParent.stat))
      )
        throw review();
      guard?.();
      try {
        await moveExclusive(from, to, { directory: true });
      } catch (error) {
        if (await status(to)) throw review();
        throw error;
      }
    });
    store.fileHook('afterFilePlacement', { workId, kind: 'move', file: to });
    previous = await status(from);
    placed = await status(to);
  }
  if (previous || !placed?.isDirectory() || !same(placed, body.before.identity)) throw review();
  await verifyMoveDirectory({ store, layout, commit, where: target });
  await syncDirectory(oldParent.file);
  if (nextParent.file !== oldParent.file) await syncDirectory(nextParent.file);

  store.withWrite((db) => {
    assertWorkFiles(store, workId);
    const revision = store.nextRevision();
    const replace = db.prepare('UPDATE media_files SET relative_path=? WHERE id=?');
    for (const asset of store.resources(workId)) {
      if (!asset.relative_path.startsWith(homePath(original) + '/')) throw review();
      replace.run(portable(homePath(target), path.posix.basename(asset.relative_path)), asset.id);
      db.prepare('UPDATE archive_assets SET revision=? WHERE id=?').run(revision, asset.id);
    }
    saveHome(db, workId, body.after, revision);
    commit.stage = 'registered';
    putCommit(db, commit, revision);
  });
  return { id: commit.id, workId, stage: commit.stage };
}

// Only canonical image keys carry an album position. Leave audio, metadata,
// retained resources and unfamiliar keys in their original slots.
const numberedImage = row => /^image-(?:0|[1-9]\d*)$/.test(row.key) &&
  Number.isSafeInteger(Number(row.key.slice(6)));
export function inImageOrder(rows) {
  const images = rows.filter(numberedImage);
  if (images.length < 2) return rows;
  const byIndex = (a,b) => Number(a.key.slice(6)) - Number(b.key.slice(6));
  if (!images.some((row,i) => i && byIndex(images[i-1],row)>0)) return rows;
  images.sort(byIndex);
  let index = 0;
  return rows.map(row => numberedImage(row) ? images[index++] : row);
}

// The only ignorable field is the top-level observation time. Reconstruct the
// expected bytes with the original time; additions, unknown fields, nested
// dates, order changes and noncanonical old documents still force publication.
function canonicalObservation(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function unchangedExceptObservation(bytes, info) {
  if (!bytes || !canonicalObservation(info.checkedAt)) return false;
  let checkedAt;
  try {
    checkedAt = JSON.parse(bytes.toString('utf8'))?.checkedAt;
  } catch {
    return false;
  }
  if (!canonicalObservation(checkedAt)) return false;
  return bytes.equals(Buffer.from(JSON.stringify({...info, checkedAt}, null, 2), 'utf8'));
}

async function writeMetadata({ store, layout, work, home, jobId, jobInstanceId, signal, guard, reuseMediaProof, verificationLane }) {
  guard();
  const { id: workId } = work;
  const hdCover = currentHDCover(store.db, workId);
  const assets = store
    .resources(workId)
    .filter(
      (row) =>
        row.kind !== 'metadata' &&
        (row.key !== 'cover-hd' || (hdCover?.key === row.key && hdCover.sha256 === row.sha256))
    );
  if (!assets.length) return;
  const mediaInfo = [];
  const verifyMedia = async () => {
    guard();
    for (const row of assets) {
      const proof = registeredAssetProof(store.db, workId, row);
      const resource = await resolveRegisteredResource({
        store, layout, workId, verify: reuseMediaProof ? 'if-changed' : true, signal
      }, row, proof);
      if (!resource) throw review();
      mediaInfo.push({
        key: row.key, file: path.posix.basename(row.relative_path), kind: row.kind,
        size: row.size, sha256: row.sha256, mime: row.mime, ...proof.dimensions
      });
    }
  };
  if (!reuseMediaProof && verificationLane !== undefined)
    await withWorkFiles(layout, '\0read-media-' + verificationLane, verifyMedia);
  else await verifyMedia();
  let priorBytes;
  const previous = await resolveResource({
    store,
    layout,
    workId,
    key: 'metadata',
    onMetadata: bytes => { priorBytes = bytes; },
    verify: true,
    allowMissing: true,
    signal
  });
  guard();
  const previousProof = previous
    ? {
        missing: !!previous.missing,
        identity: previous.identity,
        mtimeNs: previous.mtimeNs,
        size: previous.size,
        sha256: previous.sha256,
        relative: previous.relative_path,
        revision: previous.revision
      }
    : null;
  const info = {
    schemaVersion: 1,
    workId,
    workName: work.name,
    title: work.title,
    caption: work.caption,
    description: work.description,
    author: work.author,
    coAuthors: work.coAuthors ?? [],
    tags: work.tags,
    rawTags: work.rawTags,
    localTags: store.db
      .prepare('SELECT tag FROM work_tags WHERE work_id=? ORDER BY rowid')
      .all(workId)
      .map((row) => row.tag),
    hdCover: hdCover ?? undefined,
    publishedAt: work.publishedAt,
    originalURL: work.url,
    music: work.music,
    collection: home.collectionName,
    collectionId: home.home.kind === 'author' ? 'author:' + home.home.id : home.home.id,
    remoteState: work.remoteState,
    sourceStatus: work.sourceStatus,
    checkedAt: work.checkedAt,
    assets: inImageOrder(mediaInfo)
  };
  const bytes = Buffer.from(JSON.stringify(info, null, 2), 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (previous && !previous.missing) {
    if (previous.sha256 === sha256 || unchangedExceptObservation(priorBytes, info)) return true;
    // Before 0.4.32 the serializer used the registry's exact ID order.
    // Reconstruct that specific document, never normalize the file on disk.
    if (info.assets !== mediaInfo) {
      const legacy = {...info,assets:mediaInfo};
      const digest = createHash('sha256').update(JSON.stringify(legacy,null,2)).digest('hex');
      if (previous.sha256 === digest || unchangedExceptObservation(priorBytes,legacy)) return true;
    }
  }
  const stage = await openFileStage({
    store,
    layout,
    jobId,
    workId,
    key: 'metadata',
    kind: 'metadata',
    resourceIdentity: sha256,
    guard
  });
  stage.commit.body.archiveRevision = archiveRevision(store, workId);
  stage.commit.body.jobInstanceId = jobInstanceId;
  const file = path.join(stage.dir, 'payload.json');
  store.fileHook('beforeFileWrite', { workId, kind: 'metadata', file });
  const existing = await status(file);
  const owned = stage.commit.body.files['payload.json'];
  if (existing && (!existing.isFile() || existing.nlink !== 1n || !same(existing, owned))) throw review();
  guard();
  const handle = await fs.open(file, existing ? 'r+' : 'wx');
  try {
    const opened = await handle.stat({ bigint: true });
    if (existing && !same(opened, owned)) throw review();
    trackStagedFile(store, stage, file, opened);
    guard();
    await handle.truncate(0);
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await verifyAndPlace({
    store,
    layout,
    stage,
    home,
    previous: previousProof,
    filename: metadataName,
    mime: 'application/json',
    transferred: { file, size: bytes.length, sha256 },
    signal,
    guard
  });
  return true;
}

const success = () => ({ ok: true, pending: false, errors: [] });

export async function finalizeWorkFiles({
  store,
  layout,
  workId,
  jobId = 'reconcile',
  jobInstanceId,
  reuseMediaProof = false,
  verificationLane,
  signal,
  guard: assertWriter
}) {
  const revision = archiveRevision(store, workId);
  const work = store.work(workId);
  const saved = savedHome(store, workId);
  if (!work || !saved) throw missing();
  const guard = () => {
    signal?.throwIfAborted();
    assertWriter?.();
    if (archiveRevision(store, workId) !== revision)
      throw problem('NAS_ARCHIVE_STALE', '作品信息已更新，请重新整理。');
    assertWorkFiles(store, workId);
  };
  try {
    guard();
    if (store.pendingFileCommits(workId).some((commit) => commit.stage === 'review')) throw review();
    const after = await withWorkFiles(layout, '\0home-allocation', async () => {
      guard();
      const moving = store.pendingFileCommits(workId).find((entry) => entry.stage === 'moving');
      if (moving) {
        const stale = moving.body.archiveRevision !== undefined && moving.body.archiveRevision !== revision;
        const settled = await applyMove({ store, layout, commit: moving, recoverOnly: stale, guard });
        if (!settled && stale) updateCommit(store, moving, 'cancelled');
      }
      const before = savedHome(store, workId);
      const target = await chooseHome({ store, layout, work, saved: before, guard });
      const after = { home: target.home, identity: before.identity, collectionName: target.collectionName };
      guard();
      if (homePath(before.home) !== homePath(after.home)) {
        const inventory = moveInventory(store, workId, before.home);
        guard();
        const commit = {
          id: randomUUID(),
          workId,
          resourceId: null,
          stage: 'moving',
          body: { before, after, inventory, kind: 'move', jobId, archiveRevision: revision }
        };
        updateCommit(store, commit);
        await applyMove({ store, layout, commit, guard });
      } else if (JSON.stringify(before) !== JSON.stringify(after)) {
        store.withWrite((db) => saveHome(db, workId, after, store.nextRevision()));
      }
      return after;
    });
    const verifiedMetadata = await writeMetadata({ store, layout, work, home: after, jobId, jobInstanceId, signal, guard, reuseMediaProof, verificationLane });
    guard();
    return { ...success(), home: after.home, verifiedMetadata };
  } catch (error) {
    return { ok: false, pending: true, errors: [{ workId, ...fileReason(error) }],
      ...(error instanceof RegisteredFileConflict ? { registeredConflict:true } : {}) };
  }
}

export async function reconcileWork({ store, layout, workId, guard }) {
  const recovered = await recoverFileCommits({ store, layout, workId, guard });
  const errors = recovered.filter((result) => result.error).map((result) => ({ workId, ...result.error }));
  if (errors.length) return { ok: false, pending: true, errors };
  return withWorkFiles(layout, workId, () => finalizeWorkFiles({ store, layout, workId, guard }));
}
