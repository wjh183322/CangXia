import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withHistoryCache } from '../../server/read-store.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import selfsigned from 'selfsigned';
import { createHttpsService } from '../../server/http.mjs';
import { registerReadHandlers } from '../../electron/server-reads.mjs';
import { withWorkFiles } from '../../server/files.mjs';
import { createDownloads } from '../../server/downloads.mjs';
import { createSessionService } from '../../server/session.mjs';
import { jobSummary } from '../../server/read-history.mjs';
import { openLibrary } from '../../server/library.mjs';
import { parseSourcePage, parseSourceDetail } from '../../server/source-parser.mjs';
import { ServerClient } from '../../electron/server-client.mjs';
import { publishMemberships } from '../../server/memberships.mjs';
import {readSnapshot, segmentStore} from './history-shadow.mjs';

const total = { kind: 'total', id: '__all__' },
  folder = { kind: 'collection', id: '77' },
  A = '9007199254740993123';
const tls = selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
  keySize: 2048,
  algorithm: 'sha256'
});
async function fixture(t, { readDelay = 0, downloadOptions, onReadEvidence } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-reads-'));
  const library = openLibrary({ root, mode: 'init' });
  const identity = { uid: '101', authEpoch: randomUUID() };
  library.write((db) =>
    db.prepare('INSERT INTO source_account VALUES(1,?,?,?)').run(identity.uid, 'fixture', randomUUID())
  );
  const calls = [];
  const source = {
    account: () => identity,
    discoverFolders: async () => [{ id: '77', name: '自建夹', count: 1 }],
    async readSourcePage({ source, cursor, signal, count }) {
      calls.push({ source, cursor, count });
      const { ids, next } = await sourceRows(source, cursor, signal, count);
      return parseSourcePage({
        source,
        inputCursor: cursor,
        status: 200,
        observedAt: '2026-11-26T12:00:00Z',
        text: JSON.stringify({
          aweme_list: ids.map((id) => ({
            aweme_id: id,
            item_title: '标题 ' + id,
            ...(source.kind === 'author'
              ? { author: { uid: '88', sec_uid: source.id, nickname: '作者' } }
              : {})
          })),
          has_more: next != null,
          cursor: next ?? '0'
        })
      });
    }
  };
  let sourceRows = () => ({ ids: [A] });
  const downloads = downloadOptions && createDownloads({ library,root,source,...downloadOptions });
  const sessions = createSessionService({ library, source, readDelay, downloads, onReadEvidence });
  const cert = await tls,
    token = 'a'.repeat(48);
  const https = createHttpsService({
    sessions,
    source,
    key: cert.private,
    cert: cert.cert,
    credentials: { A: { accountId: 'family', token } }
  });
  await new Promise((resolve) => https.listen(0, '127.0.0.1', resolve));
  const client = new ServerClient();
  const config = {
    url: 'https://127.0.0.1:' + https.address().port,
    fingerprint: new X509Certificate(cert.cert).fingerprint256,
    deviceId: 'A',
    token
  };
  async function connect() {
    await client.connect(config);
    await client.acquire();
  }
  await connect();
  t.after(async () => {
    client.lock();
    sessions.close();
    await downloads?.close();
    await new Promise((resolve) => https.close(resolve));
    library.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cmd = (kind, payload, operationId = randomUUID()) =>
    client.command({ kind, payload, entityVersion: 0, operationId });
  const start = (source, opts = {}) => cmd('start-read', { source, mode: 'full', ...opts });
  async function done(id) {
    for (let n = 0; n < 500; n++) {
      const result = await client.query('read-job', { jobId: id });
      if (result.status !== 'running') return result;
      await delay(5);
    }
    throw Error('job did not settle');
  }
  return {
    client,
    sessions,
    downloads,
    library,
    source,
    identity,
    calls,
    cmd,
    start,
    done,
    connect,
    rows: (fn) => {
      sourceRows = fn;
    },
    async discover() {
      await client.call('source/folders', {});
      await cmd('add-folders', { ids: ['77'] });
    }
  };
}
test('HTTPS linked reads wait for verified NAS metadata then resume into the selected folder',async t=>{
  let fail=false;
  const f=await fixture(t,{downloadOptions:{
    fetchAsset:async()=>new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64'),{headers:{'Content-Type':'image/png'}}),
    fileHook(name){if(fail && name==='beforeMetadataExchange')throw Object.assign(Error('full'),{code:'ENOSPC'});}
  }});
  f.source.discoverFolders = async () => ['77','78'].map(id => ({id,name:'夹 '+id,count:1}));
  await f.discover();
  f.library.write(db=>{
    db.exec("INSERT INTO download_auth VALUES(1,'fixture')");
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(A,'旧名',JSON.stringify({id:A,name:'旧名',type:'images',author:{nickname:'作者'},images:[{index:0,urls:['https://p3.douyinpic.com/test']}]}));
  });
  await f.cmd('enqueue-download',{workIds:[A],selection:'missing'});
  await f.downloads.run();
  assert.equal(f.downloads.store.resources(A).length,2);
  fail=true;
  const handlers = new Map();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const lock = withWorkFiles(f.downloads.layout, A, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let organizingPolls = 0, archive, stepProgress;
  registerReadHandlers({
    ipc: (key, _scope, fn) => handlers.set(key, fn),
    client: f.client,
    notify(view) {
      if (fail && view.delta && view.collector.readProgress.stage === 'organizing') {
        assert.equal(view.collector.collectionBatch.running, true);
        assert.equal(view.collector.collectionBatch.currentName, '总收藏');
        if (++organizingPolls === 2) {
          archive = view.collector.readProgress.archive;
          stepProgress = view.collector.collectionBatch.archiveProgress;
          release.resolve();
        }
      }
    }
  });
  let blocked;
  try {
    blocked = await handlers.get('sync')({mode:'full', syncCollections:true});
  } finally {
    release.resolve();
    await lock;
  }
  assert.ok(organizingPolls >= 2);
  const original = blocked.collectionReadInfo.__all__.full;
  const batch = blocked.collector.collectionBatch;
  assert.deepEqual(stepProgress,{stepId:original.token,total:1,waiting:1,working:0,completed:0,pending:0});
  assert.deepEqual(archive,{batchId:batch.jobId,total:1,waiting:1,working:0,completed:0,pending:0,reopened:0});
  const ended=await f.client.query('read-job',{jobId:batch.jobId});
  assert.equal(ended.archiveProgress,undefined);
  assert.equal(ended.batchArchiveProgress,undefined);
  assert.equal(batch.status, 'finalizing');
  assert.equal(original.pendingLinkedFolders, 1);
  assert.match(original.reason, new RegExp(A + '.*磁盘空间不足'));
  assert.equal(batch.items[0].message, original.reason);
  assert.equal(batch.message, original.reason);
  assert.equal(f.calls.filter(call=>call.source.kind==='collection').length,0);
  assert.equal(f.library.read(db=>db.prepare("SELECT status FROM read_finalizers WHERE work_id=?").get(A).status),'pending');
  await f.cmd('add-folders', { ids: ['78'] });
  await f.downloads.run();
  fail=false;
  const resumed = await handlers.get('sync')({mode:'full', resume:true, syncCollections:true,
    checkpoint:{jobId:original.batchId,stepId:original.token}});
  const summary = resumed.collector.collectionBatch;
  assert.deepEqual(summary.steps.map(step=>step.scope), ['__all__','77']);
  assert.equal(summary.jobId, batch.jobId);
  assert.equal(summary.steps[0].token, original.token);
  assert.equal(f.calls.filter(call=>call.source.kind==='total').length,1);
  assert.equal(summary.status,'complete',JSON.stringify(summary));
  assert.equal(f.calls.filter(call=>call.source.kind==='collection').length,1);
  assert.deepEqual(f.library.read(db=>db.prepare('SELECT status FROM read_finalizers WHERE work_id=? ORDER BY rowid').all(A)).map(row=>row.status),['complete','complete']);
  const rows=f.downloads.store.resources(A);
  assert.equal(rows.filter(row=>row.kind==='image').length,1);
  const meta=rows.find(row=>row.key==='metadata');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.downloads.layout.media,meta.relative_path))).collectionId,'77');
});

