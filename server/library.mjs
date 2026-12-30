import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { sqlitePath } from './sqlite-path.mjs';
import { INDEX_SCHEMA, installCatalogueLedger } from './catalogue-ledger.mjs';
import { serverIdentity } from '../shared/server-identity.mjs';
import { domains, observeProjections, summaryLimit, sourceLimit } from './catalogue-revisions.mjs';

export const APP_ID = serverIdentity.appId;
export const APPLICATION_ID = 0x43585346;
export const CURRENT_SCHEMA = 34;
export const isUuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

const v1 = fs.readFileSync(new URL('./schema/v1.sql', import.meta.url), 'utf8');
export const upgradeV1 = `
  CREATE TABLE upgrade_receipts (
    operation_id TEXT PRIMARY KEY,
    body TEXT NOT NULL CHECK(json_valid(body))
  ) STRICT;
  CREATE UNIQUE INDEX media_file_location ON media_files(relative_path);
`;
export const upgradeV2 = fs.readFileSync(new URL('./schema/v3.sql', import.meta.url), 'utf8');
export const upgradeV3 = fs.readFileSync(new URL('./schema/v4.sql', import.meta.url), 'utf8');
export const upgradeV4 = 'ALTER TABLE source_account ADD COLUMN profile_id TEXT';
export const upgradeV5 = fs.readFileSync(new URL('./schema/v6.sql', import.meta.url), 'utf8');
export const upgradeV6 = fs.readFileSync(new URL('./schema/v7.sql', import.meta.url), 'utf8');
export const upgradeV7 = fs.readFileSync(new URL('./schema/v8.sql', import.meta.url), 'utf8');
export const upgradeV8 = fs.readFileSync(new URL('./schema/v9.sql', import.meta.url), 'utf8');
export const upgradeV9 = fs.readFileSync(new URL('./schema/v10.sql', import.meta.url), 'utf8');
export const upgradeV10 = fs.readFileSync(new URL('./schema/v11.sql', import.meta.url), 'utf8');
export const upgradeV11 = fs.readFileSync(new URL('./schema/v12.sql', import.meta.url), 'utf8');
export const upgradeV12 = fs.readFileSync(new URL('./schema/v13.sql', import.meta.url), 'utf8');
export const upgradeV13 = fs.readFileSync(new URL('./schema/v14.sql', import.meta.url), 'utf8');
export const upgradeV14 = fs.readFileSync(new URL('./schema/v15.sql', import.meta.url), 'utf8');
export const upgradeV15 = fs.readFileSync(new URL('./schema/v16.sql', import.meta.url), 'utf8');
export const upgradeV16 = fs.readFileSync(new URL('./schema/v17.sql', import.meta.url), 'utf8');
export const upgradeV17 = fs.readFileSync(new URL('./schema/v18.sql', import.meta.url), 'utf8');
export const upgradeV18 = fs.readFileSync(new URL('./schema/v19.sql', import.meta.url), 'utf8');
export const upgradeV19 = fs.readFileSync(new URL('./schema/v20.sql', import.meta.url), 'utf8');
export const upgradeV20 = fs.readFileSync(new URL('./schema/v21.sql', import.meta.url), 'utf8');
export const upgradeV21 = fs.readFileSync(new URL('./schema/v22.sql', import.meta.url), 'utf8');
export const upgradeV22 = fs.readFileSync(new URL('./schema/v23.sql', import.meta.url), 'utf8');
export const upgradeV23 = fs.readFileSync(new URL('./schema/v24.sql', import.meta.url), 'utf8');
export const upgradeV24 = fs.readFileSync(new URL('./schema/v25.sql', import.meta.url), 'utf8');
export const upgradeV25 = fs.readFileSync(new URL('./schema/v26.sql', import.meta.url), 'utf8');
export const upgradeV26 = fs.readFileSync(new URL('./schema/v27.sql', import.meta.url), 'utf8');
export const upgradeV27 = fs.readFileSync(new URL('./schema/v28.sql', import.meta.url), 'utf8');
function catalog(db) {
  const statement = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name");
  statement.setReturnArrays(true);
  return statement.all();
}
const reference = new DatabaseSync(':memory:');
reference.exec(v1);
const schemas = new Map([[1, JSON.stringify(catalog(reference))]]);
reference.exec(upgradeV1);
schemas.set(2, JSON.stringify(catalog(reference)));
reference.exec(upgradeV2);
schemas.set(3, JSON.stringify(catalog(reference)));
reference.exec(upgradeV3);
schemas.set(4, JSON.stringify(catalog(reference)));
reference.exec(upgradeV4);
schemas.set(5, JSON.stringify(catalog(reference)));
reference.exec(upgradeV5);
schemas.set(6, JSON.stringify(catalog(reference)));
reference.exec(upgradeV6);
schemas.set(7, JSON.stringify(catalog(reference)));
reference.exec(upgradeV7);
schemas.set(8, JSON.stringify(catalog(reference)));
reference.exec(upgradeV8);
schemas.set(9, JSON.stringify(catalog(reference)));
reference.exec(upgradeV9);
schemas.set(10, JSON.stringify(catalog(reference)));
reference.exec(upgradeV10);
schemas.set(11, JSON.stringify(catalog(reference)));
reference.exec(upgradeV11);
schemas.set(12, JSON.stringify(catalog(reference)));
reference.exec(upgradeV12);
schemas.set(13, JSON.stringify(catalog(reference)));
reference.exec(upgradeV13);
schemas.set(14, JSON.stringify(catalog(reference)));
reference.exec(upgradeV14);
schemas.set(15, JSON.stringify(catalog(reference)));
reference.exec(upgradeV15);
schemas.set(16, JSON.stringify(catalog(reference)));
reference.exec(upgradeV16);
schemas.set(17, JSON.stringify(catalog(reference)));
reference.exec(upgradeV17);
schemas.set(18, JSON.stringify(catalog(reference)));
reference.exec(upgradeV18);
schemas.set(19, JSON.stringify(catalog(reference)));
reference.exec(upgradeV19);
schemas.set(20, JSON.stringify(catalog(reference)));
reference.exec(upgradeV20);
schemas.set(21, JSON.stringify(catalog(reference)));
reference.exec(upgradeV21);
schemas.set(22, JSON.stringify(catalog(reference)));
reference.exec(upgradeV22);
schemas.set(23, JSON.stringify(catalog(reference)));
reference.exec(upgradeV23);
schemas.set(24, JSON.stringify(catalog(reference)));
reference.exec(upgradeV24);
schemas.set(25, JSON.stringify(catalog(reference)));
reference.exec(upgradeV25);
schemas.set(26, JSON.stringify(catalog(reference)));
reference.exec(upgradeV26);
schemas.set(27, JSON.stringify(catalog(reference)));
reference.exec(upgradeV27);
schemas.set(28, JSON.stringify(catalog(reference)));
// The same installation runs after the last v28 DDL in a new library and
// in the approved upgrade transaction. No intermediate lab ID is valid.
if (CURRENT_SCHEMA === INDEX_SCHEMA) {
  reference.exec('BEGIN');
  installCatalogueLedger(reference);
  reference.exec('COMMIT');
  schemas.set(INDEX_SCHEMA, JSON.stringify(catalog(reference)));
}
reference.close();

