import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDownloadScheduler } from '../../server/download-scheduling.mjs';

test('dispatch keeps manifest order and immediately sees earlier retries from another connection', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cx-scheduling-'));
  const file = path.join(root, 'queue.sqlite');
  const db = new DatabaseSync(file), writer = new DatabaseSync(file);
  t.after(() => { writer.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE download_jobs(id TEXT PRIMARY KEY, work_id TEXT, state TEXT);
    CREATE INDEX catalogue_download_state ON download_jobs(work_id,state);
    CREATE TABLE download_manifests(id TEXT PRIMARY KEY, work_id TEXT, body TEXT);
  `);
  const put = (id, work, pos, state, finalizationPending = false) => {
    db.prepare('INSERT INTO download_jobs VALUES(?,?,?)').run(id, work, state);
    db.prepare('INSERT INTO download_manifests(rowid,id,work_id,body) VALUES(?,?,?,?)')
      .run(pos, id, work, JSON.stringify({ finalizationPending }));
  };
  put('new', 'work-3', 920, 'queued');
  put('early', 'work-1', -5, 'complete');
  put('registration', 'work-2', 800, 'queued', true);
  put('bytes', 'work-2', 845, 'queued');
  put('stop', 'work-4', 910, 'pausing');
  for (let i = 0; i < 40; i++) put('tail' + i, 't' + i, 1000 + i, 'queued');
  const next = createDownloadScheduler(db);
  const ready = (paused = false, active = []) => next(Number(paused), active).map(row => row.id);
  assert.deepEqual(ready().slice(0, 3), ['bytes', 'stop', 'new']);
  assert.equal(ready().length, 32);
  writer.exec("UPDATE download_jobs SET state='queued' WHERE id='early'");
  assert.deepEqual(ready().slice(0, 4), ['early', 'bytes', 'stop', 'new']);
  assert.deepEqual(ready(false, ['work-2']).slice(0, 3), ['early', 'stop', 'new']);
  assert.deepEqual(ready(true), ['stop']);
  writer.exec("UPDATE download_jobs SET state='complete' WHERE id='bytes'");
  assert.deepEqual(ready().slice(0, 4), ['early', 'registration', 'stop', 'new']);
});
