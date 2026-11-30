import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { registerReadHandlers } from '../../electron/server-reads.mjs';
import { readBackfillReport, saveBackfillReport } from '../../server/backfill-report.mjs';
import { openLibrary } from '../../server/library.mjs';
import { createRehearsals } from '../../server/rehearsal-service.mjs';
import { sealSource, digest, fileProof } from '../../server/rehearsal-files.mjs';

async function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-backfill-worker-'));
  const dir = (...parts) => {
    const name = path.join(tmp, ...parts);
    fs.mkdirSync(name, { recursive: true });
    return name;
  };
  const root = dir('out'),
    inputsRoot = dir('admin'),
    liveRoot = dir('live');
  for (const n of ['reports', 'targets']) dir('out', n);
  for (const n of ['manifests', 'sources', 'restores']) dir('admin', n);
  const configuration = {
    uid: '42',
    accountId: 'owner',
    imageDigest: 'sha256:' + 'c'.repeat(64),
    sources: {}
  };
  async function register(source) {
    const directory = dir('admin', 'sources', source);
    const database = 'old.sqlite';
    const db = new DatabaseSync(path.join(directory, database));
    db.exec(`CREATE TABLE records(kind,id,body,revision); CREATE TABLE objects(sha,size);
      CREATE TABLE meta(key,value); INSERT INTO meta VALUES('libraryId','"old-nas"'),('schemaVersion','4');
      CREATE TABLE scope_state(work_id,kind,source_id,revision,generation,deleted,operation_id);
      INSERT INTO records VALUES('settings','account','{"value":{"uid":"42"}}',1);`);
    const put = (kind, id, body) =>
      db.prepare('INSERT INTO records VALUES(?,?,?,1)').run(kind, id, JSON.stringify(body));
    db.exec('BEGIN');
    put('collections', '1', { name: '合成夹', readSummary: { count: 85, pages: 2, complete: true } });
    for (let i = 1; i <= 85; i++) {
      const id = String(i);
      put('works', id, {
        id,
        name: '作品' + id,
        type: 'images',
        images: Array.from({ length: i === 1 ? 700 : 8 }, (_, index) => ({ index }))
      });
      put('members', '1:' + id, { collectionId: '1', workId: id, rank: i - 1 });
    }
    db.exec('COMMIT');
    db.close();
    dir('admin', 'sources', source, 'objects');
    const { directory: _, ...manifest } = await sealSource({ directory, database, kind: 'nas' });
    const bytes = JSON.stringify(manifest);
    fs.writeFileSync(path.join(inputsRoot, 'manifests', source + '.json'), bytes);
    configuration.sources[source] = digest(bytes);
  }
  for (const name of ['older', 'other']) await register(name);
  const library = openLibrary({ root: liveRoot, mode: 'init' });
  library.write((db) =>
    db.exec("INSERT INTO source_account(singleton,uid,nickname) VALUES(1,'42','fixture')")
  );
  const service = createRehearsals({ root, inputsRoot, liveRoot, configuration });
  let grant = new AbortController();
  function call(input, accountId = 'owner') {
    return service.handle(
      {
        signal: grant.signal,
        read: (fn) => {
          grant.signal.throwIfAborted();
          return library.read(fn);
        }
      },
      accountId,
      input
    );
  }
  const release = () => {
    grant.abort(Error('stale'));
  };
  const reacquire = () => {
    grant = new AbortController();
  };
  const status = async (id) => {
    for (let n = 0; n < 400; n++) {
      const r = call({ action: 'status', id });
      if (r.state !== 'running') return r;
      await wait(25);
    }
    throw Error('worker did not finish');
  };
  const fingerprint = () =>
    library.read((db) =>
      digest(
        JSON.stringify(
          db
            .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
            .all()
            .map(({ name }) => db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all())
        )
      )
    );
  t.after(async () => {
    service.close();
    await wait(100);
    library.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return {
    root,
    inputsRoot,
    liveRoot,
    library,
    configuration,
    call,
    release,
    reacquire,
    status,
    fingerprint
  };
}
test('one sealed input, grant-bound worker, bounded pages, retry and reopen without business changes', async (t) => {
  const f = await fixture(t),
    before = f.fingerprint();
  const input = { action: 'backfill-preview', source: 'older', sourceIds: ['folder:1'] };
  assert.throws(() => f.call({ ...input, source: '../older' }));
  assert.throws(() => f.call({ ...input, confirmed: true }));
  assert.throws(() => f.call(input, 'guest'));
  const aborted = f.call(input);
  f.call({ action: 'cancel', id: aborted.id });
  assert.equal((await f.status(aborted.id)).state, 'failed');
  await wait(100);
  const lost = f.call(input);
  f.release();
  assert.throws(() => f.call({ action: 'status', id: lost.id }));
  f.reacquire();
  assert.equal((await f.status(lost.id)).state, 'failed');
  await wait(100);
  const { id } = f.call(input);
  const r = await f.status(id);
  assert.equal(r.state, 'done', r.message);
  assert.equal(r.summary.reportId, id);
  assert.equal(r.summary.manifestSha256, f.configuration.sources.older);
  assert.equal(r.total, 85);
  assert.ok(r.pages > 1);
  assert.equal(r.items[0].workId, '1');
  assert.equal(r.items[0].expectedCount, 700);
  assert.equal(r.items[0].missingCount, 700);
  assert.equal(r.items[0].missingNumbers.length, 25);
  const query = (section, extra) => f.call({ action: 'status', id, section, ...extra });
  assert.equal(query('works', { page: 2 }).items[0].workId, String(r.items.length + 1));
  assert.ok(query('detail', { workId: '1' }).pages > 1);
  assert.equal(query('sources').items[0].id, 'folder:1');
  assert.equal(query('historySummaries').items[0].count, 85);
  assert.equal(query('sourceOrders').total, 0);
  assert.deepEqual(f.call({ action: 'backfill-original', id, workId: '1' }), { workId: '1', type: 'images' });
  let open, url;
  registerReadHandlers({
    ipc: (name, role, fn) => {
      if (name === 'openOriginal') {
        assert.equal(role, 'workspace');
        open = fn;
      }
    },
    client: {
      call: (route, { input }) => {
        assert.equal(route, 'rehearsal');
        return f.call(input);
      }
    },
    openExternal: (value) => {
      url = value;
    }
  });
  await open('1', { reportId: id });
  assert.equal(url, 'https://www.douyin.com/note/1');
  await assert.rejects(open('../1', { reportId: id }));
  await assert.rejects(open('9999', { reportId: id }));
  assert.throws(() => f.call({ action: 'backfill-original', id, workId: '9999' }));
  assert.ok(
    f.call({ action: 'list', kind: 'backfill-preview' }).jobs.some((j) => j.id === id && j.source === 'older')
  );
  assert.throws(() => query('detail', { workId: '../old' }));
  assert.throws(() => query('sources', { page: 999 }));
  assert.equal(f.fingerprint(), before);
  assert.deepEqual(fs.readdirSync(path.join(f.liveRoot, 'cangxia-server', 'media')), []);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'targets')), []);
  await wait(100);
  const m = f.call({ action: 'preview', target: 'trial', sources: ['older'] });
  assert.match((await f.status(m.id)).message, /整组/);
});