// Only the known, built-in definition is reused. Read the complete catalogue
// from the caller's current transaction on every verification, including DDL
// in an uncommitted savepoint. Avoid serializing it on the ordinary read path.
const installedCatalog = JSON.parse(schemas.get(CURRENT_SCHEMA));
function matchesCatalog(db, version) {
  const rows = catalog(db);
  if (version !== CURRENT_SCHEMA) return JSON.stringify(rows) === schemas.get(version);
  if (rows.length !== installedCatalog.length) return false;
  return rows.every((row, i) => {
    const expected = installedCatalog[i];
    return row.length === expected.length && row.every((value, j) => value === expected[j]);
  });
}

const foreign = () => Error('The mounted volume or database does not match the formal library.');
const unsafe = () => Error('Unsafe library path or unexpected filesystem entry.');
function directory(file) {
  if (!fs.lstatSync(file).isDirectory()) throw unsafe();
}
function regular(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw unsafe();
  return stat;
}
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}
function entries(root) {
  if (
    typeof root !== 'string' ||
    !path.isAbsolute(root) ||
    path.normalize(root) !== root ||
    path.dirname(root) === root
  )
    throw unsafe();
  for (let dir = root; path.dirname(dir) !== dir; dir = path.dirname(dir)) directory(dir);
  return fs.readdirSync(root);
}

export function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function writeDurably(file, body) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectLayout(root, expectedId) {
  return inspectVolume(root, expectedId, true);
}

function inspectVolume(root, expectedId, canRescan) {
  if (expectedId !== undefined && !isUuid(expectedId)) throw foreign();
  const names = entries(root);
  if (!names.length) return null;
  if (names.length !== 1 || names[0] !== 'cangxia-server') throw foreign();
  const dir = path.join(root, 'cangxia-server');
  directory(dir);
  const file = path.join(dir, 'library.sqlite');
  const allowed = [
    'identity.json',
    'library.sqlite',
    'library.sqlite-journal',
    'library.sqlite-wal',
    'library.sqlite-shm',
    'source-session',
    'snapshots',
    'media'
  ];
  let contents = fs.readdirSync(dir);
  // Windows can briefly list this temporary name just after SQLite closes its WAL sidecars.
  // Require a clean enumeration before opening the volume. Never open or remove the unknown entry.
  if (
    process.platform === 'win32' &&
    contents.some((name) => name.toLowerCase() === 'library.sqlite-shm.tmp')
  ) {
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (
      let attempt = 0;
      attempt < 20 && contents.some((name) => name.toLowerCase() === 'library.sqlite-shm.tmp');
      attempt++
    ) {
      Atomics.wait(wait, 0, 0, 10);
      contents = fs.readdirSync(dir);
    }
  }
  const pinned = contents.includes('library.sqlite') ? regular(file) : null;
  let vanished;
  function sidecar(name) {
    try {
      return regular(path.join(dir, name));
    } catch (error) {
      if (!canRescan || error.code !== 'ENOENT') throw error;
      vanished = error;
    }
  }
  for (const name of contents) {
    if (!allowed.includes(name)) throw unsafe();
    if (name === 'snapshots' || name === 'media' || name === 'source-session')
      directory(path.join(dir, name));
    else if (name === 'library.sqlite-wal' || name === 'library.sqlite-shm' || name === 'library.sqlite-journal')
      sidecar(name);
    else if (name !== 'library.sqlite') regular(path.join(dir, name));
  }
  if (!pinned || !['media', 'snapshots', 'identity.json'].every((name) => contents.includes(name)))
    throw foreign();
  const snapshots = path.join(dir, 'snapshots');
  for (const name of fs.readdirSync(snapshots)) {
    const pending = name.startsWith('.pending-');
    if (!isUuid(pending ? name.slice(9) : name)) throw unsafe();
    const snapshot = path.join(snapshots, name);
    directory(snapshot);
    const allowedFiles = pending
      ? [
          'manifest.json',
          'library.sqlite',
          'library.sqlite-journal',
          'library.sqlite-wal',
          'library.sqlite-shm'
        ]
      : ['manifest.json', 'library.sqlite'];
    for (const file of fs.readdirSync(snapshot)) {
      if (!allowedFiles.includes(file)) throw unsafe();
      regular(path.join(snapshot, file));
    }
  }
  const markerFile = path.join(dir, 'identity.json');
  if (regular(markerFile).size > 1024n) throw foreign();
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  if (
    marker?.appId !== APP_ID ||
    !isUuid(marker.libraryId) ||
    Object.keys(marker).some((key) => !['appId', 'libraryId', 'requiredWal'].includes(key)) ||
    ('requiredWal' in marker && typeof marker.requiredWal !== 'boolean') ||
    (expectedId !== undefined && expectedId !== marker.libraryId)
  )
    throw foreign();
  const journal = contents.includes('library.sqlite-journal') ? sidecar('library.sqlite-journal') : null;
  // SQLite may close the last WAL handle or finish rollback between
  // readdir and lstat. Reinspect the whole volume once, before opening
  // any database or running application work. Never infer a valid layout
  // just from the disappearance of an optional file.
  if (vanished) {
    if (marker.requiredWal) throw vanished;
    const fresh = inspectVolume(root, marker.libraryId, false);
    if (!fresh || !sameFile(pinned, fresh.stat)) throw unsafe();
    return fresh;
  }
  const hasWal = contents.includes('library.sqlite-wal');
  if (
    (marker.requiredWal && (!hasWal || regular(file + '-wal').size < 56n)) ||
    (!hasWal && contents.includes('library.sqlite-shm'))
  )
    throw Error('Required SQLite WAL is missing.');
  if (marker.requiredWal) {
    // This is external restore evidence. Without a manifest binding the bytes,
    // an arbitrary replacement sidecar cannot establish a complete library.
    throw Error('Detached WAL-dependent copy requires verified restoration to a separate volume.');
  }
  const stat = regular(file);
  if (!sameFile(pinned, stat)) throw unsafe();
  return { root, dir, file, stat, libraryId: marker.libraryId, journal };
}