test('resuming a saved linked total with completed folders reads only its unfinished original folder', async t => {
  const f = await fixture(t);
  f.source.discoverFolders = async () => ['77','78','79'].map(id => ({id,name:id,count:1}));
  await f.discover();
  await f.cmd('add-folders', {ids:['78']});
  f.rows(scope => {
    if (scope.id === '78') throw Error('fixture disconnected');
    return {ids:[A]};
  });
  const {jobId} = await f.start(total,{followFolders:true});
  const previous = await f.done(jobId);
  assert.deepEqual(previous.steps.map(s=>s.status),['complete','complete','paused']);
  const checkpoint = {jobId,stepId:previous.steps[0].token};
  // A previous client can leave the completed total selected after resuming only that step.
  f.library.write(db => db.prepare('UPDATE read_batches SET selected_step=? WHERE id=?').run(checkpoint.stepId, jobId));
  await f.cmd('add-folders',{ids:['79']});
  f.rows(()=>({ids:['999']}));
  const offset = f.calls.length, handlers = new Map();
  registerReadHandlers({ipc:(key,_scope,fn)=>handlers.set(key,fn),client:f.client,notify:()=>{}});
  const view = await handlers.get('sync')({mode:'full',resume:true,checkpoint});
  assert.deepEqual(f.calls.slice(offset).map(call=>call.source.id),['78']);
  assert.equal(view.collector.collectionBatch.status,'complete');
  assert.equal(view.collector.collectionBatch.jobId,jobId);
  assert.deepEqual(view.collector.collectionBatch.steps.map(s=>s.token),previous.steps.map(s=>s.token));
});