test('a missing registered input produces an unavailable report, changes to a readable seal fail integrity', async (t) => {
  const f = await fixture(t);
  const selected = path.join(f.inputsRoot, 'sources', 'older');
  const manifestFile = path.join(f.inputsRoot, 'manifests', 'older.json');
  const original = fs.readFileSync(manifestFile);
  fs.renameSync(selected, selected + '-offline');
  const run = async () => {
    const { id } = f.call({ action: 'backfill-preview', source: 'older' });
    const report = await f.status(id);
    await wait(100);
    return report;
  };
  const offline = await run();
  assert.equal(offline.state, 'done');
  assert.match(offline.summary.unavailable, /缺失|无法/);
  assert.equal(offline.summary.counts, null);
  fs.renameSync(selected + '-offline', selected);
  fs.writeFileSync(path.join(selected, 'objects', 'extra'), 'new');
  const changed = await run();
  assert.equal(changed.state, 'failed');
  assert.match(changed.message, /清单|封存/);
  const other = f.call({ action: 'backfill-preview', source: 'other' });
  assert.equal((await f.status(other.id)).state, 'done');
  assert.deepEqual(fs.readFileSync(manifestFile), original);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.inputsRoot, 'manifests', 'other.json')));
  const otherProof = await sealSource({
    ...manifest,
    directory: path.join(f.inputsRoot, 'sources', 'other')
  });
  assert.equal(otherProof.seal, manifest.seal);
  assert.equal(fs.readFileSync(path.join(selected, 'objects', 'extra'), 'utf8'), 'new');
  await wait(100);
  const malformed = 'SECRET_CANARY invalid manifest';
  fs.writeFileSync(manifestFile, malformed);
  f.configuration.sources.older = digest(malformed);
  const invalid = await run();
  assert.equal(invalid.state, 'failed');
  assert.doesNotMatch(invalid.message, /SECRET/);
});