const readRetryWait = new Int32Array(new SharedArrayBuffer(4));
// On the first read of a WAL snapshot a second opener may be rebuilding the WAL index.
// Retry just that read. Once the snapshot exists, callers can check their grant and act once.
export function openingRead(db, sql) {
  for (let delay = 5; ; delay *= 2) {
    try {
      return db.prepare(sql).get();
    } catch (error) {
      // SQLITE_BUSY or SQLITE_BUSY_RECOVERY. Snapshot, LOCKED and integrity errors pass through.
      if (error.code !== 'ERR_SQLITE_ERROR' || ![5, 261].includes(error.errcode) || delay > 40) throw error;
      Atomics.wait(readRetryWait, 0, 0, delay);
    }
  }
}

// Physical row order is part of the existing migration receipts. Tables
// declared WITHOUT ROWID have only their primary key, possibly composite.
export function digestTables(db){
  const primary=db.prepare('SELECT name FROM pragma_table_info(?,\'main\') WHERE pk>0 ORDER BY pk');
  const quote=name=>'"'+name.replaceAll('"','""')+'"';
  return db.prepare(`SELECT s.name,p.wr FROM main.sqlite_schema s
    LEFT JOIN pragma_table_list p ON p.name=s.name AND p.schema='main'
    WHERE s.type='table' ORDER BY s.name`).all().map(({name,wr})=>{
      if(wr!==0 && wr!==1)throw foreign();
      const order=wr?primary.all(name).map(c=>quote(c.name)).join(','):'rowid';
      if(!order)throw foreign();
      return {name,table:'main.'+quote(name),order};
    });
}

export function verifyIdentity(db, id) {
  const application = openingRead(db, 'PRAGMA application_id').application_id;
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (
    application !== APPLICATION_ID ||
    !schemas.has(version) ||
    !matchesCatalog(db, version)
  )
    throw foreign();
  const identity = db.prepare('SELECT app_id,library_id FROM library_identity WHERE singleton=1').get();
  if (identity?.app_id !== APP_ID || identity.library_id !== id) throw foreign();
  return version;
}

