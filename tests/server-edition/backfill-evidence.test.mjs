import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openLibrary, connect, inspectLayout } from '../../server/library.mjs';
import { sealSource, digest, readCopy } from '../../server/rehearsal-files.mjs';
import { reconcile } from '../../server/legacy-rehearsal.mjs';
import { classifyBackfill } from '../../server/backfill-preview.mjs';
import { collectEvidence } from '../../server/backfill-evidence.mjs';

const uid = '42',
  started = '2026-01-03T00:00:00Z';
const work = (id) => ({ id, name: '作品' + id, type: 'video', images: [] });
function setup(t, kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-backfill-'));
  const dir = (name) => {
    const d = path.join(root, name);
    fs.mkdirSync(d);
    return d;
  };
  const old = dir('old'),
    live = dir('live'),
    database = 'library.sqlite';
  const library = openLibrary({ root: live, mode: 'init' });
  const db = connect(inspectLayout(live), { writable: true });
  const legacy = new DatabaseSync(path.join(old, database));
  t.after(() => {
    legacy.close();
    db.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  db.prepare('INSERT INTO source_account(singleton,uid,nickname) VALUES(1,?,?)').run(uid, '夹具');
  for (const id of ['10', '20', '30'])
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(id, id, JSON.stringify(work(id)));
  for (const id of ['folder:1', 'folder:2'])
    db.prepare('INSERT INTO read_sources VALUES(?,?,?, ?,1,0)').run(id, uid, id, '{}');
  if (kind === 'windows') {
    legacy.exec(`CREATE TABLE local_identity(id,value); INSERT INTO local_identity VALUES(1,'old-windows');
      CREATE TABLE settings(key,value); INSERT INTO settings VALUES('account','{"uid":"42"}');
      CREATE TABLE works(id,body); CREATE TABLE members(collection_id,work_id,rank);
      CREATE TABLE downloads(id,body); CREATE TABLE read_history_runs(id,started_at,body);
      CREATE TABLE read_history_items(session_id,work_id,position,kind,body);`);
    const device = new DatabaseSync(path.join(old, 'device-scope-state.sqlite'));
    device.exec(`CREATE TABLE device_scope_meta(local_id,library_id); INSERT INTO device_scope_meta VALUES('old-windows','unbound');
      CREATE TABLE scope_versions(local_id,library_id,body);CREATE TABLE pending_deletions(local_id,library_id,body);
      CREATE TABLE local_masks(local_id,library_id,work_id,kind,source_id);
      CREATE TABLE held_records(local_id,library_id,scope_key,table_name,record_key);`);
    device.close();
  } else {
    legacy.exec(`CREATE TABLE records(kind,id,body,revision);CREATE TABLE objects(sha,size);
      CREATE TABLE meta(key,value); INSERT INTO meta VALUES('libraryId','"old-nas"'),('schemaVersion','4');
      CREATE TABLE scope_state(work_id,kind,source_id,revision,generation,deleted,operation_id);
      INSERT INTO records VALUES('settings','account','{"value":{"uid":"42"}}',1);`);
  }
  const media = path.join(old, kind === 'windows' ? 'archive' : 'objects');
  const sealed = () => sealSource({ directory: old, kind, database });
  const collect = async (source) => collectEvidence({ db, uid, source: source ?? (await sealed()) });
  return { db, legacy, media, sealed, collect };
}
test('total, folder and author reads of the same work retain independent identities, positions and counts', async (t) => {
  const { db, legacy, sealed, media } = setup(t, 'windows');
  fs.mkdirSync(media);
  legacy.exec(
    'CREATE TABLE collections(id,body); CREATE TABLE read_history_children(batch_id,run_id,position)'
  );
  legacy.prepare('INSERT INTO collections VALUES(?,?)').run('1', JSON.stringify({ id: '1', name: '同名' }));
  const fullReads = [
    ['total', ['10', '20', '30']],
    ['folder:1', ['30', '10', '20']],
    ['author:1', ['20', '30', '10']]
  ];
  for (const id of ['10', '20', '30'])
    legacy.prepare('INSERT INTO works VALUES(?,?)').run(id, JSON.stringify(work(id)));
  for (const [sourceId, ids] of fullReads) {
    step(db, 'read-' + sourceId, sourceId, 'full', 'end', [{ cursor: '0', next: null, works: ids }]);
    ids.forEach((id, i) => db.prepare('INSERT INTO source_members VALUES(?,?,?,0)').run(sourceId, id, i));
  }
  const summaries = [
    ['batch', { scope: '__batch__', source: 'batch' }],
    ['total-child', { scope: '__all__', name: '同名' }],
    ['folder-child', { scope: '1', name: '同名' }],
    ['orphan-folder', { scope: '6', name: '历史夹' }],
    ['author-run', { scope: 'author:1', source: 'author', name: '同名', checked: 60 }],
    ['unknown-run', { scope: '?', name: '同名' }]
  ];
  for (const [run, summary] of summaries) {
    legacy.prepare('INSERT INTO read_history_runs VALUES(?,?,?)').run(run, started, JSON.stringify(summary));
    const pos = ['total-child', 'folder-child', 'author-run'].indexOf(run);
    if (pos !== -1)
      legacy
        .prepare('INSERT INTO read_history_items VALUES(?,?,?,?,?)')
        .run(
          run,
          '10',
          pos,
          'fill',
          JSON.stringify({ id: '10', kind: 'fill', foundAt: started, position: pos })
        );
  }
  legacy.exec("INSERT INTO read_history_children VALUES('batch','total-child',0),('batch','folder-child',1)");
  const source = await sealed(),
    snap = fingerprint(db);
  const report = async (sourceIds) => classifyBackfill(await collectEvidence({ db, source, uid, sourceIds }));
  const all = await report(),
    fact = all.rows.find((r) => r.workId === '10');
  assert.deepEqual(all.summary.sources.map((s) => s.id).sort(), ['folder:1', 'folder:2', 'folder:6', 'total']);
  assert.deepEqual(
    all.sourceOrders
      .filter((r) => r.workId === '10')
      .map((r) => [r.sourceId, r.position])
      .sort(),
    [
      ['folder:1', 1],
      ['total', 0]
    ]
  );
  assert.deepEqual(fact.history.map((h) => [h.sourceId, h.position]).sort(), [
    ['folder:1', 1],
    ['total', 0]
  ]);
  assert.equal(all.summary.historyCoverage.itemCount, 2);
  assert.deepEqual(all.summary.historyCoverage.summaryCounts, {
    total: 1,
    folder: 2,
    batch: 1,
    author: 1,
    unknown: 1
  });
  assert.equal(all.summary.historyCoverage.summaryCount, 4);
  assert.equal(all.summary.sources.find((s) => s.id === 'folder:6').coverage.status, 'insufficient');
  const summary = (id) => all.historySummaries.find((s) => s.runId === id);
  assert.equal(summary('author-run').sourceId, 'author:1');
  assert.equal(summary('author-run').sourceName, '同名');
  assert.equal(fact.sourceState.state, 'unknown');
  assert.equal(summary('author-run').checked, 60);
  assert.equal(summary('unknown-run').sourceKind, 'unknown');
  assert.equal(summary('folder-child').batchId, 'batch');
  assert.equal(summary('folder-child').sourceName, '同名');
  const folder = await report(['folder:1']);
  assert.deepEqual(folder.historySummaries.map((r) => r.runId).sort(), ['batch', 'folder-child']);
  assert.equal(folder.summary.historyCoverage.itemCount, 1);
  assert.deepEqual((await report(['folder:2'])).historySummaries, []);
  assert.equal(fingerprint(db), snap);
});
test('NAS author catalogue summary is identifiable but outside every selected collection', async (t) => {
  const { db, legacy, media, sealed } = setup(t, 'nas');
  fs.mkdirSync(media);
  const id = 'MS4wLjABabcdefgh';
  legacy
    .prepare("INSERT INTO records VALUES('authors',?,?,1)")
    .run(
      id,
      JSON.stringify({ name: '旧作者', readSummary: { count: 50, pages: 2, complete: true, time: started } })
    );
  const source = await sealed();
  const all = classifyBackfill(await collectEvidence({ db, source, uid }));
  assert.equal(all.summary.historyCoverage.summaryCount, 0);
  assert.equal(all.historySummaries.length, 1);
  assert.equal(all.historySummaries[0].sourceId, 'author:' + id);
  assert.equal(all.historySummaries[0].sourceName, '旧作者');
  assert.equal(all.historySummaries[0].count, 50);
  const filtered = classifyBackfill(await collectEvidence({ db, source, uid, sourceIds: ['total'] }));
  assert.equal(filtered.historySummaries.length, 0);
});

function fileOnlySeal({ directory, kind, database, media, device, files }) {
  const manifest = { version: 1, kind, database, media, device, files };
  return { directory, ...manifest, seal: digest(JSON.stringify(manifest)) };
}
function fingerprint(db) {
  return digest(
    JSON.stringify(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .all()
        .map(({ name }) => [name, db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all()])
    )
  );
}
function step(
  db,
  id,
  source,
  mode,
  outcome,
  pages,
  { status = 'complete', batchStatus = 'complete', start = started, account = uid } = {}
) {
  db.prepare(
    'INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES(?,?,?, ?,1,?,?)'
  ).run('batch-' + id, uid, 'epoch', 'boot', batchStatus, start);
  db.prepare(
    'INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status,outcome) VALUES(?,?,0,?,?,?,?,?)'
  ).run(id, 'batch-' + id, source, source, mode, status, outcome);
  const received = pages.reduce((n, p) => n + p.works.length, 0);
  db.prepare(
    'INSERT INTO source_read_runs(job_id,job_epoch,auth_epoch,uid,source_id,active,cursor,received) VALUES(?,?,?, ?,?,0,NULL,?)'
  ).run(id, pages.length, 'epoch', account, source, received);
  let position = 0;
  for (const [i, p] of pages.entries()) {
    const refs = p.works.map((workId, rank) => ({ workId, rank }));
    db.prepare('INSERT INTO source_page_operations VALUES(?,?,?,?,?,0,?,?,?,?,0)').run(
      id + i,
      id,
      i + 1,
      'epoch',
      p.cursor,
      'a'.repeat(64),
      refs.length,
      JSON.stringify(refs),
      JSON.stringify({ savedCursor: p.next })
    );
    for (const { workId, rank } of refs)
      db.prepare('INSERT OR IGNORE INTO source_read_items(job_id,work_id,observed) VALUES(?,?,?)').run(
        id,
        workId,
        position + rank
      );
    position += refs.length;
  }
}
test('one sealed NAS and one snapshot distinguish completed source epochs, bounded samples, baseline and summaries', async (t) => {
  const { db, legacy, media, sealed, collect } = setup(t, 'nas');
  fs.mkdirSync(media);
  const record = (k, id, b) =>
    legacy.prepare('INSERT INTO records VALUES(?,?,?,1)').run(k, id, JSON.stringify(b));
  for (const id of ['10', '20', '30']) record('works', id, work(id));
  record('collections', '1', {
    name: '夹一',
    readSummary: { count: 12, pages: 1, complete: true, time: started }
  });
  record('members', '1:10', { collectionId: '1', workId: '10', rank: 0 });
  record('members', '1:20', { collectionId: '1', workId: '20', rank: null });
  record('members', '1:30', null);
  step(
    db,
    'full',
    'folder:1',
    'full',
    'end',
    [
      { cursor: '0', next: '55', works: ['10'] },
      { cursor: '55', next: null, works: ['30'] }
    ],
    { batchStatus: 'partial' }
  );
  db.prepare("INSERT INTO source_read_items VALUES('full','20',1,NULL)").run();
  const sample = Array.from({ length: 100 }, (_, i) => String(1000 + i));
  for (const id of sample) db.prepare('INSERT INTO works VALUES(?,?,?)').run(id, id, JSON.stringify(work(id)));
  step(db, 'sample', 'folder:1', 'sample', 'sample-limit', [{ cursor: '0', next: null, works: sample }], {
    start: '2026-01-04'
  });
  step(db, 'quick', 'folder:2', 'quick', 'matched', [{ cursor: '0', next: null, works: ['20'] }]);
  step(db, 'foreign', 'folder:2', 'full', 'end', [{ cursor: '0', next: null, works: ['30'] }], {
    account: '77'
  });
  step(db, 'wrong-epoch', 'folder:2', 'full', 'end', [{ cursor: '0', next: null, works: ['30'] }]);
  db.exec("UPDATE source_page_operations SET auth_epoch='another-session' WHERE job_id='wrong-epoch'");
  step(db, 'no-head', 'folder:2', 'full', 'end', [{ cursor: '17', next: null, works: ['30'] }]);
  db.prepare("INSERT INTO source_members VALUES('folder:1','20',0,2)").run();
  db.prepare("INSERT INTO membership_removals VALUES('folder:1','20',1,2),('folder:1','30',2,1)").run();
  db.prepare("INSERT INTO entity_versions VALUES('tags:20',1)").run();
  const source = await sealed(),
    before = fingerprint(db);
  const evidence = await collect(source),
    one = evidence.sources.find((s) => s.id === 'folder:1'),
    two = evidence.sources.find((s) => s.id === 'folder:2');
  assert.equal(one.coverage.runId, 'full');
  assert.equal(one.coverage.status, 'complete');
  assert.deepEqual(one.observedOrder, ['10', '30']);
  assert.deepEqual(one.visibleOrder, ['20']);
  assert.deepEqual(one.oldOrder, ['10']);
  assert.equal(two.coverage.status, 'insufficient');
  assert.deepEqual(two.observedOrder, []);
  assert.equal(one.coverage.attempts.find((a) => a.runId === 'sample').reason, 'sample');
  assert.equal(evidence.works.find((w) => w.id === '20').oldMemberships[0].position, null);
  assert.ok(
    evidence.works
      .find((w) => w.id === '30')
      .deletions.some((d) => d.scope === 'membership' && d.sourceId === 'folder:1')
  );
  assert.equal(
    evidence.historySummaries.some((s) => s.sourceId === 'folder:1' && s.summary.count === 12),
    true
  );
  const active = evidence.works.find((w) => w.id === '20');
  assert.equal(active.currentTagsVersion, 1);
  assert.deepEqual(active.currentTags, []);
  assert.ok(!active.deletions.some((d) => d.origin === 'current'));
  assert.ok(
    evidence.works
      .find((w) => w.id === '30')
      .deletions.some((d) => d.origin === 'current' && d.scope === 'membership')
  );
  assert.ok(evidence.works.every((w) => w.history.length === 0));
  assert.equal((await sealed()).seal, source.seal);
  assert.equal(fingerprint(db), before);
  await assert.rejects(collectEvidence({ db, source, uid: '7' }), /账号/);
});
test('Windows preserves dated item evidence, distinguishes an absent archive and rejects newly mixed bytes', async (t) => {
  const { legacy, media, sealed, collect } = setup(t, 'windows');
  legacy.prepare('INSERT INTO works VALUES(?,?)').run('10', JSON.stringify(work('10')));
  legacy.exec("INSERT INTO members VALUES('__all__','10',3)");
  legacy
    .prepare('INSERT INTO read_history_runs VALUES(?,?,?)')
    .run('child', started, JSON.stringify({ scope: '__all__', checked: 20 }));
  legacy
    .prepare('INSERT INTO read_history_items VALUES(?,?,?,?,?)')
    .run('child', '10', 2, 'fill', JSON.stringify({ id: '10', kind: 'fill', position: 2, foundAt: started }));
  const missing = await sealed();
  const first = await collect(missing),
    w = first.works.find((w) => w.id === '10');
  assert.equal(w.archiveVerified, false);
  assert.equal(w.history[0].sourceId, 'total');
  assert.equal(w.history[0].foundAt, started);
  fs.writeFileSync(media, '此位置不是可读的文件夹');
  await assert.rejects(collect(), /目录/);
  fs.unlinkSync(media);
  fs.mkdirSync(media);
  const empty = await sealed();
  assert.equal(missing.mediaRootPresent, false);
  assert.equal(empty.mediaRootPresent, true);
  await assert.rejects(collect(missing), /封存/);
  const oldSeal = fileOnlySeal(empty);
  assert.equal((await collect(oldSeal)).works.find((w) => w.id === '10').archiveVerified, false);
  assert.equal((await collect(empty)).works.find((w) => w.id === '10').archiveVerified, true);
  fs.writeFileSync(path.join(media, 'unknown.bin'), 'mixed');
  await assert.rejects(collect(empty), /封存/);
  assert.equal((await collect()).works.find((w) => w.id === '10').archiveVerified, false);
});
test('unreachable sealed media is distinct from missing files or a changed seal', async (t) => {
  const { media, sealed, collect } = setup(t, 'nas');
  fs.mkdirSync(media);
  const source = await sealed(),
    readdir = fs.readdirSync;
  assert.equal(source.mediaRootPresent, true);
  const stub = t.mock.method(fs, 'readdirSync', function (target, ...args) {
    if (target === media)
      throw Object.assign(Error('fixture NAS permission denied'), { code: 'EACCES', path: media });
    return readdir.call(this, target, ...args);
  });
  await assert.rejects(
    collect(source),
    (e) => e.code === 'BACKFILL_SOURCE_UNAVAILABLE' && !e.message.includes(media)
  );
  stub.mock.restore();
  await assert.rejects(
    collect({ ...source, seal: 'a'.repeat(64) }),
    (e) => e.code !== 'BACKFILL_SOURCE_UNAVAILABLE' && /封存/.test(e.message)
  );
});
test('NAS verifies actual format and index, including an independently stored preview image', async (t) => {
  const { db, legacy, media, sealed, collect } = setup(t, 'nas');
  fs.mkdirSync(media);
  const record = (k, id, b) =>
    legacy.prepare('INSERT INTO records VALUES(?,?,?,1)').run(k, id, JSON.stringify(b));
  const object = (b) => {
    const sha = digest(b);
    fs.writeFileSync(path.join(media, sha), b);
    legacy.prepare('INSERT INTO objects VALUES(?,?)').run(sha, b.length);
    return { size: b.length, sha256: sha };
  };
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'base64'
  );
  const png = object(bytes),
    bad = object(Buffer.alloc(600));
  const mediaRoot = path.join(path.dirname(db.location()), 'media');
  fs.writeFileSync(path.join(mediaRoot, 'verified.png'), bytes);
  db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('ok', '10', 'verified.png', png.size, png.sha256);
  db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,1)').run('ok', 'cover', 'image', 'image/png');
  db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('gone', '10', 'gone.png', png.size, png.sha256);
  db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,1)').run('gone', 'image-0', 'image', 'image/png');
  record('works', '10', { ...work('10'), backupCover: { ...png, file: '未标格式的封面.bin' } });
  record('works', '20', work('20'));
  record('downloads', '20', {
    home: { kind: 'collection', id: '__all__', folder: '旧', workFolder: '作品' },
    state: 'complete',
    requiredKeys: ['video'],
    assets: [{ key: 'video', kind: 'video', file: '坏.mp4', ...bad }]
  });
  for (const id of ['10', '20'])
    record('members', '__all__:' + id, { collectionId: '__all__', workId: id, rank: Number(id) });
  record('works', '30', work('30'));
  record('downloads', '30', {
    home: { kind: 'collection', id: '__all__', folder: '旧', workFolder: '无文件' },
    state: 'complete',
    requiredKeys: ['video'],
    assets: [{ key: 'video', kind: 'video', file: '找不到.mp4', size: 100, sha256: 'f'.repeat(64) }]
  });
  const e = await collect(),
    w = (id) => e.works.find((x) => x.id === id);
  assert.deepEqual(
    w('10').currentAssets.map((a) => a.key),
    ['cover']
  );
  assert.equal(w('10').currentMediaIssues.length, 1);
  assert.equal(w('30').assets[0].status, 'missing');
  assert.equal(w('30').archiveVerified, true);
  const historic = await collect(fileOnlySeal(await sealed()));
  assert.equal(historic.works.find((w) => w.id === '30').archiveVerified, true);
  assert.ok(
    w('10').assets.some((a) => a.key === 'thumbnail' && a.sha256 === png.sha256 && a.status === 'verified')
  );
  assert.ok(w('20').assets.some((a) => a.key === 'video' && a.status === 'invalid'));
  assert.equal(w('20').archiveVerified, false);
  const open = fs.promises.open;
  let unrelatedReads = 0;
  t.mock.method(fs.promises, 'open', function (file, ...args) {
    if (file === path.join(mediaRoot, 'verified.png')) unrelatedReads++;
    return open.call(this, file, ...args);
  });
  record('collections', '2', { name: '夹二' });
  record('members', '2:20', { collectionId: '2', workId: '20', rank: 0 });
  const scoped = await collectEvidence({ source: await sealed(), db, uid, sourceIds: ['folder:2'] });
  assert.deepEqual(
    scoped.works.map((w) => w.id),
    ['20']
  );
  assert.equal(unrelatedReads, 0);
});