test('large history, source reads, attempts and a single long work are paged within the transport budget', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-backfill-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sequence = Array.from({ length: 200 }, (_, position) => ({
    sourceId: 'total',
    position,
    workId: String(position + 1)
  }));
  const long = '长'.repeat(200000);
  const result = {
    summary: {
      sources: sequence.map(({ workId }) => ({
        id: 'folder:' + workId,
        name: long.slice(0, 2048),
        coverage: { status: 'complete', attempts: [{ runId: workId }] }
      }))
    },
    rows: [
      {
        id: 'work:1',
        workId: '1',
        type: 'images',
        title: '图集',
        author: '作者',
        category: 'pending',
        exists: false,
        reasons: [long],
        media: { availableNumbers: [2], expected: ['image-0', 'image-1'], missingNumbers: [1] }
      }
    ],
    historySummaries: sequence.map(({ workId }) => ({ runId: workId })),
    sourceOrders: sequence
  };
  const summary = saveBackfillReport(dir, result, () => {});
  for (const section of ['sources', 'attempts', 'historySummaries', 'sourceOrders', 'detail']) {
    const input = { section, ...(section === 'detail' ? { workId: '1' } : {}) };
    const first = readBackfillReport(dir, input, summary);
    assert.ok(first.pages > 1);
    const items = [];
    for (let page = 1; page <= first.pages; page++) {
      const r = readBackfillReport(dir, { ...input, page }, summary);
      assert.ok(Buffer.byteLength(JSON.stringify(r)) < 70 * 1024, section);
      items.push(...r.items);
    }
    assert.equal(items.length, first.total);
    if (section === 'detail')
      assert.equal(
        items
          .filter((x) => x.path[0] === 'reasons')
          .map((x) => x.value)
          .join(''),
        long
      );
    else assert.equal(items.length, 200);
  }
});

test('a cancelled report stops in the middle of hashing a sealed media file', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-backfill-hash-'));
  const file = path.join(dir, 'fixture');
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cancellation = new AbortController(),
    open = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args),
      stream = handle.createReadStream.bind(handle);
    handle.createReadStream = (opts) => {
      const reader = stream(opts);
      reader.once('data', () => cancellation.abort(Error('stopped')));
      return reader;
    };
    return handle;
  });
  await assert.rejects(fileProof(file, cancellation.signal), /stopped|abort/i);
});

test('report authorization retries only transient opening reads and never replays a callback or job', async (t) => {
  const f = await fixture(t);
  const prepare = DatabaseSync.prototype.prepare;
  let remaining = [],
    attempts = 0;
  const sqlError = (errcode) =>
    Object.assign(Error('fixture database contention'), { code: 'ERR_SQLITE_ERROR', errcode });
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (sql === 'PRAGMA application_id') {
      attempts++;
      if (remaining.length) throw remaining.shift();
    }
    return prepare.call(this, sql, ...args);
  });
  remaining = [sqlError(261), sqlError(5)];
  const job = f.call({ action: 'backfill-preview', source: 'older' });
  assert.equal(remaining.length, 0);
  const first = await f.status(job.id);
  assert.equal(first.state, 'done', first.message);
  remaining = [sqlError(261)];
  assert.equal(f.call({ action: 'status', id: job.id }).state, 'done');
  assert.equal(f.call({ action: 'list', kind: 'backfill-preview' }).jobs.length, 1);
  for (const code of [6, 11, 517]) {
    attempts = 0;
    const error = sqlError(code);
    remaining = [error];
    assert.throws(
      () => f.call({ action: 'status', id: job.id }),
      (e) => e === error
    );
    assert.equal(attempts, 1);
  }
  attempts = 0;
  remaining = Array.from({ length: 30 }, () => sqlError(261));
  assert.throws(
    () => f.call({ action: 'status', id: job.id }),
    (e) => e.errcode === 261
  );
  assert.ok(attempts > 1 && attempts < 30);
  remaining = [];
  let calls = 0;
  assert.throws(
    () =>
      f.library.read(() => {
        calls++;
        throw sqlError(261);
      }),
    (e) => e.errcode === 261
  );
  assert.equal(calls, 1);
  f.library.write((db) => db.exec("UPDATE source_account SET uid='43'"));
  remaining = [sqlError(261)];
  assert.throws(() => f.call({ action: 'status', id: job.id }), /账号/);
  assert.equal(remaining.length, 0);
  f.release();
  attempts = 0;
  assert.throws(() => f.call({ action: 'status', id: job.id }), /stale/);
  assert.equal(attempts, 0);
});