test('HTTPS linked batch restores each relation and reports one unique work, with durable detail and idempotent start', async (t) => {
  const f = await fixture(t);
  await f.discover();
  const operation = randomUUID(),
    payload = { source: total, mode: 'full', followFolders: ['77'] };
  const first = await f.cmd('start-read', payload, operation);
  assert.deepEqual(await f.cmd('start-read', payload, operation), first);
  assert.equal((await f.done(first.jobId)).status, 'complete');
  for(const key of ['total','folder:'+folder.id]){
    const {revision,scope}=await f.client.query('list-works',{source:key});
    const plan=await f.cmd('preview-removal',{scope:'membership',selection:{source:key,ids:[A],all:false,revision,scope}});
    await f.cmd('confirm-removal',{token:plan.token});
  }
  const next = await f.start(total, { followFolders: ['77'] });
  const batch = await f.done(next.jobId);
  assert.equal(batch.restoredRelations, 2);
  assert.equal(batch.distinctRestoredWorks, 1);
  for (const run of batch.steps) {
    assert.equal(run.added, 0);
    const result = await f.client.query('history-items', { runId: run.token, kind: 'restored', page: 1 });
    assert.equal(result.total, 1);
    assert.equal(result.items[0].workId, A);
    assert.equal(result.items[0].position, 0);
    assert.equal(result.items[0].name, '标题 ' + A);
    const shadow = segmentStore(128);
    try {
      const original = f.library.read(db=>readSnapshot(db,run.token));
      assert.ok(shadow.save(original));
      assert.deepEqual(shadow.restore(run.token),original);
      assert.deepEqual(original.rows,[[A,null,0]]);
      assert.equal((await f.client.query('history-items', {runId:run.token,kind:'restored',page:1})).total,1);
    } finally { shadow.close(); }
  }
});
test('bulk history cache is local, restores after error and respects other budgets', () => {
  const db = new DatabaseSync(':memory:');
  const budget = () => db.prepare('PRAGMA main.cache_size').get().cache_size;
  try {
    db.exec('PRAGMA main.cache_size=-2000; BEGIN IMMEDIATE');
    assert.equal(withHistoryCache(db, budget), -8192);
    assert.equal(budget(), -2000);
    assert.throws(() => withHistoryCache(db, () => {
      assert.equal(withHistoryCache(db, budget), -8192);
      throw Error('interrupted');
    }), /interrupted/);
    assert.equal(budget(), -2000);
    for (const other of [4, -512, -16384]) {
      db.exec('PRAGMA main.cache_size=' + other);
      assert.equal(withHistoryCache(db, budget), other);
      assert.equal(budget(), other);
    }
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
});

test('final ordering only writes members whose position or generation needs correction', async t => {
  const f = await fixture(t);
  f.rows(() => ({ids:['100','200','300']}));
  const job = await f.done((await f.start(total)).jobId);
  f.library.write(db => {
    const run = db.prepare('SELECT * FROM source_read_runs WHERE job_id=?').get(job.steps[0].token);
    db.prepare('UPDATE source_read_items SET baseline=observed WHERE job_id=?').run(run.job_id);
    db.prepare("UPDATE source_members SET order_generation=? WHERE source_id='total' AND work_id='200'").run(run.generation - 1);
    db.exec("UPDATE source_members SET position=1 WHERE source_id='total' AND work_id='300'");
    db.exec(`CREATE TEMP TABLE repositioned(id TEXT);
      CREATE TEMP TRIGGER observe_reorder AFTER UPDATE ON main.source_members
      BEGIN INSERT INTO repositioned VALUES(NEW.work_id); END`);
    const finish = () => publishMemberships(db, run, {}, {refs:[],terminal:true}, new Map());
    finish();
    assert.deepEqual(db.prepare('SELECT id FROM repositioned ORDER BY id').all().map(r => r.id), ['200','300']);
    assert.deepEqual(db.prepare("SELECT work_id FROM source_members WHERE source_id='total' AND order_generation=? ORDER BY position")
      .all(run.generation).map(r => r.work_id), ['100','200','300']);
    db.exec('DELETE FROM repositioned');
    finish();
    assert.equal(db.prepare('SELECT count(*) n FROM repositioned').get().n, 0);
  });
});

test('terminal compaction fixes ties and gaps without moving a newer prefix or borrowing another folder', async t => {
  const f = await fixture(t);
  f.rows(() => ({ids:['100','200','300','400','500']}));
  const job = await f.done((await f.start(total)).jobId);
  f.library.write(db => {
    const run = db.prepare('SELECT * FROM source_read_runs WHERE job_id=?').get(job.steps[0].token);
    const set = db.prepare("UPDATE source_members SET order_generation=?,position=? WHERE source_id='total' AND work_id=?");
    const rows = () => db.prepare("SELECT work_id,position,order_generation FROM source_members WHERE source_id='total' ORDER BY order_generation DESC,position,work_id")
      .all().map(r => [r.work_id,r.position,r.order_generation-run.generation]);
    const finish = () => publishMemberships(db,run,{}, {refs:[],terminal:true},new Map());
    db.prepare('UPDATE source_read_items SET baseline=observed WHERE job_id=?').run(run.job_id);
    db.exec("INSERT INTO source_members VALUES('folder:77','300',9,0)");
    set.run(run.generation+1,7,'500');
    // A count and the first/last position alone cannot detect this gap.
    set.run(run.generation,1,'300');
    finish();
    assert.deepEqual(rows(),[['500',7,1],['100',0,0],['200',1,0],['300',2,0],['400',3,0]]);
    // If two older members did not return, each travels with its right
    // neighbour, even when those neighbours have exchanged places.
    set.run(run.generation-1,0,'100');
    set.run(run.generation-1,2,'300');
    set.run(run.generation,0,'400');
    finish();
    assert.deepEqual(rows(),[['500',7,1],['300',0,0],['400',1,0],['100',2,0],['200',3,0]]);
    assert.equal(db.prepare("SELECT position FROM source_members WHERE source_id='folder:77'").get().position,9);
  });
});

test('terminal merge keeps exact large rowids, removed anchors and later prefixes separate', async t => {
  const f = await fixture(t);
  f.rows(() => ({ids:['1','2','3','4','5','6','7']}));
  const job = await f.done((await f.start(total)).jobId);
  f.library.write(db => {
    const run = db.prepare('SELECT * FROM source_read_runs WHERE job_id=?').get(job.steps[0].token);
    db.prepare(`UPDATE source_read_items SET baseline=CASE WHEN work_id<>'7' THEN observed END
      WHERE job_id=?`).run(run.job_id);
    db.exec("DELETE FROM source_members WHERE source_id='total' AND work_id='2'");
    const set = db.prepare("UPDATE source_members SET rowid=?,order_generation=?,position=? WHERE source_id='total' AND work_id=?");
    const mark = 9007199254740992n;
    set.run(mark,run.generation-1,0,'1');
    set.run(mark+1n,run.generation-1,4,'5');
    set.run(mark+2n,run.generation+1,9,'3');
    set.run(mark+3n,run.generation,0,'7');
    // These positions would tie after conversion to Number, reversing 6 and 4.
    set.run(mark+4n,run.generation,mark,'6');
    set.run(mark+5n,run.generation,mark+1n,'4');
    const order = db.prepare("SELECT work_id,position,order_generation FROM source_members WHERE source_id='total' ORDER BY order_generation DESC,position,work_id");
    order.setReadBigInts(true);
    const rows = () => order.all().map(row => [row.work_id,row.position,Number(row.order_generation)-run.generation]);
    const prior = rows();
    const finish = () => publishMemberships(db,run,{}, {refs:[],terminal:true},new Map());
    db.exec(`SAVEPOINT interruption;
      CREATE TEMP TRIGGER stop_reorder BEFORE UPDATE ON main.source_members WHEN NEW.work_id='1'
      BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
    assert.throws(finish,/interrupted/);
    db.exec('ROLLBACK TO interruption; RELEASE interruption');
    assert.deepEqual(rows(),prior);
    finish();
    assert.deepEqual(rows(),[['3',9n,1],['7',0n,0],['5',1n,0],['6',2n,0],['1',3n,0],['4',4n,0]]);
  });
});

test('a failure after the first terminal update batch rolls back all corrections and versions', async t => {
  const f = await fixture(t);
  const ids = Array.from({length:270}, (_, i) => String(1000 + i * 37 % 270));
  f.rows((_source,cursor) => {
    const offset = Number(cursor), next = offset + 30;
    return {ids:ids.slice(offset,next),next:next < ids.length ? String(next) : null};
  });
  const job = await f.done((await f.start(total)).jobId);
  const run = f.library.write(db => {
    const current = db.prepare('SELECT * FROM source_read_runs WHERE job_id=?').get(job.steps[0].token);
    db.prepare('UPDATE source_read_items SET baseline=observed WHERE job_id=?').run(current.job_id);
    db.prepare("UPDATE source_members SET order_generation=? WHERE source_id='total' AND position>=10")
      .run(current.generation-1);
    return current;
  });
  const inspect = () => f.library.read(db => ({
    revision:db.prepare('SELECT revision FROM catalogue_version').get().revision,
    rows:db.prepare("SELECT work_id,position,order_generation FROM source_members WHERE source_id='total' ORDER BY position").all()
      .map(r => [r.work_id,r.position,r.order_generation])
  }));
  const before = inspect();
  const finish = db => publishMemberships(db,run,{}, {refs:[],terminal:true},new Map());
  let interrupted = false;
  assert.throws(() => f.library.write(db => {
    db.exec(`CREATE TEMP TRIGGER stop_later_batch BEFORE UPDATE ON main.source_members
      WHEN OLD.position=180 BEGIN SELECT RAISE(ABORT,'later batch'); END`);
    try { finish(db); } catch (error) {
      interrupted = db.prepare("SELECT order_generation FROM source_members WHERE position=10 AND source_id='total'").get().order_generation === run.generation;
      throw error;
    }
  }),/later batch/);
  assert.ok(interrupted);
  assert.deepEqual(inspect(),before);
  f.library.write(finish);
  assert.deepEqual(inspect(),{
    revision:before.revision+260,
    rows:ids.map((id,position) => [id,position,run.generation])
  });
});

test('page counters preserve front and fill across duplicates and a resumed full read', async t => {
  const f = await fixture(t);
  f.rows(() => ({ids:['101','102','103']}));
  await f.done((await f.start(total)).jobId);
  f.rows((_source,cursor) => {
    if(cursor==='0') return {ids:['901','902'],next:'20'};
    if(cursor==='20') return {ids:['902','101','903'],next:'40'};
    throw Error('fixture pause after committed pages');
  });
  const {jobId}=await f.start(total);
  const stopped=await f.done(jobId);
  assert.equal(stopped.steps[0].checked,4);
  f.rows((_source,cursor) => {assert.equal(cursor,'40');return {ids:['903','102','904','103']};});
  await f.cmd('control-read',{jobId,action:'resume'});
  const {steps:[done]}=await f.done(jobId);
  assert.deepEqual([done.checked,done.rawCount,done.frontAdded,done.filled,done.existing,done.pages],[7,9,2,2,3,3]);
});

test('page publication keeps the minimum source response interval before the next request', async t => {
  const readDelay = 100;
  const f = await fixture(t, {readDelay});
  let firstResponse;
  let gap;
  f.rows((_source, cursor) => {
    if (cursor === '0') {
      firstResponse = performance.now();
      return {ids:['701'], next:'30'};
    }
    gap = performance.now() - firstResponse;
    return {ids:['702']};
  });
  const job = await f.done((await f.start(total)).jobId);
  assert.equal(job.steps[0].checked, 2);
  assert.ok(gap >= readDelay, `next request after ${gap} ms`);
});

test('an empty terminal page still waits before a following folder',async t=>{
  const readDelay=100;
  const f=await fixture(t,{readDelay});
  await f.discover();
  const started=[];
  f.rows(source=>{
    started.push(performance.now());
    return {ids:source.kind==='total'?[]:['701']};
  });
  const job=await f.done((await f.start(total,{followFolders:['77']})).jobId);
  assert.equal(job.status,'complete');
  assert.deepEqual(job.steps.map(step=>step.checked),[0,1]);
  assert.equal(started.length,2);
  assert.ok(started[1]-started[0]>=readDelay);
});

test('quick requires consent without an anchor, then stops after two contiguous history pages', async (t) => {
  const f = await fixture(t),
    size = 19 * 30;
  f.rows((_s, c) => {
    const start = Number(c);
    return {
      ids: Array.from({ length: 30 }, (_, i) => String(1000 + start + i)),
      next: start + 30 < size ? String(start + 30) : null
    };
  });
  await assert.rejects(f.start(total, { mode: 'quick' }), /确认/);
  const full = await f.done((await f.start(total)).jobId);
  assert.equal(full.steps[0].rawCount, size);
  const quick = await f.done((await f.start(total, { mode: 'quick' })).jobId);
  assert.equal(quick.steps[0].outcome, 'matched');
  assert.equal(quick.steps[0].checked, 60);
  const last = await f.client.query('history-items', { runId: full.steps[0].token, page: 12 });
  assert.equal(last.total, size);
  assert.equal(last.items.length, 20);
});
test('quick history ranks by observation and leaves a gap for an already published tail member', async t => {
  const f = await fixture(t);
  const ids = Array.from({length:120}, (_, i) => String(1000 + i * 37 % 120));
  const pages = list => f.rows((_s, cursor) => {
    const start = Number(cursor), end = start + 30;
    return {ids:list.slice(start,end),next:end < list.length ? String(end) : null};
  });
  pages(ids);
  await f.done((await f.start(total)).jobId);
  pages([ids[100], ...ids]);
  const {steps:[step]} = await f.done((await f.start(total,{mode:'quick'})).jobId);
  assert.equal(step.outcome,'matched');
  assert.equal(step.checked,90);
  f.library.read(db => {
    const read = db.prepare('SELECT work_id,position FROM read_anchors WHERE run_id=? ORDER BY position');
    const ranks = read.all(step.token).map(r => [r.work_id,r.position]);
    const expected = [ids[100],...ids].map((id,i) => [id,i]);
    expected.splice(101,1);
    assert.deepEqual(ranks,expected);
    const items = db.prepare('SELECT work_id,baseline,observed FROM source_read_items WHERE job_id=? ORDER BY baseline');
    assert.deepEqual(items.all(step.token).map(r => [r.work_id,r.baseline,r.observed]),
      ids.map((id,i) => [id,i,i===100 ? 0 : i<89 ? i+1 : null]));
  });
});
test('offline history rejects active or uncertain reads and isolates owners, sources and failed writes', t => {
  const shadow = segmentStore(128);
  t.after(shadow.close);
  const { db, save, restore } = shadow;
  const run = { job_id:'first', uid:'42', source_id:'total', generation:1, job_epoch:1,
    received:1, cursor:null, active:0, mode:'quick', outcome:'matched', status:'complete',
    anchor_run:'prior', superseded:0, hidden:0, buffered:0, pending:0, referenced:0 };
  const original = { run, rows:[[A,0,1]], anchors:[[A,0]] };
  const snapshot = fields => ({ ...original, run:{...run, ...fields} });
  const count = () => db.prepare('SELECT count(*) n FROM blocks').get().n;
  for (const flag of ['active','buffered','pending','referenced','superseded'])
    assert.equal(save(snapshot({[flag]:1})),null);
  for (const status of ['paused','review','finalizing','failed'])
    assert.equal(save(snapshot({status})),null);
  assert.equal(save(snapshot({outcome:'unknown'})),null);
  assert.equal(count(),0);
  assert.equal(save(original).added,3);
  assert.equal(save(snapshot({job_id:'reuse',generation:2})).added,0);
  assert.equal(save(snapshot({job_id:'other-owner',uid:'41'})).added,3);
  assert.equal(save(snapshot({job_id:'other-source',source_id:'collection:77'})).added,3);
  assert.throws(()=>save({...original,anchors:[['88',5]]}),/UNIQUE/);
  assert.equal(count(),9);
  for (const [fault,expected] of [
    ["UPDATE manifests SET data='[]' WHERE run='first'",/damaged manifest/],
    ['DELETE FROM blocks',/damaged block/],
    ["UPDATE blocks SET data='[]'",/damaged block/]
  ]) {
    db.exec('SAVEPOINT corrupt');
    db.exec(fault);
    assert.throws(()=>restore('first'),expected);
    db.exec('ROLLBACK TO corrupt; RELEASE corrupt');
    assert.deepEqual(restore('first'),original);
  }
  const limit = db.prepare('PRAGMA page_count').get().page_count;
  db.exec('PRAGMA max_page_count='+limit);
  const rows = Array.from({length:1000},(_,i)=>[String(BigInt(A)+BigInt(i)),i,null]);
  const next = {...snapshot({job_id:'next'}),rows};
  assert.throws(()=>save(next),err=>err.errcode === 13); // SQLITE_FULL
  assert.equal(count(),9);
  assert.throws(()=>restore('next'),/missing/);
  assert.deepEqual(restore('first'),original);
  db.exec('PRAGMA max_page_count=10000');
  assert.ok(save(next));
  assert.deepEqual(restore('next'),next);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('offline segments preserve duplicate gaps, hidden reads and a matched tail without inventing observations', async t => {
  const f = await fixture(t);
  const ids = Array.from({length:570},(_,i)=>String(BigInt(A)+BigInt(i)));
  function pages(sequence) {
    f.rows((_source,cursor) => {
      const start = Number(cursor);
      return {ids:sequence.slice(start,start+30),next:start+30<sequence.length ? String(start+30) : null};
    });
  }
  const read = async mode => (await f.done((await f.start(total,{mode})).jobId)).steps[0];
  const snapshot = id => f.library.read(db=>readSnapshot(db,id));
  pages(ids);
  const first = await read('full');
  assert.equal(first.checked,570);
  // One returning work moves out of the old suffix. The duplicated page
  // entry creates a hole in observed positions and resets matching.
  pages(['123',ids[420],ids[420],...ids]);
  const quick = await read('quick');
  assert.equal(quick.outcome,'matched');
  const current = snapshot(quick.token);
  assert.equal(current.run.anchor_run,first.token);
  assert.equal(current.rows.find(([id])=>id===ids[0])[2],3);
  assert.equal(current.rows.find(([id])=>id===ids[420])[2],1);
  assert.equal(current.rows.find(([id])=>id===ids[560])[2],null);
  assert.ok(current.anchors.some(([id])=>id===ids[560]));
  assert.equal(current.rows.filter(([,,n])=>n!==null).length,quick.checked);
  assert.equal(current.anchors.filter(([id])=>id===ids[420]).length,1);
  const sample = await read('sample');
  assert.equal(sample.checked,100);
  await f.cmd('clear-read-history',{});
  assert.equal((await f.client.query('history-runs',{})).total,0);
  for (const size of [128,512]) {
    const shadow = segmentStore(size);
    try {
      for(const step of [first,quick,sample]){
        const original = snapshot(step.token);
        assert.equal(original.run.hidden,1);
        assert.ok(shadow.save(original));
        assert.deepEqual(shadow.restore(step.token),original);
      }
      assert.equal(snapshot(sample.token).anchors.length,0);
      assert.deepEqual(snapshot(quick.token),{...current,run:{...current.run,hidden:1}});
    } finally { shadow.close(); }
  }
});

test('a same-account credential rotation fences a late second page and resumes only from committed work',{timeout:12000},async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),reply=Promise.withResolvers();
  f.rows(async(_scope,cursor)=>{
    if(cursor==='0')return {ids:['111'],next:'74'};
    assert.equal(cursor,'74');
    entered.resolve();
    return reply.promise;
  });
  const {jobId}=await f.start(total);
  await entered.promise;
  const committed=()=>f.library.read(db=>db.prepare('SELECT id FROM works ORDER BY id').all().map(r=>r.id));
  assert.deepEqual(committed(),['111']);
  const original=f.identity.authEpoch;
  f.identity.authEpoch=randomUUID();
  reply.resolve({ids:['222']});
  const summary=await f.done(jobId);
  assert.equal(summary.status,'paused');
  assert.deepEqual(committed(),['111']);
  assert.ok(!JSON.stringify(summary).includes(original));
  assert.ok(!JSON.stringify(summary).includes(f.identity.authEpoch));
  f.identity.uid='222';
  await assert.rejects(f.cmd('control-read',{jobId,action:'resume'}));
  assert.equal(f.calls.length,2);
  f.identity.uid='101';
  f.rows((_scope,cursor)=>{
    assert.equal(cursor,'74');
    return {ids:['333']};
  });
  await f.cmd('control-read',{jobId,action:'resume'});
  const end=await f.done(jobId);
  assert.equal(end.steps[0].checked,2);
  assert.deepEqual(committed(),['111','333']);
  assert.deepEqual(f.calls.map(row=>row.cursor),['0','74','74']);
});

test('a manual client cannot claim a background owner or keep a request alive after handing off',{timeout:12000},async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),reply=Promise.withResolvers();
  f.rows(async(_scope,_cursor,signal)=>{
    entered.resolve(signal);
    return reply.promise;
  });
  const grant=f.client.grant;
  const forged={kind:'scheduled',bootId:randomUUID(),generation:grant.generation+1};
  const {jobId}=await f.start(total,{owner:forged,scheduled:true});
  const signal=await entered.promise;
  const row=f.library.read(db=>db.prepare('SELECT owner_boot,owner_generation FROM read_batches WHERE id=?').get(jobId));
  assert.equal(row.owner_boot,grant.bootId);
  assert.equal(row.owner_generation,grant.generation);
  await assert.rejects(f.start(total,{owner:forged}),/已有读取/);
  assert.equal(f.calls.length,1);
  await f.client.release();
  assert.equal(signal.aborted,true);
  await f.connect();
  reply.resolve({ids:['444']});
  assert.equal((await f.done(jobId)).status,'paused');
  assert.deepEqual(f.library.read(db=>db.prepare('SELECT id FROM works').all()),[]);
  assert.equal(f.calls.length,1);
});

test('replaying the same interactive receipt must not abort its own pending archive pass', {timeout:12000},async t=>{
  const f=await fixture(t,{downloadOptions:{fetchAsset:async()=>new Response(
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64'),
    {headers:{'Content-Type':'image/png'}})}});
  f.library.write(db=>{
    db.exec("INSERT INTO download_auth VALUES(1,'fixture')");
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(A,'old',JSON.stringify({
      id:A,name:'old',type:'images',author:{nickname:'old'},images:[{index:0,urls:['https://p3.douyinpic.com/fixture']}]
    }));
  });
  await f.cmd('enqueue-download',{workIds:[A],selection:'missing'});
  await f.downloads.run();
  assert.equal(f.downloads.store.resources(A).length,2);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const archive=f.downloads.archive;
  const run=archive.run.bind(archive);
  let count=0;
  archive.run=async(key,signal,opts)=>{
    count++;
    entered.resolve(signal);
    await resume.promise;
    return run(key,signal,opts);
  };
  const command={kind:'start-read',operationId:randomUUID(),entityVersion:0,payload:{source:total,mode:'full'}};
  try{
    const first=await f.client.call('command',command);
    const signal=await entered.promise;
    assert.equal(f.library.read(db=>db.prepare('SELECT status FROM read_batches WHERE id=?').get(first.jobId).status),'finalizing');
    assert.equal(signal.aborted,false);
    const again=await f.client.call('command',command);
    assert.deepEqual(again,first);
    assert.equal(signal.aborted,false,'receipt replay interrupted its own finalizer');
    resume.resolve();
    let result;
    for(let i=0;i<150;i++){
      result=await f.client.query('read-job',{jobId:first.jobId});
      if(!result.organizing && result.status!=='running')break;
      await delay(10);
    }
    assert.equal(result.status,'complete');
    assert.equal(count,1);
    assert.equal(f.calls.length,1);
  }finally{resume.resolve();}
});

test('replaying an accepted read after a missed wake runs exactly once and real stop still cancels', {timeout:12000}, async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),reply=Promise.withResolvers();
  f.rows(async(_s,_cursor,signal)=>{
    entered.resolve(signal);
    return reply.promise;
  });
  const command={kind:'start-read',operationId:randomUUID(),entityVersion:0,payload:{source:total,mode:'full'}};
  const submit=()=>f.client.call('command',command);
  const sourceSession=f.sessions.sourceSession;
  f.sessions.sourceSession=()=>{throw Error('fixture lost wake after receipt');};
  try{
    assert.throws(()=>f.sessions.command({accountId:'family',deviceId:'A'},f.client.grant,command),/fixture lost wake/);
  }finally{f.sessions.sourceSession=sourceSession;}
  const receipt=await f.client.receipt(command.operationId);
  assert.equal(receipt.operationId,command.operationId);
  assert.equal(f.calls.length,0);
  try{
    assert.deepEqual(await submit(),receipt);
    const signal=await entered.promise;
    assert.deepEqual(await submit(),receipt);
    assert.equal(signal.aborted,false);
    const stop={kind:'control-read',operationId:randomUUID(),entityVersion:0,payload:{action:'stop',jobId:receipt.jobId}};
    const stopped=await f.client.call('command',stop);
    assert.equal(signal.aborted,true);
    assert.equal((await f.done(receipt.jobId)).status,'paused');
    assert.deepEqual(await submit(),receipt);
    assert.equal(f.calls.length,1);
    const resumed=Promise.withResolvers(),finish=Promise.withResolvers();
    f.rows(async(_s,_cursor,signal)=>{resumed.resolve(signal);return finish.promise;});
    try{
      await f.cmd('control-read',{action:'resume',jobId:receipt.jobId});
      const active=await resumed.promise;
      assert.deepEqual(await f.client.call('command',stop),stopped);
      assert.equal(active.aborted,false);
      finish.resolve({ids:['555']});
      assert.equal((await f.done(receipt.jobId)).status,'complete');
      assert.equal(f.calls.length,2);
    }finally{finish.resolve({ids:[]});}
  }finally{reply.resolve({ids:['666']});}
});

test('handoff drops page two already dispatched and resumes the same remote cursor with a new generation', async (t) => {
  const f = await fixture(t),
    entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.rows(async (_s, c) => {
    if (c === '0') return { ids: ['101'], next: '815' };
    entered.resolve();
    await release.promise;
    return { ids: ['777'] };
  });
  const job = await f.start(total);
  await entered.promise;
  await f.client.release();
  await f.connect();
  assert.equal((await f.done(job.jobId)).status, 'paused');
  f.rows((_s, c) => {
    assert.equal(c, '815');
    return { ids: ['888'] };
  });
  const receipt = await f.cmd('control-read', { jobId: job.jobId, action: 'resume' });
  release.resolve();
  const end = await f.done(receipt.jobId);
  assert.equal(end.steps[0].checked, 2);
  assert.deepEqual(
    f.library.read((db) =>
      db
        .prepare('SELECT id FROM works ORDER BY id')
        .all()
        .map((r) => r.id)
    ),
    ['101', '888']
  );
});
test('handoff before dispatching page two keeps its cursor, and reset requires explicit confirmation', async (t) => {
  const f = await fixture(t, { readDelay: 400 });
  f.rows((_s, c) => (c === '0' ? { ids: ['11'], next: '815' } : { ids: ['12'] }));
  const job = await f.start(total);
  assert.equal((await f.client.query('read-job', { jobId: job.jobId })).steps[0].checked, 1);
  await f.client.release();
  await f.connect();
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.cmd('control-read', { jobId: job.jobId, action: 'reset' }), /确认/);
  const reset = await f.cmd('control-read', { jobId: job.jobId, action: 'reset', confirmed: true });
  assert.notEqual(job.jobId, reset.jobId);
  assert.equal((await f.done(reset.jobId)).steps[0].checked, 2);
  assert.deepEqual(
    f.calls.map((c) => c.cursor),
    ['0', '0', '815']
  );
});
test('quick and full have independent checkpoints and resuming a superseded generation preserves newer order', async (t) => {
  const f = await fixture(t);
  let reached = Promise.withResolvers(),
    held = Promise.withResolvers();
  f.rows(async (_s, c) => {
    if (c === '0') return { ids: ['11'], next: '830' };
    reached.resolve();
    await held.promise;
    return { ids: ['99'] };
  });
  const quick = await f.start(total, { mode: 'quick', allowFullScan: true });
  await reached.promise;
  await f.cmd('control-read', { jobId: quick.jobId, action: 'stop' });
  held.resolve();
  f.rows(() => ({ ids: ['21', '11', '22'] }));
  await f.done((await f.start(total)).jobId);
  const info = (await f.client.query('state')).collectionReadInfo.__all__;
  assert.equal(info.quick.canResume, true);
  f.rows((_s, c) => {
    assert.equal(c, '830');
    return { ids: ['22', '21', '23'] };
  });
  await f.cmd('control-read', { jobId: quick.jobId, action: 'resume' });
  const end = await f.done(quick.jobId);
  assert.equal(end.steps[0].outcome, 'end-stale');
  const order = f.library.read((db) =>
    db
      .prepare(
        "SELECT work_id FROM source_members WHERE source_id='total' ORDER BY order_generation DESC,position"
      )
      .all()
      .map((r) => r.work_id)
  );
  assert.deepEqual(order, ['21', '11', '22', '23']);
});
test('resuming a standalone total can follow independently paused folders at their own NAS cursors', async (t) => {
  const f = await fixture(t);
  await f.discover();
  f.rows((_s, c) => {
    if (c === '0') return { ids: ['101'], next: '801' };
    throw Error('fixture stop');
  });
  const main = await f.start(total);
  await f.done(main.jobId);
  const prior = await f.start(folder);
  const partial = await f.done(prior.jobId);
  const offset = f.calls.length;
  f.rows((_s, c) => {
    assert.equal(c, '801');
    return { ids: ['102'] };
  });
  await f.cmd('control-read', { jobId: main.jobId, action: 'resume', followFolders: true });
  const result = await f.done(main.jobId);
  assert.equal(result.steps.length, 2);
  assert.equal(result.status, 'complete');
  assert.equal(result.steps[1].token, partial.steps[0].token);
  assert.deepEqual(
    f.calls.slice(offset).map((c) => [c.source.kind, c.cursor]),
    [
      ['total', '801'],
      ['collection', '801']
    ]
  );
  assert.equal(
    (await f.client.query('read-job', { jobId: prior.jobId })).steps[0].token,
    partial.steps[0].token
  );
});
for (const initial of [true, false]) {
  test('reset total uses newly confirmed folder selection, originally linked=' + initial, async (t) => {
    const f = await fixture(t);
    await f.discover();
    f.rows(() => {
      throw Error('paused');
    });
    const job = await f.start(total, { followFolders: initial ? ['77'] : [] });
    const previous = await f.done(job.jobId);
    f.rows(() => ({ ids: ['101'] }));
    const cmd = {
      jobId: job.jobId,
      stepId: previous.steps[0].token,
      source: total,
      action: 'reset',
      confirmed: true,
      followFolders: initial ? [] : ['77']
    };
    const id = randomUUID();
    const reset = await f.cmd('control-read', cmd, id);
    assert.deepEqual(await f.cmd('control-read', cmd, id), reset);
    assert.deepEqual(
      (await f.done(reset.jobId)).steps.map((s) => s.scope),
      initial ? ['__all__'] : ['__all__', '77']
    );
  });
}
test('resuming the second failed folder reads only that source using the selected checkpoint', async (t) => {
  const f = await fixture(t);
  f.source.discoverFolders = async () => ['77', '78', '79'].map((id) => ({ id, name: id, count: 1 }));
  await f.discover();
  await f.cmd('add-folders', { ids: ['78', '79'] });
  f.rows((s, c) => {
    if (c === '0') return { ids: [s.id], next: '501' };
    throw Object.assign(Error('夹页无效'), { code: 'SOURCE_PAGE_INVALID', status: 409 });
  });
  const job = await f.start(total, { allAdded: true }),
    before = await f.done(job.jobId),
    b = before.steps[1];
  const payload = {
    jobId: job.jobId,
    source: { kind: 'collection', id: '78' },
    stepId: b.token,
    action: 'resume'
  };
  await assert.rejects(f.cmd('control-read', { ...payload, stepId: before.steps[0].token }));
  f.rows(() => ({ ids: ['201'] }));
  const offset = f.calls.length;
  await f.cmd('control-read', payload);
  const after = await f.done(job.jobId);
  assert.deepEqual(
    f.calls.slice(offset).map((c) => [c.source.id, c.cursor]),
    [['78', '501']]
  );
  assert.deepEqual(
    after.steps.map((s) => s.status),
    ['failed', 'complete', 'failed']
  );
});
// Store event references in this fixture's existing transactional table.
// No production receipt or plan data is written by this test helper.
function recordEvidence(db,event){
  assert.ok(db.isTransaction);
  const {phase,stepId,sourceId,batchId,mode}=event;
  assert.deepEqual({stepId,sourceId,batchId,mode},{...db.prepare(
    'SELECT id stepId,source_id sourceId,batch_id batchId,mode FROM read_steps WHERE id=?').get(stepId)});
  if(phase==='page'){
    assert.deepEqual(Object.keys(event).sort(),['batchId','mode','operationId','phase','sourceId','stepId']);
    assert.ok(db.prepare('SELECT result FROM source_page_operations WHERE operation_id=? AND job_id=?').get(event.operationId,stepId).result);
  }else{
    assert.equal(phase,'accepted');
    assert.deepEqual(Object.keys(event).sort(),['archivePending','batchId','mode','outcome','phase','sourceId','stepId']);
    assert.ok(['matched','end'].includes(event.outcome));
  }
  db.prepare("INSERT INTO command_receipts VALUES(?,'fixture-observations','synthetic',?)")
    .run('fixture-'+(event.operationId??stepId),JSON.stringify(event));
}
const evidence=f=>f.library.read(db=>db.prepare(
  "SELECT result FROM command_receipts WHERE account_id='fixture-observations' ORDER BY rowid").all().map(row=>JSON.parse(row.result)));

for(const failureAt of ['page','accepted']){
  test('observation failure rolls back the second page and allows exactly one resume: '+failureAt,async t=>{
    let injected=0;
    const f=await fixture(t,{onReadEvidence(db,event){
      recordEvidence(db,event);
      if(!injected && event.phase===failureAt && db.prepare("SELECT 1 FROM works WHERE id='112'").get()){
        injected++;
        throw Error('fixture rejected observation');
      }
    }});
    f.rows((_s,cursor)=>cursor==='0'?{ids:['111'],next:'72'}:{ids:['112']});
    const {jobId}=await f.start(total);
    const paused=await f.done(jobId);
    assert.equal(injected,1);
    assert.equal(paused.status,'paused');
    assert.equal(paused.steps[0].checked,1);
    const snapshot=()=>f.library.read(db=>({
      works:db.prepare('SELECT id FROM works ORDER BY id').all().map(r=>r.id),
      members:db.prepare('SELECT work_id FROM source_members ORDER BY position').all().map(r=>r.work_id),
      cursor:db.prepare('SELECT cursor FROM source_read_runs').get().cursor,
      committed:db.prepare('SELECT count(*) n FROM source_page_operations WHERE result IS NOT NULL').get().n,
      anchors:db.prepare('SELECT count(*) n FROM read_anchors').get().n
    }));
    assert.deepEqual(snapshot(),{works:['111'],members:['111'],cursor:'72',committed:1,anchors:0});
    assert.deepEqual(evidence(f).map(e=>e.phase),['page']);
    const command={operationId:randomUUID(),entityVersion:0,kind:'control-read',payload:{jobId,action:'resume'}};
    const receipt=await f.client.call('command',command);
    assert.equal((await f.done(jobId)).status,'complete');
    assert.deepEqual(await f.client.call('command',command),receipt);
    assert.deepEqual(snapshot(),{works:['111','112'],members:['111','112'],cursor:null,committed:2,anchors:2});
    assert.deepEqual(evidence(f).map(e=>e.phase),['page','page','accepted']);
    assert.equal(evidence(f).at(-1).archivePending,false);
    assert.deepEqual(f.calls.map(r=>r.cursor),['0','72','72']);
  });
}

test('sample observations are distinct from a formal result and reduced data waits for explicit confirmation',async t=>{
  const f=await fixture(t,{onReadEvidence:recordEvidence});
  await f.done((await f.start(total,{mode:'sample'})).jobId);
  assert.deepEqual(evidence(f).map(e=>[e.mode,e.phase]),[['sample','page']]);
  f.rows(()=>({ids:Array.from({length:30},(_,i)=>String(111+i))}));
  await f.done((await f.start(total)).jobId);
  f.rows(()=>({ids:['111']}));
  const {jobId}=await f.start(total);
  assert.equal((await f.done(jobId)).status,'review');
  const phases=()=>evidence(f).filter(e=>e.batchId===jobId).map(e=>e.phase);
  assert.deepEqual(phases(),['page']);
  await assert.rejects(f.cmd('control-read',{jobId,action:'resume'}));
  assert.deepEqual(phases(),['page']);
  await f.cmd('control-read',{jobId,action:'confirm'});
  assert.equal((await f.done(jobId)).status,'complete');
  assert.deepEqual(phases(),['page','accepted']);
});

test('an accepted source observation does not wait for a pending archive or force registration',async t=>{
  const f=await fixture(t,{onReadEvidence:recordEvidence});
  f.library.write(db=>{
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(A,'fixture',JSON.stringify({id:A}));
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('m',A,'item.png',1,'a'.repeat(64));
  });
  const {jobId}=await f.start(total);
  assert.equal((await f.done(jobId)).status,'finalizing');
  const events=evidence(f);
  assert.deepEqual(events.map(e=>e.phase),['page','accepted']);
  assert.equal(events[1].archivePending,true);
  assert.equal(f.library.read(db=>db.prepare('SELECT status FROM read_finalizers').get().status),'pending');
});

test('an asynchronous evidence writer cannot advance the read cursor',async t=>{
  const f=await fixture(t,{onReadEvidence(db,event){recordEvidence(db,event);return Promise.resolve();}});
  const {jobId}=await f.start(total);
  assert.equal((await f.done(jobId)).status,'paused');
  assert.equal(f.library.read(db=>db.prepare('SELECT cursor FROM source_read_runs').get().cursor),'0');
  assert.deepEqual(evidence(f),[]);
});

test('review of a sharply reduced total preserves history and requires confirmation before followers', async (t) => {
  const f = await fixture(t);
  await f.discover();
  f.rows(() => ({ ids: Array.from({ length: 30 }, (_, i) => String(101 + i)) }));
  await f.done((await f.start(total)).jobId);
  f.rows(() => ({ ids: ['101'] }));
  const job = await f.start(total, { followFolders: ['77'] });
  const review = await f.done(job.jobId);
  assert.equal(review.status, 'review');
  const shadow = segmentStore(128);
  t.after(shadow.close);
  const snapshot = () => f.library.read(db => readSnapshot(db,review.steps[0].token));
  assert.equal(shadow.save(snapshot()),null);
  assert.equal(f.calls.filter((c) => c.source.kind === 'collection').length, 0);
  await assert.rejects(f.cmd('control-read', { jobId: job.jobId, action: 'resume' }), /确认/);
  await f.cmd('control-read', { jobId: job.jobId, action: 'confirm' });
  assert.equal((await f.done(job.jobId)).status, 'complete');
  const confirmed = snapshot();
  assert.ok(shadow.save(confirmed));
  assert.deepEqual(shadow.restore(confirmed.run.job_id),confirmed);
  assert.equal(
    f.library.read(
      (db) => db.prepare("SELECT count(*) n FROM source_members WHERE source_id='total'").get().n
    ),
    30
  );
});
test('author selection commits exactly the requested prefix even if the official page exceeds count, then resumes retained remainder', async (t) => {
  const f = await fixture(t),
    id = 'MS4wLjABsynthetic001';
  f.source.lookupAuthor = async () => ({ id, uid: '88', name: '作者' });
  await f.client.call('source/author', { text: 'https://www.douyin.com/user/' + id });
  f.rows(() => ({ ids: ['101', '102', '103', '104', '105'] }));
  const job = await f.start({ kind: 'author', id }, { mode: 'partial', limit: 2 });
  const part = await f.done(job.jobId);
  assert.equal(part.steps[0].checked, 2);
  assert.equal(part.steps[0].outcome, 'limit');
  assert.equal(part.steps[0].scope, 'author:' + id);
  assert.equal(part.status, 'paused');
  assert.equal(
    f.library.read((db) => db.prepare('SELECT count(*) n FROM works').get().n),
    2
  );
  await f.cmd('control-read', { jobId: job.jobId, action: 'resume', limit: 2 });
  assert.equal((await f.done(job.jobId)).steps[0].checked, 4);
  await f.cmd('control-read', { jobId: job.jobId, action: 'resume', readAll: true });
  const end = await f.done(job.jobId);
  assert.equal(end.status, 'complete');
  assert.equal(end.steps[0].checked, 5);
  assert.equal(f.calls.length, 1);
});
test('required archive handoff, ordinary folder errors, changed UID and new-scope memberships are distinguished', async (t) => {
  const f = await fixture(t);
  f.source.discoverFolders = async () => ['77', '78'].map((id) => ({ id, name: id, count: 1 }));
  await f.discover();
  await f.cmd('add-folders', { ids: ['78'] });
  const first = await f.done((await f.start(total)).jobId);
  assert.equal(first.steps[0].newWorks, 1);
  f.rows((s) => {
    if (s.id === '77')
      throw Object.assign(Error('夹内容不完整'), { status: 409, code: 'SOURCE_PAGE_INVALID' });
    return { ids: [A] };
  });
  const batch = await f.done((await f.start(total, { allAdded: true })).jobId);
  assert.equal(batch.status, 'partial');
  assert.equal(batch.steps[0].status, 'failed');
  assert.equal(batch.steps[1].newWorks, 0);
  assert.equal(batch.steps[1].added, 1);
  f.rows(() => {
    throw Object.assign(Error('账号已变化'), { status: 409, code: 'SOURCE_AUTH' });
  });
  const before = f.calls.length;
  await f.done((await f.start(total, { allAdded: true })).jobId);
  assert.equal(f.calls.length, before + 1);
});
test('directory pagination rejects ambiguous status, cycles and untrusted share redirects', async () => {
  const { discoveryReads, resolveWorkLink } = await import('../../server/read-sources.mjs');
  const { signal } = new AbortController();
  let mode = 'ok',
    requests = [];
  const source = discoveryReads(async (_, request, parse) => {
    const c = new URL(request.url).searchParams.get('cursor');
    requests.push(c);
    return parse({
      status: mode === 'unavailable' ? 503 : 200,
      text: JSON.stringify({
        has_more: mode === 'cycle' || c === '0',
        cursor: mode === 'cycle' ? '0' : '59',
        collects_list: [{ collects_id: c === '0' ? A : '77', collects_name: '夹' }]
      })
    });
  });
  const result = await source.discoverFolders({ signal });
  assert.deepEqual(
    result.map((r) => r.id),
    [A, '77']
  );
  assert.deepEqual(requests, ['0', '59']);
  mode = 'cycle';
  await assert.rejects(source.discoverFolders({ signal }));
  mode = 'unavailable';
  await assert.rejects(source.discoverFolders({ signal }));
  let hops = 0;
  const redirect = async () => {
    hops++;
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } });
  };
  await assert.rejects(resolveWorkLink('https://v.douyin.com/sample', signal, redirect));
  assert.equal(hops, 1);
  assert.equal(
    await resolveWorkLink(
      'https://v.douyin.com/sample',
      signal,
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://www.douyin.com/note/' + A } })
    ),
    A
  );
});
test('old summaries with restoration counts expose only evidence the old log actually stored', async (t) => {
  const f = await fixture(t),
    token = randomUUID();
  f.library.write((db) =>
    db.prepare('INSERT INTO read_legacy_runs VALUES(?,?,?)').run(
      token,
      '2025-10-01',
      JSON.stringify({
        name: '旧资料',
        source: 'collection',
        mode: 'full',
        status: 'complete',
        restored: 3
      })
    )
  );
  const history = await f.client.query('history-runs', { page: 1 });
  assert.equal(history.items[0].restored, 3);
  assert.equal(history.items[0].legacy, true);
  assert.equal(history.items[0].added, undefined);
  const restored = await f.client.query('history-items', { runId: token, kind: 'restored', page: 1 });
  assert.equal(restored.total, 0);
  assert.deepEqual(restored.items, []);
});
test('completed step counts are reusable while linked folder status stays live', async t => {
  const f = await fixture(t);
  await f.discover();
  f.rows(scope => {
    if (scope.id === '77') throw Error('pause the linked folder');
    return {ids:[A]};
  });
  const {jobId} = await f.start(total, {followFolders:['77']});
  await f.done(jobId);
  const completed = new Map();
  let scans = 0;
  const read = () => f.library.read(db => jobSummary({
    prepare(sql) {
      if (sql.includes('count(observed)')) scans++;
      return db.prepare(sql);
    }
  }, jobId, {completed}));
  const first = read();
  assert.equal(first.steps[0].pendingLinkedFolders, 1);
  assert.deepEqual(read(), first);
  assert.equal(scans, 3); // Total once, resumable folder on both reads.
  f.rows(() => ({ids:[A]}));
  await f.cmd('control-read', {jobId,stepId:first.steps[1].token,source:folder,action:'resume'});
  await f.done(jobId);
  const end = read();
  assert.equal(end.steps[0].pendingLinkedFolders, 0);
  assert.equal(end.steps[1].checked, 1);
  assert.deepEqual(end, f.library.read(db => jobSummary(db, jobId)));
  assert.equal(scans, 4);
});
test('clear history preserves resumable runs and freezes completed run counts across later membership changes', async (t) => {
  const f = await fixture(t);
  f.rows((_s, c) => {
    if (c === '0') return { ids: ['11'], next: '90' };
    throw Error('pause');
  });
  const j = await f.start(total);
  await f.done(j.jobId);
  await f.cmd('clear-read-history', {});
  assert.equal((await f.client.query('history-runs', {})).total, 1);
  f.rows(() => ({ ids: ['12'] }));
  await f.cmd('control-read', { jobId: j.jobId, action: 'resume' });
  const r = await f.done(j.jobId);
  assert.equal(r.steps[0].historyCount, 2);
  f.rows(() => ({ ids: ['11', '12', '13'] }));
  await f.done((await f.start(total)).jobId);
  assert.equal((await f.client.query('read-job', { jobId: j.jobId })).steps[0].historyCount, 2);
  await f.cmd('clear-read-history', {});
  assert.equal((await f.client.query('history-runs', {})).total, 0);
});
test('author terminal shrink completes with warning and preserves the prior reliable baseline', async (t) => {
  const f = await fixture(t),
    id = 'MS4wLjABsynthetic001',
    source = { kind: 'author', id };
  f.source.lookupAuthor = async () => ({ id, uid: '88', name: '作者' });
  await f.client.call('source/author', { text: 'https://www.douyin.com/user/' + id });
  f.rows(() => ({ ids: Array.from({ length: 30 }, (_, i) => String(100 + i)) }));
  const base = await f.done((await f.start(source)).jobId);
  f.rows(() => ({ ids: ['110'] }));
  const small = await f.done((await f.start(source)).jobId);
  assert.equal(small.status, 'complete');
  assert.equal(small.steps[0].warning, true);
  assert.equal(small.steps[0].notReturned, 29);
  const newer = await f.done((await f.start(source)).jobId);
  assert.equal(
    f.library.read(
      (db) => db.prepare('SELECT anchor_run FROM read_steps WHERE id=?').get(newer.steps[0].token).anchor_run
    ),
    base.steps[0].token
  );
});
for (const [action, method] of [
  ['folders', 'discoverFolders'],
  ['author', 'lookupAuthor']
]) {
  test(
    'stop cancels ' + action + ' before there is a read job, even when provider finishes late',
    async (t) => {
      const f = await fixture(t),
        entered = Promise.withResolvers(),
        release = Promise.withResolvers();
      let stopped;
      f.source[method] = async ({ signal }) => {
        stopped = signal;
        entered.resolve();
        await release.promise;
        return action === 'author'
          ? { id: 'MS4wLjABsynthetic001', uid: '81', name: 'late' }
          : [{ id: '77', name: 'late' }];
      };
      const operationId = randomUUID();
      await f.client.call('source/begin', { operationId, action });
      const pending = f.client.call('source/' + action, {
        operationId,
        text: 'https://www.douyin.com/user/MS4wLjABsynthetic001'
      });
      await entered.promise;
      const observed = assert.rejects(pending, /停止/);
      await f.client.call('source/stop', { operationId });
      assert.equal(stopped.aborted, true);
      await observed;
      release.resolve();
      await delay(5);
      assert.equal(
        f.library.read((db) => db.prepare('SELECT count(*) n FROM read_sources').get().n),
        0
      );
      await assert.rejects(f.client.call('source/' + action, { operationId }), /停止/);
    }
  );
}
test('active discovery excludes resume, confirm and reset while stop remains available', async (t) => {
  const f = await fixture(t);
  f.rows(() => {
    throw Error('paused');
  });
  const previous = await f.done((await f.start(total)).jobId);
  const operationId = randomUUID();
  await f.client.call('source/begin', { operationId, action: 'folders' });
  for (const action of ['resume', 'reset', 'confirm']) {
    await assert.rejects(
      f.cmd('control-read', { jobId: previous.jobId, action, confirmed: true }),
      /已有来源读取/
    );
  }
  await f.cmd('control-read', { jobId: previous.jobId, action: 'stop' });
  await f.client.call('source/stop', { operationId });
  f.rows(() => ({ ids: ['11'] }));
  await f.cmd('control-read', { jobId: previous.jobId, action: 'resume' });
  assert.equal((await f.done(previous.jobId)).status, 'complete');
});
test('work import is an idempotent NAS job and does not create a favorite relation', async (t) => {
  const f = await fixture(t);
  const url = 'https://www.douyin.com/video/' + A;
  await assert.rejects(f.client.call('source/resolve-work', { text: 'https://evil.invalid/video/' + A }));
  const source = await f.client.call('source/resolve-work', { text: '分享 ' + url });
  assert.deepEqual(source, { kind: 'link', id: A });
  let detailReads = 0;
  f.source.readDetail = async ({ workId }) => {
    detailReads++;
    return parseSourceDetail({
      workId,
      status: 200,
      observedAt: new Date().toISOString(),
      text: JSON.stringify({
        aweme_detail: {
          aweme_id: workId,
          item_title: '分享作品',
          video: { cover: { url_list: ['https://p3.douyinpic.com/private-signature'] } },
          author: { uid: '81', nickname: '样本' }
        }
      })
    });
  };
  const run = await f.done((await f.start(source)).jobId);
  assert.equal(run.status, 'complete');
  assert.equal(run.steps[0].added, 1);
  assert.equal(detailReads, 1);
  assert.equal(
    f.library.read((db) => db.prepare('SELECT count(*) n FROM source_members').get().n),
    0
  );
  const detail = await f.client.query('work-detail', { id: A });
  assert.equal(detail.name, '分享作品');
  assert.doesNotMatch(JSON.stringify(detail), /private-signature/);
  assert.match(
    f.library.read((db) => db.prepare('SELECT body FROM works WHERE id=?').get(A).body),
    /private-signature/
  );
});
test('failed total and required archive finalization never dispatch a linked folder', async (t) => {
  const f = await fixture(t);
  await f.discover();
  f.rows(() => {
    throw Error('offline error');
  });
  const failed = await f.done((await f.start(total, { followFolders: ['77'] })).jobId);
  assert.notEqual(failed.status, 'complete');
  assert.equal(f.calls.filter((c) => c.source.kind === 'collection').length, 0);
  f.rows(() => ({ ids: [A] }));
  await f.done((await f.start(total)).jobId);
  f.library.write((db) =>
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('file', A, 'archive.mp4', 1, 'a'.repeat(64))
  );
  const gated = await f.done((await f.start(total, { followFolders: ['77'] })).jobId);
  assert.equal(gated.status, 'finalizing');
  const child = { jobId: gated.jobId, stepId: gated.steps[1].token, source: folder };
  for (const action of ['reset', 'resume', 'confirm'])
    await assert.rejects(f.cmd('control-read', { ...child, action, confirmed: true }), /总收藏/);
  assert.equal(f.calls.filter((c) => c.source.kind === 'collection').length, 0);
});

test('a sample persists only returned IDs while retaining front, fill and existing classifications',async t=>{
  const f=await fixture(t);
  f.library.write(db=>{
    const work=db.prepare('INSERT INTO works VALUES(?,?,?)');
    const member=db.prepare("INSERT INTO source_members VALUES('total',?,?,0)");
    for(let i=0;i<500;i++){
      const id=String(10000+i);
      work.run(id,id,JSON.stringify({id,name:id}));
      member.run(id,i);
    }
  });
  const stored=id=>f.library.read(db=>db.prepare('SELECT count(*) rows,count(baseline) prior FROM source_read_items WHERE job_id=?').get(id));
  f.rows(()=>({ids:['21000','10000','21001']}));
  const first=(await f.done((await f.start(total,{mode:'sample'})).jobId)).steps[0];
  assert.deepEqual({...stored(first.token)},{rows:3,prior:1});
  assert.deepEqual([first.frontAdded,first.filled,first.existing,first.initialAdded],[1,1,1,0]);
  f.rows(()=>({ids:['21002','21003']}));
  const next=(await f.done((await f.start(total,{mode:'sample'})).jobId)).steps[0];
  assert.deepEqual({...stored(next.token)},{rows:2,prior:0});
  assert.deepEqual([next.hasPrevious,next.frontAdded,next.initialAdded],[true,2,0]);
});

test('stopping after the terminal sample page leaves a completed batch',async t=>{
  const f=await fixture(t,{readDelay:30000});
  const {jobId}=await f.start(total,{mode:'sample'});
  let job;
  for(let i=0;i<100;i++){
    job=await f.client.query('read-job',{jobId});
    if(job.steps[0].status==='complete')break;
    await delay(10);
  }
  assert.equal(job.steps[0].status,'complete');
  assert.equal(job.status,'complete');
  // Also exercise Stop against a persisted terminal step from the old delay window.
  f.library.write(db=>db.prepare("UPDATE read_batches SET status='running' WHERE id=?").run(jobId));
  await f.cmd('control-read',{jobId,action:'stop'});
  const final=await f.client.query('read-job',{jobId});
  assert.equal(final.status,'complete');
  assert.equal(final.steps[0].status,'complete');
  assert.equal(f.calls.length,1);
});

test('total sample reads at most 100 distinct works and preserves an unrelated full checkpoint', async t => {
  const f = await fixture(t);
  await f.discover();
  f.rows(()=>({ids:['1000','900001']}));
  await f.done((await f.start(total)).jobId);
  f.rows((_source,cursor) => {
    if (cursor === '0') return { ids:['900001'], next:'47' };
    throw Error('fixture interruption');
  });
  const prior = await f.start(total);
  assert.equal((await f.done(prior.jobId)).status, 'paused');
  const priorRun = () => f.library.read(db => db.prepare('SELECT r.* FROM source_read_runs r JOIN read_steps s ON s.id=r.job_id WHERE s.batch_id=?').get(prior.jobId));
  const checkpoint = priorRun();
  const shadow = segmentStore(128);
  t.after(shadow.close);
  const snapshot = id => f.library.read(db => readSnapshot(db,id));
  const paused = snapshot(checkpoint.job_id);
  assert.equal(shadow.save(paused),null);
  const dependency = snapshot(paused.run.anchor_run);
  assert.equal(dependency.run.referenced,1);
  assert.equal(shadow.save(dependency),null);
  assert.equal(shadow.db.prepare('SELECT count(*) AS n FROM manifests').get().n,0);
  const calls = f.calls.length;
  f.rows((_source,cursor) => {
    const offset = Number(cursor);
    // A duplicate across pages and a provider that ignores the smaller final request.
    return {ids:Array.from({length:30}, (_,i)=>String(1000+offset+i)), next:String(offset+29)};
  });
  for (const spec of [{source:folder}, {followFolders:true}, {allAdded:true}])
    await assert.rejects(f.start(total,{mode:'sample', ...spec}));
  const sample = await f.start(total,{mode:'sample'});
  let job = await f.done(sample.jobId);
  assert.equal(job.status,'complete', JSON.stringify(job));
  assert.equal(job.steps.length,1);
  assert.equal(job.steps[0].checked,100);
  assert.equal(job.steps[0].notReturned,null);
  assert.equal(job.steps[0].canResume,false);
  assert.deepEqual(f.calls.slice(calls).map(c=>[c.source.kind,c.count]),[['total',30],['total',30],['total',30],['total',12]]);
  assert.deepEqual(priorRun(),checkpoint);
  let state = await f.client.query('state');
  assert.equal(state.collectionReadInfo.__all__.full.canResume,true);
  assert.equal(state.collectionReadInfo.__all__.baselineKnown,true);
  assert.equal(state.collections[0].count,101);
  const first = await f.client.query('list-works',{source:'total'});
  assert.deepEqual(first.ids.slice(0,3),['1000','1001','1002']);
  f.rows(()=>({ids:['1000']}));
  job = await f.done((await f.start(total,{mode:'sample'})).jobId);
  assert.equal(job.status,'complete');
  assert.equal(job.steps[0].checked,1);
  assert.equal(job.steps[0].notReturned,null);
  state = await f.client.query('state');
  assert.equal(state.collectionReadInfo.__all__.baselineKnown,true);
  assert.equal(state.collections[0].count,101);
  assert.deepEqual(priorRun(),checkpoint);

  let dispatched;
  const inFlight = new Promise(resolve => { dispatched = resolve; });
  f.rows(async (_source,cursor,signal) => {
    if (cursor === '0') return {ids:['1700'],next:'1'};
    dispatched();
    await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
    return {ids:['1701']};
  });
  const interrupted = await f.start(total,{mode:'sample'});
  await inFlight;
  await assert.rejects(f.start(total,{mode:'sample'}),/已有读取/);
  await f.cmd('control-read',{jobId:interrupted.jobId,action:'stop'});
  assert.equal((await f.done(interrupted.jobId)).status,'stopped');
  await assert.rejects(f.cmd('control-read',{jobId:interrupted.jobId,action:'resume'}));
  assert.equal((await f.client.query('list-works',{source:'total',filter:{query:'1701'}})).total,0);
  assert.deepEqual(priorRun(),checkpoint);
  f.rows(()=>({ids:[A]}));
  await f.cmd('control-read',{jobId:prior.jobId,action:'resume'});
  await f.done(prior.jobId);
  assert.equal(f.calls.at(-1).cursor,'47');
  const resumed = snapshot(checkpoint.job_id);
  assert.ok(shadow.save(resumed));
  assert.deepEqual(shadow.restore(checkpoint.job_id),resumed);
  const resumedList=await f.client.query('list-works',{source:'total'});
  assert.deepEqual(resumedList.ids.slice(0,3),['1700','1000','1001']);
});
