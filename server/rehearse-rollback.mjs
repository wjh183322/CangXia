import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqlitePath, sqliteScratch } from './sqlite-path.mjs';
import { APPLICATION_ID, APP_ID, describe, inspectLayout, recoveryFingerprint } from './library.mjs';

// v1 creates the single-row identity table first. Its application name and
// UUID fit entirely on one table leaf. Reject other layouts for this fallback.
function readIdentityPage(file, size) {
  const page = Buffer.alloc(size);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, page, 0, size, size) !== size || page[0] !== 13 || page.readUInt16BE(3) !== 1)
      throw Error('Unsupported rollback identity page.');
    return page;
  } finally {
    fs.closeSync(fd);
  }
}

// This separate process owns no live SQLite handles. Closing the copy source
// descriptor here cannot release the server process's POSIX SQLite locks.
function rehearse(root, libraryId, expected) {
  const layout = inspectLayout(root, libraryId);
  if (!layout?.journal || recoveryFingerprint(layout) !== expected) throw Error('Rollback input changed.');
  const scratch = sqliteScratch(path.join(os.tmpdir(), 'cangxia-rollback-'));
  try {
    const copy = path.join(scratch, 'library.sqlite');
    fs.copyFileSync(layout.file, copy, fs.constants.COPYFILE_EXCL);
    fs.copyFileSync(layout.file + '-journal', copy + '-journal', fs.constants.COPYFILE_EXCL);
    if (recoveryFingerprint(inspectLayout(root, libraryId)) !== expected)
      throw Error('Rollback input changed.');
    // Formal writers never ATTACH a second database. Reject a super-journal
    // pointer so SQLite cannot follow or remove a path outside this copy.
    const journal = fs.openSync(copy + '-journal', 'r');
    try {
      const tail = Buffer.alloc(8);
      const offset = fs.fstatSync(journal).size - tail.length;
      if (
        offset < 0 ||
        fs.readSync(journal, tail, 0, tail.length, offset) !== tail.length ||
        tail.equals(Buffer.from('d9d505f920a163d7', 'hex'))
      )
        throw Error('Unsupported rollback journal.');
    } finally {
      fs.closeSync(journal);
    }
    // Pin the identity of the base itself as well as the recovered catalog.
    // Only this detached copy may be examined ignoring its journal.
    const base = new DatabaseSync(sqlitePath(copy, 'ro&immutable=1'), { readOnly: true });
    let identityPage;
    try {
      base.exec('PRAGMA trusted_schema=OFF');
      if (base.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID)
        throw Error('Foreign rollback base.');
      const size = base.prepare('PRAGMA page_size').get().page_size;
      try {
        if (base.prepare("SELECT type FROM sqlite_schema WHERE name='library_identity'").get()?.type !== 'table')
          throw Error('Foreign rollback base.');
        const row = base.prepare('SELECT app_id,library_id FROM library_identity WHERE singleton=1').get();
        if (row?.app_id !== APP_ID || row.library_id !== libraryId)
          throw Error('Foreign rollback base identity.');
      } catch (error) {
        // An interrupted v18/v19 schema build can spill its schema entry before
        // page 1 records the new size. Only accept an unchanged identity page
        // in the detached copy after full rollback and catalog verification.
        if (error.errcode !== 11 || !/^malformed database schema \((?:pending_archive_work|archive_failures|open_archive_failure|archive_retired_revisions|media_limits|sqlite_autoindex_media_limits_1)\) - invalid rootpage$/.test(error.message))
          throw error;
        identityPage = readIdentityPage(copy, size);
      }
    } finally {
      base.close();
    }
    const db = new DatabaseSync(sqlitePath(copy, 'rw'));
    try {
      db.exec('PRAGMA trusted_schema=OFF; BEGIN');
      const status = describe(layout, db);
      const integrity = db.prepare('PRAGMA integrity_check').all();
      if (
        integrity.length !== 1 ||
        integrity[0].integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()
      ) {
        throw Error('Rollback rehearsal failed integrity verification.');
      }
      if (identityPage) {
        const page = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='library_identity'").get();
        if (![17,18].includes(status.from) || page?.rootpage !== 2 ||
            db.prepare('PRAGMA page_size').get().page_size !== identityPage.length ||
            !readIdentityPage(copy, identityPage.length).equals(identityPage))
          throw Error('Rollback changed the original identity page.');
      }
      return status;
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify(rehearse(...process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