test('selected current collection membership includes old supplemental content and excludes unrelated records', async (t) => {
  const { legacy, db, media, sealed } = setup(t, 'nas');
  fs.mkdirSync(media);
  const record = (k, id, b) =>
    legacy.prepare('INSERT INTO records VALUES(?,?,?,1)').run(k, id, JSON.stringify(b));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'base64'
  );
  const sha = digest(png);
  fs.writeFileSync(path.join(media, sha), png);
  legacy.prepare('INSERT INTO objects VALUES(?,?)').run(sha, png.length);
  record('works', '10', { ...work('10'), backupCover: { size: png.length, sha256: sha, file: '旧.png' } });
  record('local_tags', '10', { tags: ['旧标签'] });
  record('works', '20', work('20'));
  const author = 'MS4wLjABabcdefgh';
  record('author_members', author + ':20', { authorId: author, workId: '20', position: 0, hidden: false });
  record('works', '30', null);
  db.exec("INSERT INTO source_members VALUES('total','10',0,0),('folder:2','10',0,0),('folder:1','30',0,0)");
  const video = fs.readFileSync(new URL('./fixtures/media-preview.mp4', import.meta.url));
  fs.writeFileSync(path.join(path.dirname(db.location()), 'media', 'current.mp4'), video);
  db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('current', '10', 'current.mp4', video.length, digest(video));
  db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,1)').run('current', 'video', 'video', 'video/mp4');
  for (const sourceId of ['total', 'folder:2']) {
    const evidence = await collectEvidence({ db, uid, source: await sealed(), sourceIds: [sourceId] });
    assert.deepEqual(evidence.works.map((w) => w.id), ['10']);
    const [r] = classifyBackfill(evidence).rows;
    assert.deepEqual(r.tags.onlyOld, ['旧标签']);
    assert.equal(r.tags.category, 'eligible');
    assert.equal(r.media.files.find((f) => f.key === 'thumbnail').category, 'eligible');
    assert.equal(r.media.files.find((f) => f.key === 'video').category, 'existing');
  }
});
test('video evidence requires a dimensioned video track in both libraries', async (t) => {
  const { legacy, db, media, collect } = setup(t, 'nas');
  fs.mkdirSync(media);
  const currentRoot = path.join(path.dirname(db.location()), 'media');
  for (const [id, filename] of [['10', 'generic-audio.m4a'], ['20', 'media-preview.mp4']]) {
    const bytes = fs.readFileSync(new URL('./fixtures/' + filename, import.meta.url));
    const sha = digest(bytes);
    fs.writeFileSync(path.join(media, sha), bytes);
    fs.writeFileSync(path.join(currentRoot, filename), bytes);
    legacy.prepare('INSERT INTO objects VALUES(?,?)').run(sha, bytes.length);
    const record = (kind, value) =>
      legacy.prepare('INSERT INTO records VALUES(?,?,?,1)').run(kind, id, JSON.stringify(value));
    record('works', work(id));
    record('downloads', {
      home: { kind: 'collection', id: '__all__', folder: '总', workFolder: id },
      requiredKeys: ['video'],
      assets: [{ key: 'video', kind: 'video', file: '原.mp4', sha256: sha, size: bytes.length }]
    });
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run(id, id, filename, bytes.length, sha);
    db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,1)').run(id, 'video', 'video', 'video/mp4');
  }
  const { works } = await collect();
  const audio = works.find((w) => w.id === '10'), video = works.find((w) => w.id === '20');
  assert.equal(audio.assets[0].status, 'invalid');
  assert.equal(audio.currentAssets.length, 0);
  assert.equal(audio.currentMediaIssues.length, 1);
  assert.equal(video.assets[0].status, 'verified');
  assert.equal(video.currentAssets[0].key, 'video');
});