function fingerprint(stat) {
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
export function recoveryFingerprint(layout) {
  return [fingerprint(layout.stat), fingerprint(layout.journal)].join('/');
}
function checkMount(layout) {
  const checked=inspectLayout(layout.root,layout.libraryId);
  if(!checked || !sameFile(checked.stat,layout.stat))throw unsafe();
  return checked;
}

// Only carry a read-only handle over to the next short transaction when
// the database and both WAL sidecars still identify the same files.
function readerStamp(layout) {
  const main=regular(layout.file);
  if(!sameFile(main,layout.stat))throw unsafe();
  const side=name=>fs.lstatSync(layout.file+name,{bigint:true,throwIfNoEntry:false});
  const wal=side('-wal'),shm=side('-shm');
  if(!wal || !shm)return null;
  if(!wal.isFile() || !shm.isFile() || wal.nlink!==1n || shm.nlink!==1n)throw unsafe();
  return [fingerprint(main),fingerprint(wal),shm.dev,shm.ino].join('/');
}
export function connect(layout, { writable = false, recovery = null } = {}) {
  const checked=checkMount(layout);
  if (writable && recovery && recoveryFingerprint(checked) !== recovery) {
    throw Error('Rollback journal changed after isolated recovery verification.');
  }
  if (writable && checked.journal && !recovery) {
    // A journal appeared after preview. A hot one must pass the independent rehearsal.
    const guard = new DatabaseSync(sqlitePath(layout.file, 'ro'), { readOnly: true, timeout: 0 });
    try {
      guard.exec('BEGIN');
      verifyIdentity(guard, layout.libraryId);
    } finally {
      guard.close();
    }
  }
  const db = new DatabaseSync(sqlitePath(layout.file, writable ? 'rw' : 'ro'), {
    readOnly: !writable,
    timeout: 0
  });
  try {
    if (!sameFile(regular(layout.file), layout.stat)) throw unsafe();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    if (writable) db.exec('PRAGMA synchronous=FULL');
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function describe(layout, db) {
  const from = verifyIdentity(db, layout.libraryId);
  if (from === CURRENT_SCHEMA)
    return { state: 'ready', libraryId: layout.libraryId, from, to: CURRENT_SCHEMA, spaceRequired: 0 };
  const pages = db.prepare('PRAGMA page_count').get().page_count;
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  return {
    state: 'migration-required',
    libraryId: layout.libraryId,
    from,
    to: CURRENT_SCHEMA,
    spaceRequired: pages * pageSize * 4 + 1048576,
    reason:
      from === 28 ? '为搜索和作者筛选登记增量变化，保留作品、读取历史、暂停任务与下载断点。' :
      from === 27 ? '为作者和共创筛选建立索引，保留作品、检查记录、下载队列、暂停状态和定时计划。' :
      from === 26 ? '为新批量下载分开保存待处理资源清单。保留现有下载队列、暂停状态和检查记录。' :
      from === 25 ? '限制长描述和长标签占用的索引空间，保留原检查记录和下载队列。完整文字仍参与搜索。' :
      from === 24 ? '建立目录统计与文字搜索索引，保留原检查记录、下载队列和定时计划。' :
      from === 23 ? '为每个定时来源保留独立的授权起点，保留原检查记录和下载队列。' :
      from === 22 ? '记录定时读取等待账号核验的原因，保留原检查记录、计划和暂停状态，不自动续读旧断点。' :
      from === 21 ? '为定时备份建立空表，保留检查记录、下载队列和暂停状态。升级不会开启自动备份。' :
      from === 20 ? '记录每件作品确认的补齐范围，保留原检查记录、下载队列与暂停状态。' :
      from === 19 ? '记录检查目标的原始版本和补齐范围，防止同一 ID 的新记录接收旧检查。保留检查历史和下载队列。' :
      from === 18 ? '保存原账号的媒体限流等待条件与检查目标版本，保留下载队列和暂停状态。' :
      from === 17 ? '保留归档异常记录，建立整理索引并记录原账号的媒体限流等待条件。' :
      from === 13 ? '建立删除范围、回收站验证及逐项恢复回执。' : from === 9 ? '保存 NAS 下载队列、资源清单及可恢复的文件提交记录。' : from === 7
        ? '保存用户选择的续读来源及每轮当时的历史数量。旧日志缺失的累计数量保留为未知。'
        : '建立独立来源排序、归属移除版本、恢复明细、来源读取断点、指定来源续读和当轮计数。版本 1 的升级另建立路径唯一约束及升级回执。',
    impact: CURRENT_SCHEMA === INDEX_SCHEMA
      ? '保留归档媒体和下载队列。启动后符合条件的资料库会在配置卷建立搜索与作者索引，索引未就绪时仍可查询主库。索引另占空间，未计入本次升级预估。'
      : '只修改数据库结构，归档媒体保持原位。',
    rollback: '先保全快照之后的新增资料，再用匹配的旧程序在独立目录验证快照与媒体清单，确认后切换。'
  };
}

export function inspectExisting(layout) {
  let db;
  try {
    db = connect(layout);
    db.exec('BEGIN');
    return { status: describe(layout, db), recovery: null };
  } catch (error) {
    // SQLITE_READONLY_ROLLBACK means SQLite identified a hot journal. Only an
    // isolated copy is allowed to roll back before the stored identity is proven.
    if (error.errcode !== 776 || !layout.journal) throw error;
  } finally {
    db?.close();
  }
  const recovery = recoveryFingerprint(layout);
  const helper = fileURLToPath(new URL('./rehearse-rollback.mjs', import.meta.url));
  const result = execFileSync(process.execPath, [helper, layout.root, layout.libraryId, recovery], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return { status: JSON.parse(result), recovery };
}

function initialize(root, id) {
  if (entries(root).length) throw Error('Explicit initialization requires an empty directory.');
  if (!isUuid(id)) throw foreign();
  const stage = path.join(root, '.cangxia-initializing');
  fs.mkdirSync(stage, { mode: 0o700 });
  const names = entries(root);
  if (names.length !== 1 || names[0] !== '.cangxia-initializing') throw unsafe();
  const file = path.join(stage, 'library.sqlite');
  writeDurably(file, Buffer.alloc(0));
  const db = new DatabaseSync(sqlitePath(file));
  try {
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    db.exec(v1);
    db.exec(upgradeV1);
    db.exec(upgradeV2);
    db.exec(upgradeV3);
    db.exec(upgradeV4);
    db.exec(upgradeV5);
    db.exec(upgradeV6);
    db.exec(upgradeV7);
    db.exec(upgradeV8);
    db.exec(upgradeV9);
    db.exec(upgradeV10);
    db.exec(upgradeV11);
    db.exec(upgradeV12);
    db.exec(upgradeV13);
    db.exec(upgradeV14);
    db.exec(upgradeV15);
    db.exec(upgradeV16);
    db.exec(upgradeV17);
    db.exec(upgradeV18);
    db.exec(upgradeV19);
    db.exec(upgradeV20);
    db.exec(upgradeV21);
    db.exec(upgradeV22);
    db.exec(upgradeV23);
    db.exec(upgradeV25);
    db.exec(upgradeV26);
    db.exec(upgradeV27);
    if (CURRENT_SCHEMA === INDEX_SCHEMA) installCatalogueLedger(db);
    db.prepare('INSERT INTO library_identity VALUES (1,?,?)').run(APP_ID, id);
    db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${CURRENT_SCHEMA}; COMMIT`);
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw Error('WAL unavailable.');
  } finally {
    db.close();
  }
  writeDurably(path.join(stage, 'identity.json'), JSON.stringify({ appId: APP_ID, libraryId: id }) + '\n');
  for (const name of ['media', 'snapshots']) fs.mkdirSync(path.join(stage, name), { mode: 0o700 });
  syncDirectory(stage);
  if (entries(root).length !== 1) throw unsafe();
  fs.renameSync(stage, path.join(root, 'cangxia-server'));
  syncDirectory(root);
}

// A callback is one synchronous safe boundary. Writers across workers/processes
// contend for the same SQLite reservation as an approved schema migration.
export function openLibrary({ root, expectedId, mode = 'open' }) {
  if (!['open', 'init'].includes(mode)) throw Error('Unknown library open mode.');
  if (mode === 'init') initialize(root, expectedId === undefined ? randomUUID() : expectedId);
  const layout = inspectLayout(root, expectedId);
  if (!layout) throw Error('Library is empty. Explicit initialization is required.');
  const { status, recovery } = inspectExisting(layout);
  if (status.state !== 'ready') return Object.freeze(status);
  for (const target of [
    layout.file,
    layout.dir,
    path.join(layout.dir, 'media'),
    path.join(layout.dir, 'snapshots')
  ]) {
    fs.accessSync(target, fs.constants.W_OK);
  }
  const check = connect(layout, { writable: true, recovery });
  try {
    check.exec('BEGIN IMMEDIATE');
    if (verifyIdentity(check, layout.libraryId) !== CURRENT_SCHEMA) throw foreign();
    // SQLite distinguishes writable and read-only handles even with zero matched rows.
    check.exec('UPDATE library_identity SET app_id=app_id WHERE 0; ROLLBACK');
  } finally {
    check.close();
  }
  // Only bridge revisions whose complete write transaction we observed. A
  // revision gap (another connection/process) invalidates both projections.
  let trackingSelection=false, knownRevision, textRevision, selectionVersion;
  const generation=randomUUID();
  let directAuthorEdits=0, trackingCounts=false, countsVersion, countsEpoch=0;
  const searchable = new Set(['works','work_tags','source_creator_profiles','catalogue_people','source_members']);
  const changes = new Set([constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE]);
  const revision = db => db.prepare('SELECT revision FROM catalogue_version WHERE id=1').get().revision;
  const previous=(current,value)=>current===knownRevision ? value ?? current : current;
  let pendingMedia;
  const countsKey=current=>generation+':counts:'+countsEpoch+':'+previous(current,countsVersion);
  function summaryRevision(current) {
    trackingCounts=true;
    return countsKey(current);
  }
  // Only a reader holding the exact starting snapshot may apply the batch.
  // Another reader, a gap or a lost cache just takes a new full snapshot.
  function takeMediaChanges(key,current) {
    const batch=pendingMedia;
    pendingMedia=undefined;
    if (batch && key===batch.key && current===knownRevision)
      return {rows:batch.rows,folder:batch.folder};
  }
  function publishCounts(before,dirty) {
    if (before!==knownRevision) pendingMedia=undefined;
    if (dirty && (dirty.appended || (!dirty.counts && (!dirty.links || dirty.folder)))) {
      if (!dirty.media.length && !dirty.folder) {
        countsVersion=previous(before,countsVersion);
        return;
      }
      pendingMedia??={key:countsKey(before),rows:new Map()};
      if(dirty.folder){
        const {source,n}=dirty.folder;
        if(pendingMedia.folder&&pendingMedia.folder!==source)pendingMedia=undefined;
        else{
          pendingMedia.folder=source;
          pendingMedia.linkCount=(pendingMedia.linkCount??0)+n;
        }
      }
      if(pendingMedia) {
        for(const row of dirty.media){
          const earlier=pendingMedia.rows.get(row.id);
          if (earlier && earlier.current!==row.bytes) {
            pendingMedia=undefined;
            break;
          }
          pendingMedia.rows.set(row.id,{bytes:earlier?.bytes??row.bytes,current:row.current});
        }
      }
    } else pendingMedia=undefined;
    if (pendingMedia && pendingMedia.rows.size+(pendingMedia.linkCount??0)>summaryLimit) pendingMedia=undefined;
    if (trackingCounts) countsEpoch++;
    countsVersion=undefined;
    trackingCounts=!!pendingMedia;
  }
  // A known membership or work edit expires the affected ranges. Shared
  // profile changes and unobserved revisions invalidate every range.
  let unscopedText;
  const memberText=new Map(),observedText=new Set();
  let lastTextRead;
  function textKey(current,member) {
    const key=member===undefined?unscopedText:memberText.get(member)??textRevision;
    return generation+':'+directAuthorEdits+':'+previous(current,key);
  }
  function searchRevision(current,member) {
    if(observedText.size<sourceLimit)observedText.add(member);
    lastTextRead=current;
    return textKey(current,member);
  }
  // A local commit can rule out a stale page hint before opening a reader.
  // A newer snapshot seen from another writer takes the normal checked path.
  function mayHintText(expected,member) {
    return knownRevision===undefined || lastTextRead>knownRevision || textKey(knownRevision,member)===expected;
  }
  // These counters only describe the inputs to cached read projections.
  // The underlying catalogue revision still scopes every actionable response.
  let view, viewEpoch=0;
  function viewRevision(current,{ordered=false,orderSource,filtered=false,media=false,totalStats=false,credits=false,typeEpoch=false}={}) {
    if (view?.revision!==current)
      view={revision:current,epoch:++viewEpoch,order:0,sources:new Map(),verdict:0,links:0,totalLinks:0,files:0};
    // A lost observation or a type/visibility edit replaces the view.
    // The epoch alone says nothing about membership changes.
    if(typeEpoch)return view.epoch;
    view.ordered||=ordered;
    view.watchCredits||=credits;
    view.filtered||=filtered;
    view.watchFiles||=media;
    view.watchTotal||=totalStats;
    if(ordered && orderSource && !view.sources.has(orderSource) && view.sources.size<64)
      view.sources.set(orderSource,view.order);
    // Ordered views track both membership and position for their source.
    // Only unfiltered total statistics can ignore unrelated membership.
    const links=totalStats?'total-'+view.totalLinks:view.links;
    return [generation,view.epoch,ordered?(view.sources.get(orderSource)??view.order):links,
      filtered?view.verdict:'',media?view.files:''].join(':');
  }
  // Prepared download selections keep the original conservative invalidation.
  // A stable text projection says nothing about eligibility or member order.
  function selectionRevision(current) {
    trackingSelection=true;
    return previous(current,selectionVersion);
  }
  // Existing row updates (including UPSERT) retain identity. Only a real INSERT,
  // including INSERT OR REPLACE, can revive an old ID. The observing table and
  // trigger live on this write connection and roll back with the main write.
  let lastWorkRevision,workEpoch=0,unknownSince=0,workObservers=0;
  const insertedAt=new Map();
  function workIdentityEpoch(current){
    if(current!==lastWorkRevision){
      unknownSince=++workEpoch;
      insertedAt.clear();
      lastWorkRevision=current;
    }
    return workEpoch;
  }
  function observeWorkIdentities(current){
    const epoch=workIdentityEpoch(current);
    workObservers++;
    return {
      checkRevision:workIdentityEpoch,
      reliable:()=>epoch>=unknownSince,
      same:id=>epoch>=unknownSince && epoch>=(insertedAt.get(id)??0),
      release(){
        if(--workObservers===0){
          insertedAt.clear();
          lastWorkRevision=undefined;
        }
      }
    };
  }
  let notices;
  function catalogueVersions(revision) {
    if(notices?.revision!==revision){
      notices={epoch:randomUUID(),revision};
      for(const key of Object.keys(domains))notices[key]=0;
    }
    return {...notices};
  }
  function publishVersions(before,after,mask) {
    if(!notices)return;
    // An unobserved writer or a gap must never bridge two snapshots.
    if(notices.revision!==before || (!mask && before!==after)){
      notices=undefined;
      return;
    }
    for(const [key,bit] of Object.entries(domains)){
      if(!(mask&bit))continue;
      if(notices[key]===Number.MAX_SAFE_INTEGER){notices=undefined;return;}
      notices[key]++;
    }
    notices.revision=after;
  }
  // One observed commit only. Decimal strings have the same lexical
  // order here and in the SQLite BINARY keyset, even beyond 53 bits.
  let textBoundary,memberScans=0;
  function observeMemberScan(){
    memberScans++;
    return ()=>{memberScans--;};
  }
  function unchangedTextPrefix(before,after,cursor,member){
    const first=member?textBoundary?.member:textBoundary?.first;
    return !!first && textBoundary.before===before && textBoundary.after===after &&
      typeof cursor==='string' && /^\d{1,40}$/.test(cursor) && /^\d{1,40}$/.test(first) && first>cursor;
  }
  // A media detail read may outlive a queue pause. Count only the
  // download_jobs transitions that also increment this work's v17 revision.
  // SAVEPOINT rollback undoes the TEMP changes along with the actual update.
  const mediaReads=new Map();
  function observeMediaQueue(id){
    let entry=mediaReads.get(id);
    if(!entry){
      if(mediaReads.size>=256)return null;
      mediaReads.set(id,entry={count:0,users:0});
    }
    entry.users++;
    const before=entry.count;
    return {
      matches:delta=>mediaReads.get(id)===entry && entry.count-before===delta,
      release(){
        if(--entry.users===0 && mediaReads.get(id)===entry)mediaReads.delete(id);
      }
    };
  }
  function trackMediaQueue(db){
    db.exec(`CREATE TEMP TABLE cx_media_reads(id TEXT PRIMARY KEY, changes INTEGER);
      CREATE TEMP TRIGGER cx_media_admit AFTER INSERT ON main.download_jobs
      BEGIN UPDATE cx_media_reads SET changes=changes+1 WHERE id=NEW.work_id; END;
      CREATE TEMP TRIGGER cx_media_retire AFTER DELETE ON main.download_jobs
      BEGIN UPDATE cx_media_reads SET changes=changes+1 WHERE id=OLD.work_id; END;
      CREATE TEMP TRIGGER cx_media_state AFTER UPDATE OF state ON main.download_jobs
      WHEN NEW.state<>OLD.state AND NEW.id=OLD.id AND NEW.work_id=OLD.work_id
      BEGIN UPDATE cx_media_reads SET changes=changes+1 WHERE id=NEW.work_id; END;
      CREATE TEMP TRIGGER cx_media_rekey AFTER UPDATE OF id ON main.works WHEN NEW.id<>OLD.id
      BEGIN UPDATE cx_media_reads SET changes=NULL WHERE id IN (OLD.id,NEW.id); END;
      CREATE TEMP TRIGGER cx_media_moved AFTER UPDATE OF work_id ON main.media_files WHEN NEW.work_id<>OLD.work_id
      BEGIN UPDATE cx_media_reads SET changes=NULL WHERE id=OLD.work_id; END;`);
    db.prepare('INSERT INTO temp.cx_media_reads SELECT value,0 FROM json_each(?)').run(JSON.stringify([...mediaReads.keys()]));
    return ()=>{
      const rows=db.prepare('SELECT * FROM temp.cx_media_reads WHERE changes IS NOT 0').all();
      db.exec(`DROP TRIGGER temp.cx_media_admit; DROP TRIGGER temp.cx_media_retire;
        DROP TRIGGER temp.cx_media_state; DROP TRIGGER temp.cx_media_rekey;
        DROP TRIGGER temp.cx_media_moved; DROP TABLE temp.cx_media_reads;`);
      return rows;
    };
  }
  // The durable change records, when present, are the source of truth.
  // A best-effort wake is never part of the caller's transaction result.
  let projection;
  function watchProjection(wake) {
    if (closed || typeof wake !== 'function') throw Error('Invalid projection listener.');
    if (projection) throw Error('Projection maintenance already attached.');
    const entry = {wake};
    projection = entry;
    return () => { if (projection === entry) projection = undefined; };
  }
  function commitWrite(db, fn) {
    releaseReader();
    const result = commitTracked(db, fn);
    if (projection) {
      try {
        const work = projection.wake();
        if (work?.then) Promise.resolve(work).catch(() => {});
      } catch { /* A later wake or reopen will pick up pending work. */ }
    }
    return result;
  }
  function commitTracked(db, fn) {
    textBoundary=undefined;
    const trackWorks=lastWorkRevision!==undefined,trackingText=observedText.size>0;
    const queueChanges=mediaReads.size ? trackMediaQueue(db) : null;
    if (!queueChanges&&!trackingText&&!trackingCounts&&!trackingSelection&&!trackWorks&&!view&&!notices) {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    }
    const before = revision(db);
    if(trackWorks){
      workIdentityEpoch(before);
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS cx_inserted_work(id TEXT PRIMARY KEY);
        CREATE TEMP TRIGGER IF NOT EXISTS cx_observe_work_rekey AFTER UPDATE OF id ON main.works WHEN NEW.id<>OLD.id
        BEGIN INSERT INTO cx_inserted_work SELECT NEW.id WHERE NOT EXISTS(SELECT 1 FROM cx_inserted_work WHERE id=NEW.id); END;
        CREATE TEMP TRIGGER IF NOT EXISTS cx_observe_work_insert AFTER INSERT ON main.works
        BEGIN INSERT INTO cx_inserted_work SELECT NEW.id WHERE NOT EXISTS(SELECT 1 FROM cx_inserted_work WHERE id=NEW.id); END;`);
    }
    const observedView=view;
    const inspectChanges=observeProjections(db,trackingText,trackingCounts||observedView?.watchFiles,observedView,!!notices,memberScans>0);
    let touchesSelection=false, directPeople=false;
    const watchStatements=trackingText||trackingSelection||observedView?.watchCredits;
    if (watchStatements) db.setAuthorizer((op,table,column,database,source) => {
      if (changes.has(op) && searchable.has(table)) {
        touchesSelection=true;
        // Rebuilding derived authors on a body update is covered by the
        // work trigger. Direct edits to this table have no catalogue counter.
        if (table==='catalogue_people' && !/^catalogue_people_(insert|update|delete)$/.test(source))
          directPeople=true;
      }
      return constants.SQLITE_OK;
    });
    try {
      const result = fn(db);
      const after = revision(db);
      const inserted=trackWorks?db.prepare('SELECT id FROM temp.cx_inserted_work').all():[];
      if(trackWorks)db.exec('DROP TRIGGER temp.cx_observe_work_insert; DROP TRIGGER temp.cx_observe_work_rekey; DROP TABLE temp.cx_inserted_work');
      const dirty=inspectChanges?.();
      const invalidate=!dirty || dirty.text || directPeople || (directAuthorEdits && touchesSelection);
      const transitions=queueChanges?.();
      db.exec('COMMIT');
      if(transitions)for(const {id,changes} of transitions){
        const entry=mediaReads.get(id);
        if(!entry)continue;
        if(changes===null || !Number.isSafeInteger(entry.count+changes))mediaReads.delete(id);
        else entry.count+=changes;
      }
      publishVersions(before,after,dirty?.domains);
      if(directPeople) directAuthorEdits++;
      if(!invalidate && after>before && Number.isSafeInteger(after) && (dirty.firstChanged||dirty.firstMember))
        textBoundary={before,after,first:observedText.has('')?dirty.firstChanged:undefined,member:dirty.firstMember};
      // Once all old projections have expired, observe again only after
      // another search. A later unrelated commit cannot revive the old key.
      if(invalidate||before!==knownRevision)memberText.clear();
      if(!invalidate&&dirty.textSources.length){
        observedText.delete(undefined);
        for(const source of dirty.textSources){
          memberText.set(source,after);
          observedText.delete(source);
        }
      }
      // A scope outside the observation bound may lose reuse on reset,
      // but it can never keep a key from before an unobserved write.
      const reset=invalidate||memberText.size>sourceLimit||!observedText.size;
      if(reset){
        memberText.clear();
        observedText.clear();
      }
      textRevision=reset ? undefined : previous(before,textRevision);
      unscopedText=reset||dirty.textSources.length ? undefined : previous(before,unscopedText);
      publishCounts(before,trackingCounts?dirty:undefined);
      if (view) {
        if (view!==observedView || view.revision!==before || !dirty || dirty.membership) view=undefined;
        else {
          if(dirty.links){
            view.links++;
            if(view.watchTotal&&dirty.totalLinks)view.totalLinks++;
          }
          if(view.watchFiles&&(dirty.counts||dirty.media.length))view.files++;
          // Ordered author lists depend on membership, position and the
          // displayed credits. Unknown source coverage expires every list.
          const scoped=dirty.links||(view.watchCredits&&dirty.credits);
          const allSources=dirty.order||(view.watchCredits&&(directPeople||(directAuthorEdits&&touchesSelection)));
          if (view.ordered && (scoped||allSources||dirty.orderSources?.length)) {
            view.order++;
            if(allSources||(scoped&&!dirty.textSources?.length))view.sources.clear();
            else {
              const affected=scoped?dirty.orderSources.concat(dirty.textSources):dirty.orderSources;
              for(const id of affected)if(view.sources.has(id))view.sources.set(id,view.order);
            }
          }
          if (view.filtered && dirty.verdict) view.verdict++;
          view.revision=after;
        }
      }
      if(trackingSelection)
        selectionVersion=(!watchStatements || touchesSelection) && after!==before ? after : previous(before,selectionVersion);
      knownRevision=after;
      if(trackWorks){
        lastWorkRevision=after;
        if(inserted.length){
          workEpoch++;
          if(insertedAt.size+inserted.length>65536){
            insertedAt.clear();unknownSince=workEpoch;
          }else for(const {id} of inserted)insertedAt.set(id,workEpoch);
        }
      }
      return result;
    } finally {
      if (watchStatements) db.setAuthorizer(null);
    }
  }
  // One idle catalogue reader and one for short bursts of media requests.
  // Each handle stays private to its owner. Neither keeps a transaction open.
  let closed=false;
  const readers=[{},{}],mediaOwners=new WeakSet();
  function mediaReader(){
    const owner=Symbol();
    mediaOwners.add(owner);
    return owner;
  }
  function releaseReader(owner) {
    for(const slot of readers){
      const entry=slot.idle;
      if(!entry || (owner!==undefined && entry.owner!==owner))continue;
      slot.idle=undefined;
      entry.db.close();
    }
  }
  function access(writable,callback,owner,writer) {
    if (closed) throw Error('Library is closed.');
    if (typeof callback !== 'function' || callback.constructor.name === 'AsyncFunction') {
      throw Error('Library transactions require a synchronous callback.');
    }
    if(writable)releaseReader();
    const series=!writable && typeof owner==='symbol';
    const slot=readers[series && mediaOwners.has(owner)?1:0];
    let db=writer,stamp,uses=0,retained=false;
    try {
      if(series && slot.idle?.owner===owner){
        ({db,stamp,uses}=slot.idle);
        slot.idle=undefined;
        const current=checkMount(layout);
        if(current.journal || readerStamp(layout)!==stamp){
          db.close();
          db=undefined;
          stamp=undefined;
          uses=0;
        }
      }
      db??=connect(layout,{writable});
      db.exec(writable ? 'BEGIN IMMEDIATE' : 'BEGIN');
      if (verifyIdentity(db, layout.libraryId) !== CURRENT_SCHEMA) throw foreign();
      if(series && !slot.idle && !uses)stamp=readerStamp(layout);
      const invoke = () => {
        const value = callback(db);
        if (value && typeof value.then === 'function') throw Error('Library transactions must be synchronous.');
        return value;
      };
      if (writable) return commitWrite(db, invoke);
      const value = invoke();
      db.exec('COMMIT');
      if(stamp && !closed && !slot.idle && uses+1<64){
        slot.idle={db,owner,stamp,uses:uses+1};
        retained=true;
      }
      return value;
    } finally {
      if(db && !retained){
        try {
          if (db.isTransaction) db.exec('ROLLBACK');
        } finally {
          if(db!==writer)db.close();
        }
      }
    }
  }
  // Only internal backup writes and the fixed lease update below may
  // borrow this connection. Never run a caller-supplied desktop command.
  // Preserve an independent transaction and the same identity/commit checks.
  function writeBackupResult(store,callback){
    if(closed || !store.ownsWorker() || store.db.isTransaction)throw unsafe();
    const writer=store.db;
    if(!sameFile(regular(writer.location()),layout.stat))throw unsafe();
    const checked=checkMount(layout);
    if(checked.journal || writer.prepare('PRAGMA synchronous').get().synchronous!==2 ||
       writer.prepare('PRAGMA foreign_keys').get().foreign_keys!==1 ||
       writer.prepare('PRAGMA trusted_schema').get().trusted_schema!==0)
      return access(true,callback);
    return access(true,callback,undefined,writer);
  }
  // SQLite data_version ignores this connection's own commits. Only a
  // private admission may lend its observer to the fixed lease update.
  // Never lend it to ordinary write callbacks or the read worker.
  let renewalObserver;
  function observeReader({renewals=false}={}){
    if(closed)throw Error('Library is closed.');
    const candidate=renewals && !renewalObserver;
    const db=connect(layout,{writable:candidate});
    try{
      if(candidate)db.exec('PRAGMA query_only=ON');
      const statement=db.prepare('PRAGMA data_version');
      let pins;
      if(candidate && db.prepare('PRAGMA journal_mode').get().journal_mode==='wal'){
        statement.get();
        pins=['-wal','-shm'].map(suffix=>[layout.file+suffix,regular(layout.file+suffix)]);
        renewalObserver={db,validate,close};
      }
      function validate(){
        if(pins && (checkMount(layout).journal || pins.some(([file,stat])=>!sameFile(stat,regular(file)))))
          throw unsafe();
      }
      function close(){
        if(renewalObserver?.db===db)renewalObserver=undefined;
        if(db.isOpen)db.close();
      }
      return {
        location:{root:layout.root,libraryId:layout.libraryId,dev:layout.stat.dev,ino:layout.stat.ino},
        version(){validate();return statement.get().data_version;},
        close
      };
    }catch(error){db.close();throw error;}
  }
  function renewObservedLease(verify,store){
    function extend(db,validate){
      const row=db.prepare('SELECT * FROM interactive_lease WHERE singleton=1').get();
      const holder=JSON.parse(row.holder);
      const until=verify(row);
      if(!Number.isFinite(until))throw unsafe();
      holder.until=until;
      validate?.();
      db.prepare('UPDATE interactive_lease SET holder=? WHERE singleton=1').run(JSON.stringify(holder));
      return until;
    }
    // An active observer must see other writes. Its own renewal is the
    // only one that leaves its maintenance snapshot intact.
    if(!renewalObserver){
      if(!store||store.db?.isTransaction||!store.ownsWorker?.())return;
      return writeBackupResult(store,db=>extend(db));
    }
    const {db,validate,close}=renewalObserver;
    releaseReader();
    validate();
    try{
      db.exec('PRAGMA query_only=OFF');
      db.exec('BEGIN IMMEDIATE');
      if(verifyIdentity(db,layout.libraryId)!==CURRENT_SCHEMA)throw foreign();
      return commitWrite(db,()=>extend(db,validate));
    }finally{
      try{
        if(db.isTransaction)db.exec('ROLLBACK');
        db.exec('PRAGMA query_only=ON');
      }catch(error){
        close();
        throw error;
      }
    }
  }
  return Object.freeze({
    ...status,
    catalogueVersions,clearCatalogueVersions(){notices=undefined;},
    searchRevision,mayHintText,unchangedTextPrefix,observeMemberScan,selectionRevision,summaryRevision,takeMediaChanges,viewRevision,observeWorkIdentities,
    watchProjection,commitWrite,writeBackupResult,observeReader,renewObservedLease,observeMediaQueue,
    read: (fn, owner) => access(false, fn, owner),
    mediaReader,releaseReader,
    write: (fn) => access(true, fn),
    close() {
      closed = true;
      projection = undefined;
      renewalObserver?.close();
      releaseReader();
    }
  });
}