test('the grant guard can interrupt an active private SQLite row scan', async (t) => {
  const { legacy, sealed } = setup(t, 'nas');
  const insert = legacy.prepare("INSERT INTO records VALUES('works',?,?,1)");
  legacy.exec('BEGIN');
  for (let i = 1; i <= 600; i++) insert.run(String(i), JSON.stringify(work(String(i))));
  legacy.exec('COMMIT');
  let seen = 0;
  await assert.rejects(
    reconcile([await sealed()], uid, {
      onEvidence(row) { if (row.type === 'work') seen++; },
      guard() { if (seen >= 3) throw Error('lost grant during rows'); }
    }),
    /lost grant during rows/
  );
  assert.ok(seen >= 3 && seen < 300, 'scan should stop before reading the entire table');
});
test('cancellation during private database hashing closes and removes scratch before reading SQLite', async (t) => {
  const { sealed } = setup(t, 'nas'), source = await sealed();
  const open = fs.promises.open.bind(fs.promises), cancel = new AbortController();
  let scratch;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (path.basename(file) === 'copy.sqlite') {
      scratch = path.dirname(file);
      const read = handle.createReadStream.bind(handle);
      handle.createReadStream = (options) => {
        const stream = read(options);
        stream.once('data', () => cancel.abort(Error('cancelled hash')));
        return stream;
      };
    }
    return handle;
  });
  await assert.rejects(
    readCopy(source, source.database, () => assert.fail('unexpected SQLite read'), { signal: cancel.signal }),
    /abort|cancelled hash/i
  );
  assert.ok(scratch);
  assert.equal(fs.existsSync(scratch), false);
});
test('an interrupted source database copy stops reading and discards the partial file', async (t) => {
  const { legacy, sealed } = setup(t, 'nas');
  legacy.exec('CREATE TABLE padding(bytes); INSERT INTO padding VALUES(zeroblob(1048576))');
  const source = await sealed(), cancel = new AbortController();
  const read = fs.createReadStream.bind(fs);
  const write = fs.createWriteStream.bind(fs);
  let bytes = 0, scratch;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = read(file, options);
    stream.on('data', (chunk) => {
      bytes += chunk.length;
      cancel.abort();
    });
    return stream;
  });
  t.mock.method(fs, 'createWriteStream', (file, options) => {
    scratch = path.dirname(file);
    return write(file, options);
  });
  await assert.rejects(
    readCopy(source, source.database, () => assert.fail('unexpected SQLite read'), { signal: cancel.signal }),
    /abort/i
  );
  assert.ok(bytes > 0 && bytes < 1048576);
  assert.ok(scratch);
  assert.equal(fs.existsSync(scratch), false);
});
