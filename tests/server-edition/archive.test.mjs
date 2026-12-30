import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLibrary } from '../../server/library.mjs';
import { archiveRevision, assertResourceCurrent, ensureHome, registeredAssetProof, resolveResource, withWorkFiles } from '../../server/files.mjs';
import { saveWorks } from '../../server/read-store.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseSourceDetail, parseSourcePage } from '../../server/source-parser.mjs';
import { createDownloads } from '../../server/downloads.mjs';
import { createSessionService } from '../../server/session.mjs';
import { registerCatalogueHandlers } from '../../electron/server-ipc.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const small = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64'
);
const album = {
  id: '71',
  name: '旧标题',
  type: 'images',
  author: { nickname: '作者' },
  images: [{ index: 0, urls: ['https://p3.douyinpic.com/img'] }]
};
function fixture(t, work, options = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'cx-archive-'));
  const library = openLibrary({ root, mode: 'init' });
  library.write((db) => {
    db.exec(
      "INSERT INTO source_account VALUES(1,'42','fixture','profile'); INSERT INTO download_auth VALUES(1,'fixture')"
    );
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(work.id, work.name, JSON.stringify(work));
    db.prepare("INSERT INTO source_members VALUES('total',?,0,0)").run(work.id);
  });
  const source = { account: () => ({ uid: '42', authEpoch: 'fixture' }), ...options.source };
  let downloads, session, grant;
  const who = { accountId: 'fixture', deviceId: 'pc' };
  const query = (kind, payload) => session.query(who, grant, { kind, payload });
  const command = (kind, payload, entityVersion = 0, operationId = randomUUID()) =>
    session.command(who, grant, { kind, payload, operationId, entityVersion });
  const ipc = {};
  function start() {
    downloads = createDownloads({
      root,
      library,
      source,
      fetchAsset: async () => new Response(small, { headers: { 'Content-Type': 'image/png' } }),
      ...options
    });
    const sessionLibrary=options.sessionLibrary?.(library) ?? library;
    session = createSessionService({ library:sessionLibrary, source, downloads, readDelay: 0 });
    grant = session.acquire(who, { deviceId: 'pc', instanceId: randomUUID(), operationId: randomUUID() });
    registerCatalogueHandlers({
      ipc: (name, scope, fn) => (ipc[name] = fn),
      client: { query, command: (cmd) => session.command(who, grant, JSON.parse(JSON.stringify(cmd))) }
    });
  }
  async function close() {
    session.close();
    await downloads.close();
  }
  start();
  t.after(async () => {
    await close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const rows = () => downloads.store.resources(work.id);
  const file = (key) => path.join(downloads.layout.media, rows().find((r) => r.key === key).relative_path);
  const info = () => JSON.parse(fs.readFileSync(file('metadata')));
  const state = (id) => query('download-page', { tab: 'all' }).jobs.find((j) => j.id === id);
  return {
    root,
    library,
    ipc,
    discover: () => session.sourceOperation(who, grant, 'folders', {}),
    start,
    close,
    command,
    query,
    file,
    info,
    state,
    rows,
    get d() {
      return downloads;
    }
  };
}

test('a combined read publishes the total JSON before the folder and finishes with its latest JSON', async t => {
  const times = ['2026-12-01T12:00:00.000Z', '2026-12-02T12:00:00.000Z'];
  const reads = [], randomEpoch = randomUUID();
  const f = fixture(t, album, { source: {
    account: () => ({ uid: '42', authEpoch: randomEpoch }),
    async readSourcePage({ source, cursor }) {
      const folder = source.kind === 'collection';
      if (folder) assert.equal(f.info().checkedAt, times[0]);
      reads.push(source.kind);
      return parseSourcePage({
        source, inputCursor: cursor, status: 200, observedAt: times[Number(folder)],
        text: JSON.stringify({ aweme_list: [{ aweme_id: album.id, desc: album.name }], has_more: 0, cursor: '0' })
      });
    }
  } });
  f.library.write(db => db.exec("INSERT INTO read_sources VALUES('folder:88','42','自建夹','{}',1,0)"));
  f.ipc.download([album.id], { scope: 'missing' });
  await f.d.run();
  const { jobId } = f.command('start-read', { source: { kind: 'total', id: '__all__' }, mode: 'full', followFolders: ['88'] });
  const deadline = Date.now() + 15000;
  let summary = f.query('read-job', { jobId });
  while ((summary.running || summary.organizing) && Date.now() < deadline) {
    await delay(20);
    summary = f.query('read-job', { jobId });
  }
  assert.deepEqual(summary.steps.map(step => step.status), ['complete', 'complete']);
  assert.deepEqual(reads, ['total', 'collection']);
  assert.equal(f.info().checkedAt, times[1]);
  assert.equal(f.info().collectionId, '88');
  assert.deepEqual(fs.readFileSync(f.file('image-0')), small);
});

async function linkedArchiveFixture(t, options = {}) {
  const positions=options.positions ?? [1,0,2,3,1];
  const sources=positions.map((_,i)=>i?'folder:'+(80+i):'total');
  const observed=sources.map((_,i)=>{
    const ids=Array.from({length:positions[i]+1},(_,k)=>String(100000+i*10000+k));
    ids.splice(positions[i],0,album.id);
    return ids;
  });
  const calls=[];
  let requests=0;
  const identity={uid:'42',authEpoch:randomUUID()};
  const f=fixture(t,album,{
    fileHook:options.fileHook,
    sessionLibrary:options.sessionLibrary,
    fetchAsset:async()=>{
      requests++;
      return new Response(small,{headers:{'Content-Type':'image/png'}});
    },
    source:{
      account:()=>identity,
      async readSourcePage({source,cursor}) {
        const key=source.kind==='total'?'total':'folder:'+source.id;
        const i=sources.indexOf(key);
        const start=Number(cursor),end=start+30;
        calls.push([key,start]);
        await options.beforePage?.(key,start);
        const rows=observed[i].slice(start,end).map(id=>({
          aweme_id:id,desc:id===album.id?(i>=2?'最新说明':album.name):id
        }));
        return parseSourcePage({source,inputCursor:cursor,status:200,observedAt:'2026-12-01T12:00:00.000Z',
          text:JSON.stringify({aweme_list:rows,has_more:end<observed[i].length?1:0,cursor:String(end)})});
      }
    }
  });
  f.library.write(db=>{
    const add=db.prepare("INSERT INTO read_sources VALUES(?,'42',?,'{}',1,0)");
    for(const key of sources.slice(1)) add.run(key,'自建夹'+key.slice(7));
  });
  f.ipc.download([album.id],{scope:'missing'});
  await f.d.run();
  const original=f.file('image-0');
  const backup=path.join(f.d.layout.media,'saved-image');
  async function done(jobId){
    const deadline=Date.now()+30000;
    for (;;) {
      const job=f.query('read-job',{jobId});
      if (!job.running && !job.organizing) return job;
      if (Date.now()>deadline) throw Error('Linked read timeout');
      await delay(20);
    }
  }
  async function read(mode='full',extra={}) {
    const {jobId}=f.command('start-read',{source:{kind:'total',id:'__all__'},mode,followFolders:true,...extra});
    return done(jobId);
  }
  const orders=()=>f.library.read(db=>sources.map(source=>db.prepare(
    'SELECT work_id FROM source_members WHERE source_id=? ORDER BY order_generation DESC,position,work_id'
  ).all(source).map(r=>r.work_id)));
  const pending=()=>f.library.read(db=>db.prepare(
    "SELECT count(*) n FROM read_finalizers WHERE status='pending' AND work_id='71'").get().n);
  return {f,observed,orders,pending,read,done,calls,identity,original,backup,requests:()=>requests};
}

test('five real linked reads keep their own anchors and repair one missing file without re-reading', async t=>{
  const x=await linkedArchiveFixture(t,{positions:[1257,35,81,4,18]});
  const {f}=x;
  const downloads=x.requests();
  fs.renameSync(x.original,x.backup);
  const job=await x.read();
  assert.equal(job.status,'complete',job.message);
  assert.match(job.message,/1 件作品待整理/);
  assert.equal(job.succeeded,5);
  assert.equal(job.failed,0);
  assert.equal(x.pending(),5);
  assert.equal(f.query('check-history',{}).problems.registration,1);
  assert.deepEqual(x.orders(),x.observed);
  const evidence=()=>f.library.read(db=>job.steps.map(({token})=>({
    observed:db.prepare('SELECT work_id FROM source_read_items WHERE job_id=? AND observed IS NOT NULL ORDER BY observed').all(token).map(r=>r.work_id),
    anchors:db.prepare('SELECT work_id FROM read_anchors WHERE run_id=? ORDER BY position').all(token).map(r=>r.work_id)
  })));
  const history=evidence();
  for (const [i,step] of job.steps.entries()) {
    assert.equal(step.checked,x.observed[i].length);
    assert.equal(step.outcome,'end');
    assert.match(step.reason,/1 件作品待整理/);
    assert.deepEqual(history[i],{observed:x.observed[i],anchors:x.observed[i]});
  }
  // The quick prefix does not reach the failed total work. Its older pending
  // operation must neither block the new batch nor turn into an observation.
  const prefix=await x.read('quick');
  assert.equal(prefix.status,'complete',prefix.message);
  assert.equal(prefix.steps[0].outcome,'matched');
  assert.equal(prefix.steps[0].checked,60);
  assert.doesNotMatch(prefix.steps[0].reason,/待整理/);
  assert.match(prefix.message,/1 件作品待整理/);
  assert.equal(prefix.steps[2].checked,60);
  assert.doesNotMatch(prefix.steps[2].reason,/待整理/);
  assert.equal(x.pending(),8); // Only sources 81, 83 and 84 saw it again.
  assert.equal(f.library.read(db=>db.prepare("SELECT observed FROM source_read_items WHERE job_id=? AND work_id='71'").get(prefix.steps[0].token).observed),null);
  const readCount=x.calls.length;
  await f.close();
  fs.renameSync(x.backup,x.original);
  f.start();
  const report=await f.d.archive.run('total');
  assert.equal(report.completed,1);
  assert.equal(x.pending(),0);
  assert.equal(f.query('check-history',{}).problems.registration ?? 0,0);
  assert.deepEqual(x.orders(),x.observed);
  assert.deepEqual(evidence(),history);
  assert.equal(x.calls.length,readCount);
  assert.equal(x.requests(),downloads);
  assert.deepEqual(fs.readFileSync(f.file('image-0')),small);
  assert.equal(f.info().description,'最新说明');
  assert.equal(digest(fs.readFileSync(f.file('metadata'))),f.rows().find(r=>r.key==='metadata').sha256);
  assert.equal(f.query('read-job',{jobId:job.jobId}).message,job.message);
  const next=await x.read('quick');
  assert.equal(next.status,'complete');
  assert.doesNotMatch(next.message,/待整理/);
  assert.equal(next.steps[0].outcome,'matched');
  assert.equal(next.steps[0].checked,60);
  assert.deepEqual(x.orders(),x.observed);
});

test('an unverified parent remains a blocker even when a work file is missing',async t=>{
  const x=await linkedArchiveFixture(t);
  const dir=path.dirname(x.original);
  fs.renameSync(dir,dir+'.old');
  fs.mkdirSync(dir);
  const job=await x.read();
  assert.equal(job.status,'finalizing');
  assert.equal(job.steps[1].status,'waiting');
  assert.deepEqual(x.calls,[['total',0]]);
  assert.equal(x.pending(),1);
});

test('the folder handoff refuses stale tickets, lost evidence, a changed account and a sample read',async t=>{
  for(const change of ['ticket','evidence','account','sample']){
    const x=await linkedArchiveFixture(t);
    const {f}=x;
    fs.renameSync(x.original,x.backup);
    const originalRun=f.d.archive.run;
    let attempted=false;
    f.d.archive.run=async (...args)=>{
      const report=await originalRun(...args);
      if(report?.isolated?.length && !attempted){
        attempted=true;
        if(change==='ticket') f.library.write(db=>db.exec("UPDATE read_finalizers SET operation_id='next' WHERE work_id='71'"));
        if(change==='evidence') f.library.write(db=>db.exec("UPDATE archive_failures SET tickets='[]'"));
        if(change==='account') x.identity.authEpoch=randomUUID();
      }
      return report;
    };
    const job=await (change==='sample'?x.read('sample',{followFolders:false}):x.read());
    assert.ok(attempted,change);
    assert.equal(job.status,'finalizing',change);
    if(change==='account') assert.match(job.message,/账号状态已变化/);
    assert.equal(job.succeeded,0);
    assert.deepEqual(x.calls,[['total',0]]);
    assert.equal(x.pending(),1);
    assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM read_anchors').get().n),0);
  }
});

test('a same-size replacement is isolated, remains untouched and can be repaired after the original returns',async t=>{
  const x=await linkedArchiveFixture(t);
  fs.renameSync(x.original,x.backup);
  const unrelated=Buffer.alloc(small.length,42);
  fs.writeFileSync(x.original,unrelated);
  const job=await x.read();
  assert.equal(job.status,'complete',job.message);
  assert.equal(x.pending(),5);
  assert.match(job.message,/1 件作品待整理/);
  assert.deepEqual(fs.readFileSync(x.original),unrelated);
  const retained=x.backup+'.unrelated';
  fs.renameSync(x.original,retained);
  fs.renameSync(x.backup,x.original);
  const result=await x.f.d.archive.run('total');
  assert.equal(result.completed,1);
  assert.equal(x.pending(),0);
  assert.deepEqual(fs.readFileSync(x.f.file('image-0')),small);
  assert.deepEqual(fs.readFileSync(retained),unrelated);
});

test('a later linked folder can heal a conflict and finish with the same data as an uninterrupted batch',async t=>{
  const clean=await linkedArchiveFixture(t);
  const wanted=await clean.read();
  assert.equal(wanted.status,'complete');
  const counts=[];
  const retry=await linkedArchiveFixture(t,{beforePage(key){
    counts.push(retry.pending());
    if(key==='folder:82') fs.renameSync(retry.backup,retry.original);
  }});
  fs.renameSync(retry.original,retry.backup);
  const got=await retry.read();
  assert.equal(got.status,'complete',got.message);
  assert.deepEqual(counts,[0,1,2,0,0]);
  assert.equal(retry.pending(),0);
  assert.doesNotMatch(got.message,/待整理/);
  assert.match(got.steps[0].reason,/待整理/);
  assert.deepEqual(retry.calls,clean.calls);
  assert.deepEqual(retry.orders(),clean.orders());
  const totals=job=>job.steps.map(s=>[s.scope,s.checked,s.added,s.existing,s.newWorks,s.restored,s.pages,s.outcome]);
  assert.deepEqual(totals(got),totals(wanted));
  const observations=x=>x.f.library.read(db=>db.prepare(`SELECT s.source_id,i.work_id,i.baseline,i.observed,a.position
    FROM read_steps s JOIN source_read_items i ON s.id=i.job_id
    LEFT JOIN read_anchors a ON a.run_id=s.id AND a.work_id=i.work_id
    ORDER BY s.ordinal,i.work_id`).all());
  assert.deepEqual(observations(retry),observations(clean));
  assert.equal(retry.requests(),clean.requests());
  assert.deepEqual(retry.f.info(),clean.f.info());
  assert.deepEqual(fs.readFileSync(retry.f.file('image-0')),fs.readFileSync(clean.f.file('image-0')));
  assert.equal(retry.f.query('check-history',{}).problems.registration ?? 0,0);
});

test('stopping in the next folder preserves the isolated total and resumes only the interrupted source',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let waiting=true,resumedProgress;
  const x=await linkedArchiveFixture(t,{beforePage:async key=>{
    if (key==='folder:81' && !waiting) {
      resumedProgress=x.f.query('read-job',{jobId:start.jobId}).batchArchiveProgress;
    }
    if (key==='folder:81' && waiting) {
      entered.resolve();
      await release.promise;
    }
  }});
  fs.renameSync(x.original,x.backup);
  const start=x.f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full',followFolders:true});
  try {
    await Promise.race([entered.promise,x.done(start.jobId).then(()=>{throw Error('batch stopped before first folder');})]);
    x.f.command('control-read',{jobId:start.jobId,action:'stop'});
    const paused=await x.done(start.jobId);
    assert.equal(paused.status,'paused');
    assert.equal(paused.steps[0].status,'complete');
    assert.equal(paused.steps[1].status,'paused');
    assert.equal(paused.batchArchiveProgress,undefined);
    assert.equal(x.pending(),1);
  } finally {waiting=false;release.resolve();}
  await x.f.close();
  fs.renameSync(x.backup,x.original);
  x.f.start();
  x.f.command('control-read',{jobId:start.jobId,action:'resume'});
  const continued=await x.done(start.jobId);
  assert.deepEqual(resumedProgress,{batchId:start.jobId,total:1,completed:0,working:0,waiting:0,pending:1,reopened:0});
  assert.equal(continued.succeeded,5);
  assert.equal(x.calls.filter(([key])=>key==='total').length,1);
  assert.equal(x.pending(),0);
  assert.deepEqual(x.orders(),x.observed);
});

test('linked quick reads survive a lost acknowledgement, stop and restart without promoting old tails to observations',async t=>{
  async function exercise(interrupt){
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let waiting=false;
    const positions=[6,37,102,28,119];
    const x=await linkedArchiveFixture(t,{positions,beforePage:async (key,start)=>{
      if(waiting&&key==='folder:81'&&start===30){
        entered.resolve();
        await release.promise;
      }
    }});
    const {f}=x;
    for(const [i,list] of x.observed.entries()){
      while(list.length<126)list.push(String(400000+1000*i+list.length));
    }
    const initial=await x.read('full');
    assert.equal(initial.succeeded,positions.length,initial.message);
    const anchors=token=>f.library.read(db=>db.prepare(
      'SELECT work_id FROM read_anchors WHERE run_id=? ORDER BY position'
    ).all(token).map(r=>r.work_id));
    const baseline=x.observed.map(list=>list.slice());
    assert.deepEqual(initial.steps.map(step=>anchors(step.token)),baseline);
    for(const [i,list] of x.observed.entries())list.unshift(String(900000+i));
    const downloads=x.requests(),original=f.file('image-0');
    const inode=fs.statSync(original,{bigint:true}).ino;
    x.calls.length=0;
    if(interrupt){
      fs.renameSync(original,x.backup);
      waiting=true;
    }
    const op=randomUUID(),payload={source:{kind:'total',id:'__all__'},mode:'quick',followFolders:true};
    const begin=()=>f.command('start-read',payload,0,op);
    const accepted=begin(),{jobId}=accepted;
    if(interrupt){
      try{
        await Promise.race([entered.promise,x.done(jobId).then(job=>{throw Error('Read ended early: '+job.message);})]);
        assert.deepEqual(begin(),accepted);
        f.command('control-read',{jobId,action:'stop'});
        const paused=await x.done(jobId);
        assert.equal(paused.status,'paused');
        assert.equal(paused.steps[0].status,'complete');
        assert.equal(paused.steps[1].checked,30);
        assert.equal(x.pending(),1);
        assert.deepEqual(anchors(paused.steps[1].token),[]);
      }finally{waiting=false;release.resolve();}
      await f.close();
      fs.renameSync(x.backup,original);
      f.start();
      const resumeId=randomUUID();
      const resume=()=>f.command('control-read',{jobId,action:'resume'},0,resumeId);
      const resuming=resume();
      assert.deepEqual(resume(),resuming);
    }
    const result=await x.done(jobId);
    assert.equal(result.status,'complete',result.message);
    assert.equal(result.succeeded,positions.length);
    assert.equal(x.pending(),0);
    assert.equal(f.query('check-history',{}).problems.registration??0,0);
    assert.equal(x.requests(),downloads);
    assert.equal(fs.statSync(f.file('image-0'),{bigint:true}).ino,inode);
    assert.deepEqual(fs.readFileSync(f.file('image-0')),small);
    assert.deepEqual(x.orders(),x.observed);
    assert.deepEqual(initial.steps.map(step=>anchors(step.token)),baseline);
    const snapshots=result.steps.map((step,index)=>{
      const history=f.query('history-items',{runId:step.token});
      const list=x.observed[index];
      assert.equal(step.outcome,'matched');
      assert.equal(step.checked,90);
      assert.equal(history.total,1);
      assert.deepEqual(history.items.map(r=>[r.workId,r.kind,r.position]),[[list[0],'front',0]]);
      const evidence=f.library.read(db=>{
        const rows=db.prepare('SELECT work_id,baseline,observed FROM source_read_items WHERE job_id=? ORDER BY work_id')
          .all(step.token);
        const committed=db.prepare(`SELECT input_cursor,received_count FROM source_page_operations
          WHERE job_id=? AND abandoned=0 AND result IS NOT NULL ORDER BY CAST(input_cursor AS INTEGER)`).all(step.token);
        const tickets=db.prepare('SELECT work_id,status FROM read_finalizers WHERE run_id=?').all(step.token);
        return {rows,committed,tickets};
      });
      assert.deepEqual(evidence.rows.filter(r=>r.observed!==null).sort((a,b)=>a.observed-b.observed)
        .map(r=>r.work_id),list.slice(0,90));
      assert.deepEqual(anchors(step.token),list);
      assert.deepEqual(evidence.committed.map(p=>[p.input_cursor,p.received_count]),[['0',30],['30',30],['60',30]]);
      assert.deepEqual(evidence.tickets.map(p=>[p.work_id,p.status]),list.slice(0,90).includes(album.id)?[[album.id,'complete']]:[]);
      return {evidence,history,checked:step.checked,added:step.added,existing:step.existing};
    });
    if(interrupt)assert.match(result.steps[0].reason,/待整理/);
    const calls=x.calls.slice();
    assert.deepEqual(begin(),accepted);
    assert.equal((await x.done(jobId)).status,'complete');
    assert.deepEqual(x.calls,calls);
    assert.equal(x.calls.filter(([key,cursor])=>key==='folder:81'&&cursor===30).length,interrupt?2:1);
    assert.equal(x.calls.length,positions.length*3+Number(interrupt));
    return {snapshots,orders:x.orders(),info:f.info()};
  }
  const clean=await exercise(false);
  assert.deepEqual(await exercise(true),clean);
});

test('a single verified conflict cannot conceal a second work with an unverified directory',async t=>{
  const x=await linkedArchiveFixture(t);
  const {f}=x;
  const id=x.observed[0][0];
  f.library.write(db=>db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,id,JSON.stringify({...album,id,name:id})));
  f.ipc.download([id],{scope:'missing'});
  await f.d.run();
  const image=f.d.store.resources(id).find(row=>row.key==='image-0');
  const otherDir=path.dirname(path.join(f.d.layout.media,image.relative_path));
  fs.renameSync(otherDir,otherDir+'.old');
  fs.mkdirSync(otherDir);
  fs.renameSync(x.original,x.backup);
  const blocked=await x.read();
  assert.equal(blocked.status,'finalizing');
  assert.deepEqual(x.calls,[['total',0]]);
  const scopes=f.library.read(db=>db.prepare(
    'SELECT scope FROM archive_failures WHERE resolution IS NULL ORDER BY scope').all().map(row=>row.scope));
  assert.deepEqual(scopes,['unknown','work']);
  fs.rmdirSync(otherDir);
  fs.renameSync(otherDir+'.old',otherDir);
  f.command('control-read',{jobId:blocked.jobId,action:'resume'});
  const resumed=await x.done(blocked.jobId);
  assert.equal(resumed.status,'complete',resumed.message);
  assert.match(resumed.message,/1 件作品待整理/);
  assert.equal(x.calls.filter(([key])=>key==='total').length,1);
  assert.equal(x.pending(),5);
});

function extendTotal(x) {
  x.observed[0].push(...Array.from({length:32},(_,i)=>String(70000+i)));
}

test('a committed nonterminal page can finish JSON during the next request with the same 21 source results', async t=>{
  const positions=Array(21).fill(1);
  const reference=await linkedArchiveFixture(t,{positions});
  reference.f.d.archive.pageWriter=undefined;
  extendTotal(reference);
  const baseline=await reference.read();
  assert.equal(baseline.succeeded,21,baseline.message);

  let inFlight;
  const x=await linkedArchiveFixture(t,{positions,beforePage:async(key,start)=>{
    if(key!=='total'||start!==30)return;
    const deadline=Date.now()+8000;
    while(x.pending() && Date.now()<deadline)await delay(25);
    const dbState=x.f.library.read(db=>db.prepare(`SELECT s.status,r.received,r.cursor,
      (SELECT count(*) FROM source_page_operations p WHERE p.job_id=s.id AND p.result IS NOT NULL) pages,
      (SELECT count(*) FROM read_anchors WHERE run_id=s.id) anchors
      FROM read_steps s JOIN source_read_runs r ON r.job_id=s.id WHERE s.source_id='total'`).get());
    inFlight={...dbState,pending:x.pending(),description:x.f.info().description};
  }});
  extendTotal(x);
  const requests=x.requests();
  const result=await x.read();
  assert.deepEqual(inFlight,{status:'running',received:30,cursor:'30',pages:1,anchors:0,pending:0,description:album.name});
  assert.equal(result.succeeded,21,result.message);
  assert.equal(result.status,'complete');
  assert.deepEqual(x.calls,reference.calls);
  assert.equal(x.requests(),requests);
  assert.deepEqual(x.orders(),reference.orders());
  const totals=job=>job.steps.map(s=>[s.scope,s.checked,s.existing,s.added,s.restored,s.newWorks,s.pages,s.outcome]);
  assert.deepEqual(totals(result),totals(baseline));
  const evidence=f=>f.library.read(db=>db.prepare(`SELECT s.source_id,i.work_id,i.baseline,i.observed,a.position,f.status
    FROM read_steps s JOIN source_read_items i ON i.job_id=s.id
    LEFT JOIN read_anchors a ON a.run_id=s.id AND a.work_id=i.work_id
    LEFT JOIN read_finalizers f ON f.run_id=s.id AND f.work_id=i.work_id
    ORDER BY s.ordinal,i.work_id`).all());
  assert.deepEqual(evidence(x.f),evidence(reference.f));
  assert.deepEqual(x.f.info(),reference.f.info());
  assert.deepEqual(fs.readFileSync(x.f.file('image-0')),small);
  assert.equal(x.pending(),0);
});

for(const code of ['ENOSPC','EBUSY'])
test('archive failure during a second request pauses at the last committed page and resumes there: '+code,async t=>{
  let inject=false, failures=0;
  const x=await linkedArchiveFixture(t,{
    fileHook(name){
      if(inject && name==='beforeMetadataExchange') {
        failures++;
        throw Object.assign(Error('fixture'),{code});
      }
    },
    beforePage:async(key,start)=>{
      if(inject && key==='total' && start===30) {
        const until=Date.now()+6000;
        while(!failures && Date.now()<until)await delay(25);
      }
    }
  });
  extendTotal(x);
  inject=true;
  const result=await x.read('full',{followFolders:false});
  assert.equal(failures,1);
  assert.equal(result.status,'paused',result.message);
  assert.match(result.message,code==='ENOSPC'?/磁盘空间不足/:/存储操作失败/);
  assert.equal(result.steps[0].checked,30);
  assert.equal(x.pending(),1);
  assert.equal(x.orders()[0].length,30);
  inject=false;
  x.f.command('control-read',{jobId:result.jobId,action:'resume'});
  const done=await x.done(result.jobId);
  assert.equal(done.status,'complete',done.message);
  assert.deepEqual(x.calls,[['total',0],['total',30],['total',30]]);
  assert.deepEqual(x.orders()[0],x.observed[0]);
  assert.equal(x.pending(),0);
});

for(const stage of ['blocked','writing','healthy'])
test('a rejected second folder page respects the committed page writer: '+stage,{timeout:30000},async t=>{
  let armed=true,failures=0,failedBeforeReply,ready=false;
  const reached=Promise.withResolvers();
  const x=await linkedArchiveFixture(t,{
    positions:[0,0,0],
    fileHook(name){
      if(armed && stage!=='healthy' && name==='beforeMetadataExchange'){
        failures++;
        throw Object.assign(Error('synthetic low space'),{code:'ENOSPC'});
      }
    },
    beforePage:async(key,start)=>{
      if(!armed||key!=='folder:81'||start!==30)return;
      const timeout=AbortSignal.timeout(8000);
      await Promise.race([reached.promise,new Promise((_,reject)=>timeout.addEventListener(
        'abort',()=>reject(Error('archive stage timeout')),{once:true}))]);
      failedBeforeReply=failures;
      throw Object.assign(Error('synthetic rejected page'),{status:409,code:'SOURCE_PAGE_INVALID'});
    }
  });
  x.observed[1].push(...Array.from({length:32},(_,i)=>String(70000+i)));
  const writer=x.f.d.archive.pageWriter;
  x.f.d.archive.pageWriter=options=>writer({...options,report(progress){
    options.report(progress);
    if(stage==='blocked'?progress.pending:stage==='writing'?progress.working:progress.completed){
      ready=true;
      reached.resolve();
    }
  }});
  const job=await x.read('full',{allAdded:true});
  assert.ok(ready,'the page writer must reach the specified stage');
  assert.equal(failedBeforeReply,stage==='blocked'?1:0);
  assert.equal(job.steps[0].checked,30);
  if(stage==='healthy'){
    assert.equal(job.status,'partial');
    assert.equal(job.steps[0].status,'failed');
    assert.equal(job.steps[1].status,'complete');
    assert.deepEqual(x.calls,[['folder:81',0],['folder:81',30],['folder:82',0]]);
    return;
  }
  assert.equal(job.status,'paused',job.message);
  assert.match(job.message,/磁盘空间不足/);
  assert.equal(failures,1);
  assert.equal(job.steps[1].status,'waiting');
  assert.deepEqual(x.calls,[['folder:81',0],['folder:81',30]]);
  assert.equal(x.pending(),1);
  assert.deepEqual(x.orders()[1],x.observed[1].slice(0,30));
  assert.equal(x.f.library.read(db=>db.prepare('SELECT cursor FROM source_read_runs WHERE job_id=?')
    .get(job.steps[0].token).cursor),'30');
  armed=false;
  x.f.command('control-read',{jobId:job.jobId,action:'resume'});
  const done=await x.done(job.jobId);
  assert.equal(done.status,'complete',done.message);
  assert.deepEqual(x.calls,[['folder:81',0],['folder:81',30],['folder:81',30],['folder:82',0]]);
  assert.equal(x.pending(),0);
  assert.deepEqual(x.orders().slice(1),x.observed.slice(1));
  assert.deepEqual(fs.readFileSync(x.f.file('image-0')),small);
});

test('manual stop wins while a rejected page waits for the page writer', {timeout:15000},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const x=await linkedArchiveFixture(t,{
    positions:[0,0,0],
    beforePage(key,start){
      if(key==='folder:81'&&start===30)
        throw Object.assign(Error('synthetic rejected page'),{status:409,code:'SOURCE_PAGE_INVALID'});
    }
  });
  x.observed[1].push(...Array.from({length:32},(_,i)=>String(70000+i)));
  const writer=x.f.d.archive.pageWriter;
  x.f.d.archive.pageWriter=options=>{
    const lane=writer(options);
    return {...lane,async finish(){
      const result=await lane.finish();
      entered.resolve();
      await release.promise;
      return result;
    }};
  };
  const {jobId}=x.f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full',allAdded:true});
  try{
    await Promise.race([entered.promise,x.done(jobId).then(()=>{throw Error('unexpected early handoff');})]);
    x.f.command('control-read',{jobId,action:'stop'});
    const job=await x.done(jobId);
    assert.equal(job.status,'paused');
    assert.equal(job.steps[0].checked,30);
    assert.equal(job.steps[1].status,'waiting');
  }finally{release.resolve();}
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await x.done(jobId)).status,'paused');
  assert.deepEqual(x.calls,[['folder:81',0],['folder:81',30]]);
});

test('a stop before the coalescing window expires keeps the pending operation and never publishes the next page',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const x=await linkedArchiveFixture(t,{beforePage:async(key,start)=>{
    if(key==='total' && start===30){
      entered.resolve();
      await release.promise;
    }
  }});
  extendTotal(x);
  const before=fs.readFileSync(x.f.file('metadata'));
  const {jobId}=x.f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full'});
  try {
    await Promise.race([entered.promise,x.done(jobId).then(()=>{throw Error('expected pending request');})]);
    x.f.command('control-read',{jobId,action:'stop'});
  } finally {release.resolve();}
  await delay(650);
  const job=await x.done(jobId);
  assert.equal(job.status,'paused');
  assert.equal(job.steps[0].checked,30);
  assert.equal(x.pending(),1);
  assert.deepEqual(fs.readFileSync(x.f.file('metadata')),before);
  x.f.command('control-read',{jobId,action:'resume'});
  assert.equal((await x.done(jobId)).status,'complete');
  assert.equal(x.pending(),0);
  assert.deepEqual(x.orders()[0],x.observed[0]);
});

test('an early write rechecks the original account before replacing JSON and does not accept the stale second page',async t=>{
  let armed=false, changed=false;
  const x=await linkedArchiveFixture(t,{
    fileHook(name) {
      if(armed && name==='beforeMetadataExchange') {
        x.identity.authEpoch=randomUUID();
        armed=false;
        changed=true;
      }
    },
    beforePage:async(key,start)=>{
      if (key==='total' && start===30 && armed) {
        const until=Date.now()+6000;
        while (!changed && Date.now()<until) await delay(20);
      }
    }
  });
  extendTotal(x);
  const before=fs.readFileSync(x.f.file('metadata'));
  armed=true;
  const result=await x.read('full',{followFolders:false});
  assert.equal(changed,true);
  assert.equal(result.status,'paused',result.message);
  assert.equal(result.steps[0].checked,30);
  assert.deepEqual(fs.readFileSync(x.f.file('metadata')),before);
  assert.equal(x.pending(),1);
  assert.equal(x.f.library.read(db=>db.prepare("SELECT count(*) n FROM archive_failures").get().n),0);
  x.f.command('control-read',{jobId:result.jobId,action:'resume'});
  const resumed=await x.done(result.jobId);
  assert.equal(resumed.status,'complete',resumed.message);
  assert.equal(x.pending(),0);
  assert.deepEqual(x.orders()[0],x.observed[0]);
});

test('preparation rechecks the exact ticket, respects a busy work and includes stricter tickets from other sources',async t=>{
  const verified=[];
  const f=fixture(t,album,{fileHook(name,asset){
    if(name==='beforeResourceVerify')verified.push(asset.key);
  }});
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  verified.length=0;
  f.library.write(db=>db.exec(`
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'running','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','total','quick','running'),
        ('other','batch',1,'folder:12','folder','full','finalizing');
    INSERT INTO source_read_runs(job_id,job_epoch,auth_epoch,uid,source_id,active)
      VALUES ('step',1,'fixture','42','total',1);
    INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES('step','71','new'),('other','71','strict');
  `));
  const pending=()=>f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  async function attempt(operation) {
    const done=Promise.withResolvers();
    const writer=f.d.archive.pageWriter({
      stepId:'step',signal:new AbortController().signal,quickRead:true,guard:()=>{},
      report:p=>{if(p.completed || p.pending)done.resolve();}
    });
    await writer.offer(['71',...Array.from({length:63},(_,i)=>String(1000+i))],operation);
    return {writer,done};
  }
  // An observed but suppressed relation is not eligible for early archive.
  await (await attempt('new')).writer.finish();
  assert.equal(pending(),2);
  f.library.write(db=>db.exec("UPDATE source_members SET order_generation=(SELECT generation FROM source_read_runs WHERE job_id='step') WHERE work_id='71'"));
  await (await attempt('old')).writer.finish();
  assert.equal(pending(),2);
  await withWorkFiles(f.d.layout,'71',async()=>{
    await (await attempt('new')).writer.finish();
    assert.equal(pending(),2);
  });
  assert.deepEqual(verified,[]);
  const {writer,done}=await attempt('new');
  await done.promise;
  await writer.finish();
  assert.ok(verified.includes('image-0'));
  assert.equal(pending(),0);
});

test('a committed page with an isolated failure is not immediately retried at the terminal pass',async t=>{
  const x=await linkedArchiveFixture(t,{beforePage:async(key,start)=>{
    if (key==='total' && start===30){
      const until=Date.now()+6000;
      while(Date.now()<until && !x.f.query('check-history',{}).problems.registration)await delay(30);
    }
  }});
  extendTotal(x);
  fs.renameSync(x.original,x.backup);
  const result=await x.read('full',{followFolders:false});
  assert.equal(result.status,'complete',result.message);
  assert.match(result.message,/1 件作品待整理/);
  assert.equal(x.pending(),1);
  const rows=x.f.library.read(db=>db.prepare('SELECT occurrences,scope FROM archive_failures').all());
  assert.deepEqual(rows.map(row=>[row.occurrences,row.scope]),[[1,'work']]);
});

test('rolling a page back after its finalizer insert never schedules provisional work',async t=>{
  let armed=false, rollbacks=0, writers=0;
  const x=await linkedArchiveFixture(t,{
    sessionLibrary:library=>({...library,write:fn=>library.write(db=>{
      const result=fn(db);
      if (armed && db.prepare("SELECT 1 FROM read_finalizers WHERE status='pending'").get()) {
        rollbacks++;
        armed=false;
        throw Error('fixture failure immediately before COMMIT');
      }
      return result;
    })})
  });
  extendTotal(x);
  const writer=x.f.d.archive.pageWriter;
  x.f.d.archive.pageWriter=options=>{writers++;return writer(options);};
  const before=fs.readFileSync(x.f.file('metadata'));
  armed=true;
  const paused=await x.read('full',{followFolders:false});
  assert.equal(rollbacks,1);
  assert.equal(paused.status,'paused',paused.message);
  assert.equal(paused.steps[0].checked,0);
  assert.equal(writers,0);
  assert.equal(x.pending(),0);
  assert.deepEqual(fs.readFileSync(x.f.file('metadata')),before);
  x.f.command('control-read',{jobId:paused.jobId,action:'resume'});
  const done=await x.done(paused.jobId);
  assert.equal(done.status,'complete',done.message);
  assert.equal(writers,1);
  assert.deepEqual(x.calls,[['total',0],['total',0],['total',30]]);
  assert.deepEqual(x.orders()[0],x.observed[0]);
});

test('21 linked collections count one shared work, reopen it on new revisions and never count mere observations',async t=>{
  let jobId;
  const working=[], settled=[], queued=[];
  const x=await linkedArchiveFixture(t,{
    positions:Array(21).fill(1),
    beforePage(key) {
      if (jobId && key!=='total') settled.push(x.f.query('read-job',{jobId}).batchArchiveProgress);
    },
    fileHook(name,asset){
      if (jobId && name==='beforeResourceVerify' && asset.key==='image-0')
        working.push(x.f.query('read-job',{jobId}).batchArchiveProgress);
    }
  });
  const run=x.f.d.archive.run;
  x.f.d.archive.run=(...args)=>{
    if(jobId && args[0])queued.push(x.f.query('read-job',{jobId}).batchArchiveProgress);
    return run(...args);
  };
  const job=x.f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full',followFolders:true});
  jobId=job.jobId;
  const result=await x.done(jobId);
  assert.equal(result.succeeded,21,result.message);
  assert.equal(result.batchArchiveProgress,undefined);
  assert.equal(queued.length,21);
  assert.equal(settled.length,20);
  assert.equal(working.length,21);
  const empty={batchId:jobId,total:1,completed:0,waiting:0,pending:0,working:0,reopened:0};
  for (const [i,snapshot] of queued.entries())
    assert.deepEqual(snapshot,{...empty,waiting:1,reopened:Number(i>0)});
  for (const [i,snapshot] of working.entries())
    assert.deepEqual(snapshot,{...empty,working:1,reopened:Number(i>0)});
  for (const snapshot of settled) assert.deepEqual(snapshot,{...empty,completed:1});
  assert.equal(x.f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='complete'").get().n),21);
});

test('an isolated archive failure stays visible across folders until the actual repair commit',async t=>{
  let jobId;
  const snapshots=[];
  const x=await linkedArchiveFixture(t,{beforePage(key){
    if (key==='total') return;
    snapshots.push(x.f.query('read-job',{jobId}).batchArchiveProgress);
    if(key==='folder:82')fs.renameSync(x.backup,x.original);
  }});
  fs.renameSync(x.original,x.backup);
  jobId=x.f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full',followFolders:true}).jobId;
  const result=await x.done(jobId);
  assert.equal(result.status,'complete',result.message);
  assert.deepEqual(snapshots.map(p=>[p.total,p.completed,p.pending]),[[1,0,1],[1,0,1],[1,1,0],[1,1,0]]);
});

test('four busy work locks leave all archive slots available and cancel detaches parked work', async t=>{
  const f=fixture(t,album);
  const ids=['71','72','73','74','75'];
  f.library.write(db=>{
    for(const id of ids.slice(1))db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,id,JSON.stringify({...album,id,name:id}));
  });
  f.ipc.download(ids,{scope:'missing'});
  await f.d.run();
  f.library.write(db=>db.exec(`
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','test','quick','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id) SELECT 'step',id,'op' FROM works;
  `));
  const gate=Promise.withResolvers(),done=Promise.withResolvers();
  const locks=ids.slice(0,4).map(id=>withWorkFiles(f.d.layout,id,()=>gate.promise));
  const stop=new AbortController();
  const waiting=()=>f.library.read(db=>db.prepare("SELECT work_id FROM read_finalizers WHERE status='pending' ORDER BY work_id").all().map(x=>x.work_id));
  const task=f.d.archive.run('total',stop.signal,{onProgress:p=>{if(p.completed)done.resolve(p);}});
  const timeout=AbortSignal.timeout(5000);
  const expired=new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(Error('busy work blocked the queue')),{once:true}));
  try {
    const snapshot=await Promise.race([done.promise,expired]);
    assert.deepEqual(snapshot,{total:5,waiting:4,working:0,completed:1,pending:0});
    assert.deepEqual(waiting(),ids.slice(0,4));
    stop.abort();
    await Promise.race([task,expired]);
  } finally {
    gate.resolve();
    await Promise.all(locks);
    await task;
  }
  assert.deepEqual(waiting(),ids.slice(0,4));
  await f.d.archive.run('total');
  assert.equal(waiting().length,0);
});

for(const conflict of ['none','pause','replacement','journal']) test(
  'a live second image permits folder handoff only with intact authority and receipts: '+conflict,async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let requests=0;
  const authEpoch=randomUUID();
  const album2={...album,images:[...album.images,{index:1,urls:['https://p3.douyinpic.com/second']}]};
  const f=fixture(t,album2,{
    fetchAsset:async()=>{
      if(++requests===2){entered.resolve();await release.promise;}
      return new Response(small,{headers:{'Content-Type':'image/png'}});
    },
    source:{
      account:()=>({uid:'42',authEpoch}),
      async readSourcePage({source,cursor}){
        const suffix=source.kind==='total'?'total':'folder';
        return parseSourcePage({source,inputCursor:cursor,status:200,observedAt:'2026-12-02T12:00:00.000Z',
          text:JSON.stringify({aweme_list:[{aweme_id:'71',desc:suffix}],has_more:0,cursor:'0'})});
      }
    }
  });
  f.library.write(db=>db.exec("INSERT INTO read_sources VALUES('folder:81','42','folder','{}',1,0)"));
  f.ipc.download(['71'],{scope:'missing'});
  const transfer=f.d.run();
  const pending=()=>f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  try {
    await Promise.race([entered.promise,transfer.then(()=>{throw Error('expected a second transfer');})]);
    // The second response can be requested before the first is published.
    // Keep it blocked until the fixture has the one registered image it needs.
    const deadline=Date.now()+5000;
    while(!f.rows().some(r=>r.kind==='image') && Date.now()<deadline)await delay(10);
    assert.equal(f.rows().filter(r=>r.kind==='image').length,1);
    const run=f.d.archive.run;
    let proof=false;
    f.d.archive.run=async(...args)=>{
      const result=await run(...args);
      if (args[0]==='total' && result?.transfers?.length) {
        proof=true;
        if(conflict==='pause') f.command('control-download',{action:'pause',ids:null});
        if(conflict==='replacement')
          f.library.write(db=>db.exec("UPDATE read_finalizers SET operation_id='new-op' WHERE work_id='71'"));
        if(conflict==='journal')
          f.library.write(db=>db.exec("INSERT INTO file_commits VALUES('uncertain','71',NULL,'review','{}',1)"));
      }
      return result;
    };
    const {jobId}=f.command('start-read',{source:{kind:'total',id:'__all__'},mode:'full',followFolders:true});
    let job;
    for(let i=0;i<150;i++){
      job=f.query('read-job',{jobId});
      if(!job.running&&!job.organizing)break;
      await delay(20);
    }
    assert.equal(proof,true);
    if(conflict!=='none'){
      assert.equal(job.status,'finalizing');
      assert.equal(job.steps[1].status,'waiting');
      assert.equal(pending(),1);
      if (conflict==='journal')f.library.write(db=>db.exec("DELETE FROM file_commits WHERE id='uncertain'"));
      return;
    }
    assert.equal(job.status,'complete',job.message);
    assert.equal(job.succeeded,2);
    assert.ok(job.steps.every(step=>step.reason.includes('正在下载')));
    assert.match(job.message,/1 件作品待整理/);
    assert.doesNotMatch(job.message,/检查与补齐/);
    assert.equal(pending(),2);
    assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM archive_failures').get().n),0);
  } finally {
    release.resolve();
    await transfer;
  }
  assert.equal(pending(),0);
  assert.equal(f.state('71').downloadState,'complete');
  assert.equal(f.info().description,'folder');
  assert.equal(f.info().collectionId,'81');
  assert.equal(requests,2);
  for(const key of ['image-0','image-1'])assert.deepEqual(fs.readFileSync(f.file(key)),small);
});

test('a parked pass does not repeat a verified publication by another owner',async t=>{
  let hashes=0;
  const f=fixture(t,album,{fileHook(name,asset){
    if(name==='beforeResourceVerify' && asset.key==='image-0') hashes++;
  }});
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  hashes=0;
  f.library.write(db=>db.exec(`
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','test','full','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES('step','71','op');
  `));
  const owner=f.d.archive.reconcileArchive({workId:'71',guard:()=>{}});
  const reader=f.d.archive.run('total');
  const [first,second]=await Promise.all([owner,reader]);
  assert.equal(first.ok,true);
  assert.equal(second.completed,1);
  assert.equal(hashes,1);
  assert.equal(f.library.read(db=>db.prepare("SELECT status FROM read_finalizers WHERE work_id='71'").get().status),'complete');
});

test('overlapping archive runs share only the same revision, verification and cancellation authority', async t => {
  const verified=[];
  const f=fixture(t,album,{fileHook(name,asset){
    if (name==='beforeResourceVerify') verified.push(asset.key);
  }});
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  verified.length=0;
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.caption','next') WHERE id='71'"));
  const revision=()=>f.library.read(db=>db.prepare("SELECT revision FROM archive_state WHERE work_id='71'").get().revision);
  const prior=revision();
  const reconcile=(options={})=>f.d.archive.reconcileArchive({workId:'71',...options});
  const first=reconcile();
  assert.equal(first,reconcile());
  const independent = new AbortController();
  const cancelled=reconcile({signal:independent.signal});
  assert.notEqual(cancelled,first);
  independent.abort();
  assert.equal((await first).pending,false);
  assert.equal((await cancelled).pending,true);
  assert.equal(verified.filter(key=>key==='image-0').length,1);
  let ownerCalls=0;
  const guarded=reconcile({guard:()=>{ownerCalls++;}});
  const unguarded=reconcile();
  assert.notEqual(guarded,unguarded);
  await Promise.all([guarded,unguarded]);
  assert.ok(ownerCalls>0);
  const quick=reconcile({quickRead:true});
  const full=reconcile();
  assert.notEqual(quick,full);
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.caption','last') WHERE id='71'"));
  assert.ok(revision()>prior);
  const latest=reconcile();
  assert.notEqual(latest,full);
  for(const pending of [quick,full]) assert.equal((await pending).pending,true);
  assert.equal((await latest).pending,false);
  assert.equal(f.info().caption,'last');
  assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM archive_failures").get().n),0);
});

test('a newer folder observation during JSON publication keeps all affected receipts open until the latest revision is verified',async t=>{
  let supersede=false,images=0,published=0;
  const f=fixture(t,album,{fileHook(name,asset){
    if(name==='beforeResourceVerify'&&asset.key==='image-0')images++;
    if(name==='afterMetadataExchange')published++;
    if(name!=='beforeMetadataExchange'||!supersede)return;
    supersede=false;
    f.library.write(db=>db.exec(`
      UPDATE works SET body=json_set(body,'$.caption','latest') WHERE id='71';
      UPDATE read_finalizers SET operation_id='total-new' WHERE run_id='total-step';
      INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES('folder-step','71','folder-full');
    `));
  }});
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  const original=fs.readFileSync(f.file('metadata'));
  const image=fs.statSync(f.file('image-0'),{bigint:true}).ino;
  f.library.write(db=>db.exec(`
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status) VALUES
      ('total-step','batch',0,'total','total','quick','finalizing'),
      ('folder-step','batch',1,'folder:77','folder','full','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES('total-step','71','total-old');
    UPDATE works SET body=json_set(body,'$.caption','obsolete') WHERE id='71';
  `));
  const receipts=()=>f.library.read(db=>db.prepare(
    "SELECT operation_id,status FROM read_finalizers WHERE work_id='71' ORDER BY operation_id"
  ).all().map(r=>[r.operation_id,r.status]));
  const reconcile=()=>f.d.archive.reconcileArchive({workId:'71',quickRead:true});
  supersede=true;
  const stale=await reconcile();
  assert.equal(stale.pending,true);
  assert.equal(stale.errors[0].code,'NAS_ARCHIVE_STALE');
  assert.deepEqual(fs.readFileSync(f.file('metadata')),original);
  assert.deepEqual(receipts(),[['folder-full','pending'],['total-new','pending']]);
  assert.equal(published,0);
  await f.close();
  f.start();
  images=0;
  const latest=await reconcile();
  assert.equal(latest.pending,false,JSON.stringify(latest.errors));
  assert.equal(f.info().caption,'latest');
  assert.equal(images,1);
  assert.equal(published,1);
  assert.equal(fs.statSync(f.file('image-0'),{bigint:true}).ino,image);
  assert.deepEqual(receipts(),[['folder-full','complete'],['total-new','complete']]);
  assert.equal((await reconcile()).pending,false);
  assert.equal(published,1);
});

test('reusing an ID cannot let a delayed archive operation settle the replacement revision', async t => {
  const f=fixture(t,album);
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  const state=()=>f.library.read(db=>db.prepare("SELECT * FROM archive_state WHERE work_id='71'").get());
  for(const change of [
    "INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='71'",
    "DELETE FROM archive_state WHERE work_id='71'; INSERT INTO archive_state(work_id,revision) VALUES('71',1)"
  ]) {
    f.library.write(db=>db.exec("INSERT INTO archive_state(work_id,revision) VALUES('71',1) ON CONFLICT(work_id) DO UPDATE SET revision=revision+1"));
    const before=state();
    const pending=f.d.archive.reconcileArchive({workId:'71'});
    f.library.write(db=>db.exec(change));
    assert.ok(state().revision>before.revision);
    const result=await pending;
    assert.equal(result.errors[0].code,'NAS_ARCHIVE_STALE');
    assert.notEqual(state().completed,state().revision);
    assert.equal(state().error,null);
  }
  await f.d.archive.run();
  assert.equal(state().revision,state().completed);
});

for(const code of ['ENOSPC','EACCES'])
test('an archive fault stops dispatch and preserves each ticket and failure: '+code, async t => {
  let fail=false;
  const f=fixture(t,album,{fileHook(name){
    if (fail && name==='beforeMetadataExchange') throw Object.assign(Error('private/path'),{code});
  }});
  const ids=['71','72','73','74','75','76'];
  f.library.write(db=>{
    for (const id of ids.slice(1)) db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,id,JSON.stringify({...album,id,name:id}));
  });
  f.ipc.download(ids,{scope:'missing'});
  await f.d.run();
  f.library.write(db=>db.exec(`
    UPDATE works SET body=json_set(body,'$.caption','changed');
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','test','quick','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id) SELECT 'step',id,'op' FROM works;
  `));
  const failures=()=>f.library.read(db=>db.prepare('SELECT * FROM archive_failures ORDER BY id').all());
  const pending=()=>f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  fail=true;
  const snapshots=[];
  const report=await f.d.archive.run('total',undefined,{onProgress:p=>snapshots.push(p)});
  assert.deepEqual(snapshots[0],{total:6,waiting:6,working:0,completed:0,pending:0});
  assert.ok(snapshots.some(p=>p.working===4));
  for (const p of snapshots) {
    assert.equal(p.working+p.waiting+p.completed+p.pending,p.total);
    assert.ok(Math.min(p.waiting,p.working,p.completed,p.pending)>=0);
  }
  assert.equal(snapshots.at(-1).working,0);
  assert.equal(snapshots.at(-1).waiting,6-report.pending);
  assert.equal(report.total,6);
  assert.equal(report.blocked?.reason.code,code);
  assert.equal(report.completed,0);
  assert.ok(report.pending>0 && report.pending<=4);
  assert.equal(pending(),6);
  const rows=failures();
  assert.equal(rows.length,report.pending);
  assert.ok(rows.every(r=>r.scope===(code==='ENOSPC'?'storage':'unknown') && r.occurrences===1));
  assert.doesNotMatch(JSON.stringify(rows),/private/);
  const second=await f.d.archive.run();
  assert.equal(second.pending,1,'background reconciliation does not dispatch beyond the failed item');
  assert.equal(pending(),6);
  assert.equal(failures().reduce((n,row)=>n+row.occurrences,0),rows.length+1);
  fail=false;
  const restored=await f.d.archive.run('total');
  assert.equal(restored.completed,6);
  assert.equal(pending(),0);
  assert.ok(failures().every(r=>r.resolution==='verified'));
});

test('a busy work does not block its neighbour, and a superseding read ticket survives until retry', async t => {
  const f = fixture(t, album);
  const neighbours = ['72','73','74','75'];
  f.library.write(db => {
    const add = db.prepare('INSERT INTO works VALUES(?,?,?)');
    for (const id of neighbours) add.run(id, id, JSON.stringify({ ...album, id, name: id }));
  });
  f.ipc.download(['71', ...neighbours], { scope: 'missing' });
  await f.d.run();
  f.library.write(db => db.exec(`
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','1','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','总收藏','quick','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id)
      VALUES ('step','71','first'), ('step','72','first'), ('step','73','first'), ('step','74','first'), ('step','75','first');
  `));
  const status = id => f.library.read(db => db.prepare(
    "SELECT status FROM read_finalizers WHERE run_id='step' AND work_id=?").get(id).status);
  const release = Promise.withResolvers(), locked = Promise.withResolvers();
  const holding = withWorkFiles(f.d.layout, '71', () => { locked.resolve(); return release.promise; });
  await locked.promise;
  const run = f.d.archive.run('total');
  try {
    const deadline = Date.now() + 10000;
    while (neighbours.some(id => status(id) !== 'complete') && Date.now() < deadline) await delay(20);
    assert.deepEqual(neighbours.map(status), neighbours.map(() => 'complete'));
    assert.equal(status('71'), 'pending');
    f.library.write(db => db.exec("UPDATE read_finalizers SET operation_id='new' WHERE work_id='71'"));
  } finally {
    release.resolve();
    await holding;
    await run;
  }
  assert.equal(status('71'), 'pending');
  await f.d.archive.run('total');
  assert.equal(status('71'), 'complete');
});
test('bulk archive work includes mixed tickets but leaves other sources and newer operations pending', async t => {
  const hashed = new Set();
  const f = fixture(t, album, { fileHook(name, asset) {
    if (name === 'beforeResourceVerify' && asset.key === 'image-0') hashed.add(asset.work_id);
  } });
  const ids = Array.from({length: 34}, (_, i) => String(71 + i));
  f.library.write(db => {
    const add = db.prepare('INSERT INTO works VALUES(?,?,?)');
    for (const id of ids.slice(1)) add.run(id, id, JSON.stringify({ ...album, id, name: id }));
  });
  f.ipc.download(ids, {scope:'missing'});
  await f.d.run();
  hashed.clear();
  f.library.write(db => {
    db.exec(`
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES ('batch','42','1','boot',1,'finalizing','today');
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES ('a','batch',0,'total','总收藏','quick','finalizing'),
               ('b','batch',1,'folder:88','自建','full','finalizing');
    `);
    const ticket = db.prepare("INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES(?,?,'original')");
    for (const id of ids.slice(0,-1)) ticket.run('a',id);
    ticket.run('b',ids[0]);
    ticket.run('b',ids.at(-1));
  });
  const running = f.d.archive.run('total', undefined, {quickRead:true});
  f.library.write(db => db.prepare("UPDATE read_finalizers SET operation_id='new' WHERE work_id=?").run(ids.at(-2)));
  await running;
  assert.deepEqual([...hashed], [ids[0]]);
  const remaining = () => f.library.read(db => db.prepare(
    "SELECT work_id FROM read_finalizers WHERE status='pending' ORDER BY rowid").all().map(r=>r.work_id));
  assert.deepEqual(remaining(), ids.slice(-2));
  await f.d.archive.run();
  assert.deepEqual(remaining(), []);
});

test('only an observation timestamp change reuses verified JSON across restart and full verification', async t => {
  const first = '2026-11-26T12:00:00.000Z', second = '2026-12-02T07:20:00.000Z';
  const third = '2026-12-03T12:00:00.000Z';
  const written = [], verified = [];
  const f = fixture(t, {...album,checkedAt:first,sourceStatus:{state:'available',checkedAt:first}}, {
    fileHook(name,entry) {
      if (name === 'beforeFileWrite' && entry.kind === 'metadata') written.push(entry.workId);
      if (name === 'beforeResourceVerify') verified.push(entry.key);
    }
  });
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  const json = f.file('metadata'), raw = fs.readFileSync(json);
  const before = fs.statSync(json,{bigint:true});
  const row = () => f.rows().find(asset=>asset.key==='metadata');
  const original = row();
  const mediaDigest = digest(fs.readFileSync(f.file('image-0')));
  assert.equal(f.info().checkedAt,first);
  await f.close();
  f.start();
  written.length = 0;
  verified.length = 0;
  f.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.checkedAt',?) WHERE id='71'").run(second));
  await f.d.run();
  assert.equal(written.length,0,'time-only read must not publish another JSON');
  assert.ok(verified.includes('image-0'));
  assert.ok(verified.includes('metadata'));
  assert.deepEqual(fs.readFileSync(json),raw);
  assert.equal(fs.statSync(json,{bigint:true}).mtimeNs,before.mtimeNs);
  assert.deepEqual(row(),original);
  assert.equal(f.query('work-detail',{id:'71'}).checkedAt,second);
  assert.equal(f.library.read(db=>db.prepare("SELECT revision=completed AND error IS NULL AS ok FROM archive_state WHERE work_id='71'").get().ok),1);
  f.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.sourceStatus.checkedAt',?) WHERE id='71'").run(second));
  await f.d.run();
  assert.equal(written.length,1,'nested verification time must still update');
  assert.equal(f.info().checkedAt,second);
  assert.equal(f.info().sourceStatus.checkedAt,second);
  assert.equal(digest(fs.readFileSync(json)),row().sha256);
  assert.equal(digest(fs.readFileSync(f.file('image-0'))),mediaDigest);
  // A real local tag change after a skipped timestamp must export the latest time.
  f.library.write(db=>{
    db.prepare("UPDATE works SET body=json_set(body,'$.checkedAt',?) WHERE id='71'").run(third);
    db.prepare("INSERT INTO work_tags VALUES('71','原图')").run();
  });
  await f.d.run();
  assert.equal(written.length,2);
  assert.deepEqual(f.info().localTags,['原图']);
  assert.equal(f.info().checkedAt,third);
});

test('timestamp reuse requires an intact JSON, finishes both scopes and rejects stale file identity', async t => {
  const first='2026-11-26T12:00:00.000Z', second='2026-12-02T07:20:00.000Z';
  const f=fixture(t,{...album,checkedAt:first});
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  const file=f.file('metadata'), raw=fs.readFileSync(file);
  const ticket = id => f.library.write(db=>{
    db.prepare("INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES (?,'42','1','boot',1,'finalizing','today')").run(id);
    const step=db.prepare("INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status) VALUES (?,?,?,?,'收藏','quick','finalizing')");
    const add=db.prepare("INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES (?,'71',?)");
    for(const [n,source] of ['total','folder:88'].entries()){
      step.run(id+n,id,n,source);
      add.run(id+n,id+n);
    }
    db.prepare("UPDATE works SET body=json_set(body,'$.checkedAt',?) WHERE id='71'").run(second);
  });
  const pending = () => f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  const finish = () => f.d.archive.run('total',undefined,{quickRead:true});
  ticket('both');
  await finish();
  assert.equal(pending(),0);
  assert.deepEqual(fs.readFileSync(file),raw);

  // Identical bytes at the same name do not prove ownership.
  fs.renameSync(file,file+'.original');
  fs.writeFileSync(file,raw);
  ticket('conflict');
  await finish();
  assert.equal(pending(),2);
  assert.deepEqual(fs.readFileSync(file),raw);
  fs.renameSync(file,file+'.foreign');
  fs.renameSync(file+'.original',file);
  await finish();
  assert.equal(pending(),0);
  assert.deepEqual(fs.readFileSync(file),raw);

  fs.unlinkSync(file);
  ticket('missing');
  await finish();
  assert.equal(pending(),0);
  assert.equal(f.info().checkedAt,second);
  assert.deepEqual(fs.readFileSync(file+'.foreign'),raw);
});
test('damaged JSON cannot be reused by observation-only cleanup or clear a pending receipt',async t=>{
  let replacements=0;
  const f=fixture(t,{...album,checkedAt:'2026-12-01T00:00:00.000Z'},{
    fileHook(name){if(name==='beforeMetadataExchange')replacements++;}
  });
  f.ipc.download([album.id],{scope:'missing'});
  await f.d.run();
  const file=f.file('metadata'),raw=fs.readFileSync(file);
  const malformed=Buffer.from(raw);
  malformed[0]=0x21;
  assert.throws(()=>JSON.parse(malformed),SyntaxError);
  fs.writeFileSync(file,malformed);
  f.library.write(db=>db.exec(`
    UPDATE works SET body=json_set(body,'$.checkedAt','2026-12-02T00:00:00.000Z') WHERE id='71';
    INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES ('batch','42','fixture','boot',1,'finalizing','today');
    INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
      VALUES ('step','batch',0,'total','total','quick','finalizing');
    INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES ('step','71','op');
  `));
  const state=()=>f.library.read(db=>db.prepare("SELECT status FROM read_finalizers WHERE operation_id='op'").get().status);
  for(const quickRead of [true,false]){
    const report=await f.d.archive.run('total',undefined,{quickRead});
    assert.equal(report.pending,1);
    assert.equal(state(),'pending');
    assert.deepEqual(fs.readFileSync(file),malformed);
    assert.equal(replacements,0);
    assert.equal(f.rows().find(r=>r.key==='metadata').sha256,digest(raw));
  }
  // Move the damaged copy aside explicitly. Recovery may fill an absent file,
  // but it must never overwrite the unverified bytes above.
  fs.renameSync(file,file+'.held');
  await f.close();
  f.start();
  assert.equal((await f.d.archive.run('total')).completed,1);
  assert.equal(state(),'complete');
  assert.deepEqual(fs.readFileSync(file+'.held'),malformed);
  assert.equal(f.info().checkedAt,'2026-12-02T00:00:00.000Z');
});

test('repairing one failed JSON after reopening preserves five independent source orders and uses the strictest ticket', async t => {
  let fail = false, requests = 0;
  const verified = [];
  const f = fixture(t,album,{
    fetchAsset: async () => {
      requests++;
      return new Response(small,{headers:{'Content-Type':'image/png'}});
    },
    fileHook(name,asset) {
      if (name === 'beforeResourceVerify') verified.push(asset.key);
      if (fail && name === 'beforeMetadataExchange')
        throw Object.assign(Error('synthetic conflict'),{code:'EBUSY'});
    }
  });
  f.ipc.download(['71'],{scope:'missing'});
  await f.d.run();
  const before = requests;
  assert.ok(before>0);
  const image = digest(fs.readFileSync(f.file('image-0')));
  const position = [1257,35,81,4,18];
  // Seed the committed page boundary, independently of the read scheduler.
  function publish(i) {
    const source = i ? 'folder:'+i : 'total', run='step'+i;
    f.library.write(db=>{
      if (i===0) db.exec(`
        INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
          VALUES ('batch','42','fixture','boot',1,'finalizing','today');
        INSERT INTO works VALUES ('70','before','{}'),('72','after','{}');
        UPDATE works SET body=json_set(body,'$.caption','first') WHERE id='71';
      `);
      if (i===2) db.exec("UPDATE works SET body=json_set(body,'$.caption','latest') WHERE id='71'");
      db.prepare(`INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES (?,'batch',?,?,?,?, 'finalizing')`).run(run,i,source,source,i===4?'full':'quick');
      db.prepare(`INSERT INTO source_read_runs(job_id,job_epoch,auth_epoch,uid,source_id,active,received)
        VALUES (?,1,'fixture','42',?,0,?)`).run(run,source,position[i]+2);
      for(const [offset,id] of ['70','71','72'].entries()){
        const rank = position[i]+offset-1;
        db.prepare('INSERT OR REPLACE INTO source_members VALUES(?,?,?,?)').run(source,id,rank,i+1);
        db.prepare('INSERT INTO source_read_items VALUES(?,?,NULL,?)').run(run,id,rank);
      }
      db.prepare("INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES (?,'71',?)").run(run,'op'+i);
    });
  }
  const pending=()=>f.library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  const orders=()=>f.library.read(db=>db.prepare(`SELECT s.source_id,i.work_id,i.observed,m.position,m.order_generation
    FROM read_steps s JOIN source_read_items i ON s.id=i.job_id
    JOIN source_members m ON m.source_id=s.source_id AND m.work_id=i.work_id
    ORDER BY s.ordinal,i.observed`).all());
  publish(0);
  fail=true;
  await f.d.archive.run('total',undefined,{quickRead:true});
  assert.equal(pending(),1);
  assert.ok(f.library.read(db=>db.prepare("SELECT error FROM archive_state WHERE work_id='71'").get().error));
  const failures=()=>f.library.read(db=>db.prepare("SELECT * FROM archive_failures WHERE work_id='71' ORDER BY id").all());
  const failure=failures()[0];
  assert.equal(failure.scope,'unknown','a busy file alone cannot prove a local issue');
  assert.equal(failure.code,'EBUSY');
  assert.equal(failure.stage,'publication');
  assert.deepEqual(JSON.parse(failure.tickets),[['step0','op0']]);
  assert.equal(failure.occurrences,1);
  assert.equal(failure.resolution,null);
  for (let i=1;i<5;i++) publish(i);
  assert.equal(f.library.read(db=>db.prepare("SELECT error FROM archive_state WHERE work_id='71'").get().error),null);
  assert.deepEqual(failures(),[failure]);
  assert.equal(f.query('check-history',{}).problems.registration,1);
  const expected=orders();
  assert.equal(expected.length,15);
  assert.deepEqual(expected.filter(r=>r.work_id==='71').map(r=>r.observed),position);
  assert.equal(pending(),5);
  await f.close();
  fail=false;
  verified.length=0;
  f.start();
  assert.deepEqual(failures(),[failure]);
  const report = await f.d.archive.run('total',undefined,{quickRead:true});
  assert.deepEqual(report,{total:1,completed:1,pending:0,blocked:null});
  assert.equal(pending(),0);
  const closed=failures()[0];
  assert.equal(closed.resolution,'verified');
  assert.ok(closed.resolved_revision>failure.revision);
  assert.deepEqual(JSON.parse(closed.tickets),[['step0','op0']]);
  assert.equal(f.query('check-history',{}).problems.registration ?? 0,0);
  assert.equal(f.library.read(db=>db.prepare(`SELECT count(*) n FROM read_finalizers f
    JOIN archive_state a ON a.work_id=f.work_id WHERE f.work_id='71' AND f.status='complete'
    AND a.completed=a.revision AND a.error IS NULL`).get().n),5);
  assert.ok(verified.includes('image-0'));
  assert.equal(f.info().caption,'latest');
  assert.equal(digest(fs.readFileSync(f.file('image-0'))),image);
  const metadata=fs.readFileSync(f.file('metadata'));
  assert.equal(digest(metadata),f.rows().find(row=>row.key==='metadata').sha256);
  await f.d.archive.run('folder:4');
  assert.deepEqual(fs.readFileSync(f.file('metadata')),metadata);
  assert.deepEqual(orders(),expected);
  assert.equal(requests,before);
});

test('quick reads reuse only stamped media; full, mixed and legacy tickets hash the bytes', async t => {
  const verified = [];
  const f = fixture(t, album, { fileHook(name, asset) {
    if (name === 'beforeResourceVerify') verified.push(asset.key);
  } });
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  function ticket(id, mode, source = 'total') {
    f.library.write(db => {
      db.prepare(`INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES (?,'42','1','boot',1,'finalizing','today')`).run(id);
      db.prepare(`INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES (?,?,0,?,'收藏',?,'finalizing')`).run(id, id, source, mode);
      db.prepare("INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES (?,'71',?)").run(id,id);
    });
  }
  async function finish(quickRead) {
    verified.length = 0;
    await f.d.archive.run('total', undefined, { quickRead });
    return f.library.read(db => db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n);
  }
  ticket('q1','quick');
  f.library.write(db => db.exec("UPDATE works SET body=json_set(body,'$.caption','新说明') WHERE id='71'"));
  assert.equal(await finish(true), 0);
  assert.equal(f.info().caption, '新说明');
  assert.ok(verified.includes('metadata'));
  assert.ok(!verified.includes('image-0'));
  const metadataBefore = fs.statSync(f.file('metadata'), { bigint: true });
  ticket('same-json','quick');
  assert.equal(await finish(true), 0);
  assert.equal(verified.filter(key => key === 'metadata').length, 1);
  assert.equal(fs.statSync(f.file('metadata'), { bigint: true }).mtimeNs, metadataBefore.mtimeNs);
  ticket('full','full');
  assert.equal(await finish(false), 0);
  assert.ok(verified.includes('image-0'));
  ticket('q2','quick');
  ticket('other-full','full','folder:88');
  assert.equal(await finish(true), 0);
  assert.ok(verified.includes('image-0'));
  for (const value of ["json_set(body,'$.registeredChangeNs','1')", "json_remove(body,'$.registeredChangeNs')"]) {
    ticket(randomUUID(), 'quick');
    f.library.write(db => db.exec(`UPDATE file_commits SET body=${value}
      WHERE resource_id='71:image-0' AND stage='registered'`));
    assert.equal(await finish(true), 0);
    assert.ok(verified.includes('image-0'));
  }
  ticket('missing-json','quick');
  fs.unlinkSync(f.file('metadata'));
  assert.equal(await finish(true), 0);
  assert.equal(f.info().caption, '新说明');
  const jsonFile = f.file('metadata');
  const original = jsonFile + '.original';
  fs.renameSync(jsonFile, original);
  fs.copyFileSync(original, jsonFile);
  ticket('replaced-json','quick');
  assert.equal(await finish(true), 1);
  fs.unlinkSync(jsonFile);
  fs.renameSync(original, jsonFile);
  assert.equal(await finish(true), 0);
  ticket('missing','quick');
  fs.unlinkSync(f.file('image-0'));
  assert.equal(await finish(true), 1);
  assert.ok(f.library.read(db => db.prepare("SELECT error FROM archive_state WHERE work_id='71'").get().error));
});
test('file journal lookups retain unfinished stages and displaced metadata without decoding settled history', t => {
  const f = fixture(t, album);
  const {store} = f.d;
  const stages = ['cancelled', 'registered', 'cleaned', 'moving', 'verified', 'staged', 'review', 'registered'];
  f.library.write(db => {
    const add = db.prepare("INSERT INTO file_commits VALUES(?,'71',NULL,?,?,?)");
    for (const [i,stage] of stages.entries()) {
      const body = i === 7 ? {key:'metadata', discardPrevious:true} : {};
      add.run(String(i),stage,JSON.stringify(body),i);
    }
  });
  const ids = rows => rows.map(row => row.id);
  assert.deepEqual(ids(store.pendingFileCommits('71')), ['3','4','5','6']);
  assert.deepEqual(ids(store.cleanupFileCommits('71')), ['3','4','5','6','7']);
  assert.equal(store.fileCommits('71').length, stages.length);
  f.library.write(db => db.exec("UPDATE file_commits SET body='{}' WHERE id='7'"));
  assert.deepEqual(ids(store.cleanupFileCommits('71')), ['3','4','5','6']);
});

test('archive allocation follows Unicode owners across replacements, rollbacks and other connections', async (t) => {
  const f = fixture(t, album);
  const { store, layout } = f.d;
  const allocate = async (workId) => (await ensureHome({ store, layout, workId })).home.workFolder;
  const home = (workFolder) => JSON.stringify({ home: { kind: 'collection', id: '__all__', folder: '收藏', workFolder } });
  f.library.write((db) => {
    const put = db.prepare('INSERT INTO works VALUES(?,?,?)');
    for (const [id, name] of [
      ['72', 'E\u0301té'], ['73', 'Été'], ['74', '新名'], ['75', '还原'],
      ['76', '外部'], ['77', '删除后'], ['78', '无效路径检查'], ['80', '已有作品']
    ]) put.run(id, name, JSON.stringify({ ...album, id, name }));
  });

  await allocate('71');
  const replace = (db, folder) => db.prepare("INSERT OR REPLACE INTO archive_homes VALUES('80',?)").run(home(folder));
  replace(store.db, 'ÉTÉ-作者');
  assert.equal(await allocate('72'), 'Été-作者-72');
  replace(store.db, '新名-作者');
  assert.equal(await allocate('73'), 'Été-作者');
  assert.equal(await allocate('74'), '新名-作者-74');

  const update = (db, folder) => db.prepare("UPDATE archive_homes SET body=? WHERE work_id='80'").run(home(folder));
  update(store.db, '还原-作者');
  assert.throws(() => store.withWrite((db) => {
    db.exec("DELETE FROM archive_homes WHERE work_id='80'");
    throw Error('roll back');
  }), /roll back/);
  assert.equal(await allocate('75'), '还原-作者-75');

  f.library.write((db) => update(db, '外部-作者'));
  assert.equal(await allocate('76'), '外部-作者-76');
  update(store.db, '删除后-作者');
  store.db.exec("DELETE FROM archive_homes WHERE work_id='80'");
  assert.equal(await allocate('77'), '删除后-作者');

  store.db.exec('BEGIN');
  try {
    replace(store.db, '..');
    await assert.rejects(allocate('78'), { code: 'NAS_FILE_PATH' });
  } finally {
    store.db.exec('ROLLBACK');
  }
  replace(store.db, '..');
  await assert.rejects(allocate('78'), { code: 'NAS_FILE_PATH' });
  f.library.write((db) => db.exec("DELETE FROM archive_homes WHERE work_id='80'"));
  assert.equal(await allocate('78'), '无效路径检查-作者');
});

test('archive lookups rebind keys, respect rollback and do not retain proof across stores or reopen',async t=>{
  const a=fixture(t,album),b=fixture(t,{...album,name:'other'});
  for(const f of [a,b]){
    f.ipc.download([album.id],{scope:'missing'});
    await f.d.run();
  }
  const read=(f,key='image-0')=>resolveResource({store:f.d.store,layout:f.d.layout,workId:album.id,key,verify:'if-changed'});
  const saved=await read(a),other=await read(b);
  assert.notDeepEqual(saved.identity,other.identity);
  assert.equal((await read(a,'metadata')).key,'metadata');
  assert.equal(await read(a,'image-1'),null);
  const revision=()=>archiveRevision(a.d.store,album.id);
  const start=revision();
  const proof=()=>registeredAssetProof(a.d.store.db,album.id,saved);
  const before=proof();
  a.d.store.withWrite(db=>{
    db.exec('SAVEPOINT changed');
    db.prepare("UPDATE file_commits SET stage='cleaned' WHERE resource_id=?").run(saved.id);
    db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(saved.id);
    db.prepare('UPDATE works SET title=? WHERE id=?').run('temporary',album.id);
    assert.equal(proof(),undefined);
    assert.ok(revision()>start);
    assert.throws(()=>assertResourceCurrent({store:a.d.store,resource:saved}),{code:'NAS_FILE_REVIEW'});
    db.exec('ROLLBACK TO changed; RELEASE changed');
    assert.deepEqual(proof(),before);
    assert.equal(revision(),start);
    assertResourceCurrent({store:a.d.store,resource:saved});
  });
  const home=a.library.read(db=>db.prepare('SELECT body FROM archive_homes WHERE work_id=?').get(album.id).body);
  const writeHome=value=>a.library.write(db=>db.prepare('UPDATE archive_homes SET body=? WHERE work_id=?').run(value,album.id));
  const changed=JSON.parse(home);
  changed.identity.ino='not-the-same';
  writeHome(JSON.stringify(changed));
  await assert.rejects(read(a),{code:'NAS_FILE_REVIEW'});
  assert.deepEqual((await read(b)).identity,other.identity);
  writeHome(home);
  assert.deepEqual((await read(a)).identity,saved.identity);
  await a.close();
  a.start();
  assert.deepEqual(proof(),before);
  assert.deepEqual((await read(a)).identity,saved.identity);
});

test('each asset rechecks the pinned roots and the actual work directory even after a successful quick read',async t=>{
  const f=fixture(t,album);
  f.ipc.download([album.id],{scope:'missing'});
  await f.d.run();
  const {store,layout}=f.d;
  const read=(target=layout)=>resolveResource({store,layout:target,workId:album.id,key:'image-0',verify:'if-changed'});
  const saved=await read();
  assert.equal(saved.file,f.file('image-0'));
  assert.equal(layout.checkedMediaRoot(),layout.media);
  assert.equal((await read({...layout})).sha256,saved.sha256);
  await assert.rejects(read({...layout,staging:layout.media}),{code:'NAS_FILE_PATH'});

  // A fresh stat is required for every pinned path, not just when opening the store.
  const lstat=fs.lstatSync;
  for(const changed of [layout.root,layout.media,layout.staging,path.join(layout.staging,'worker.sqlite'),path.join(layout.root,'library.sqlite')]){
    const probe=t.mock.method(fs,'lstatSync',function(file,...args){
      const stat=lstat(file,...args);
      if(file===changed)stat.ino+=1n;
      return stat;
    });
    try{await assert.rejects(read(),/身份发生变化/);}
    finally{probe.mock.restore();}
    assert.equal((await read()).sha256,saved.sha256);
  }
  // Even a genuine saved file does not belong to an unregistered parent.
  const dir=path.dirname(saved.file),other=dir+'-held',held=path.join(other,path.basename(saved.file));
  fs.renameSync(dir,other);
  try{
    fs.mkdirSync(dir);
    fs.renameSync(held,saved.file);
    try{await assert.rejects(read(),{code:'NAS_FILE_REVIEW'});}
    finally{
      fs.renameSync(saved.file,held);
      fs.rmdirSync(dir);
    }
  }finally{fs.renameSync(other,dir);}
  assert.equal((await read()).sha256,saved.sha256);
});

test('real download and tag commands reconcile one copy, folder collisions, old homes and stale metadata', async (t) => {
  let hook;
  const f = fixture(t, album, { fileHook: (name, args) => hook?.(name, args) });
  f.ipc.download([album.id], { scope: 'missing' });
  await f.d.run();
  assert.equal(f.state('71').state, 'complete');
  const inode = fs.statSync(f.file('image-0'), { bigint: true }).ino;
  f.command('set-tags', { id: '71', tags: ['本地标签'] });
  await f.d.run();
  assert.deepEqual(f.info().localTags, ['本地标签']);
  const updateName = (name) =>
    f.library.write((db) =>
      db.prepare("UPDATE works SET title=?,body=json_set(body,'$.name',?) WHERE id='71'").run(name, name)
    );
  updateName('新标题');
  const foreign = path.join(f.d.layout.media, '收藏', '新标题-作者');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, '不可覆盖'), '保留');
  await f.d.run();
  assert.equal(path.basename(path.dirname(f.file('metadata'))), '新标题-作者-71');
  f.library.write((db) => {
    db.exec(
      "INSERT INTO read_sources VALUES('folder:88','42','自建夹','{}',1,0); INSERT INTO source_members VALUES('folder:88','71',0,0)"
    );
  });
  await f.d.run();
  const firstHome = path.dirname(f.file('metadata'));
  assert.equal(f.info().collectionId, '88');
  const {revision,scope}=f.query('list-works',{source:'folder:88'});
  const removal=f.command('preview-removal',{scope:'membership',selection:{source:'folder:88',ids:['71'],all:false,revision,scope}});
  f.command('confirm-removal',{token:removal.token});
  await f.d.run();
  assert.equal(path.dirname(f.file('metadata')), firstHome);
  assert.equal(fs.statSync(f.file('image-0'), { bigint: true }).ino, inode);
  assert.equal(f.rows().filter((r) => r.kind === 'image').length, 1);
  assert.equal(fs.readFileSync(path.join(foreign, '不可覆盖'), 'utf8'), '保留');
  hook = (name) => {
    if (name === 'beforeMetadataExchange') {
      hook = null;
      f.library.write((db) =>
        db.exec("UPDATE works SET body=json_set(body,'$.caption','最终值') WHERE id='71'")
      );
    }
  };
  f.library.write((db) => db.exec("UPDATE works SET body=json_set(body,'$.caption','旧修改') WHERE id='71'"));
  await f.d.run();
  assert.notEqual(f.info().caption, '旧修改');
  await f.d.run();
  assert.equal(f.info().caption, '最终值');
  assert.equal(
    digest(fs.readFileSync(f.file('metadata'))),
    f.rows().find((r) => r.key === 'metadata').sha256
  );
});

test('directory move killed after rename restarts by inode and retains a changed target for review', async (t) => {
  const f = fixture(t, album);
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  const old = f.file('image-0');
  const stat = fs.statSync(old, { bigint: true });
  f.library.write((db) =>
    db.exec("UPDATE works SET title='移夹',body=json_set(body,'$.name','移夹') WHERE id='71'")
  );
  await f.close();
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {openLibrary} from './server/library.mjs';
    import {createDownloads} from './server/downloads.mjs';
    const root=process.argv[1],library=openLibrary({root}),d=createDownloads({root,library,
      fileHook(name,args){if(name==='afterFilePlacement' && args.kind==='move')process.kill(process.pid,'SIGKILL');}});
    await d.run();`,
      f.root
    ],
    { cwd: repo, windowsHide: true }
  );
  assert.notEqual(child.status, 0);
  assert.equal(
    f.library.read((db) => db.prepare("SELECT count(*) AS n FROM file_commits WHERE stage='moving'").get().n),
    1
  );
  assert.equal(fs.existsSync(old), false);
  f.start();
  await f.d.run();
  assert.equal(fs.statSync(f.file('image-0'), { bigint: true }).ino, stat.ino);
  assert.equal(f.info().workName, '移夹');
  fs.renameSync(f.file('image-0'), f.file('image-0') + '.backup');
  fs.writeFileSync(f.file('image-0'), small);
  f.command('set-tags', { id: '71', tags: ['待核对'] });
  await f.d.run();
  assert.notDeepEqual(f.info().localTags, ['待核对']);
  assert.match(
    f.library.read((db) => db.prepare("SELECT error FROM archive_state WHERE work_id='71'").get().error),
    /核对|登记/
  );
});

for (const mutation of ['added', 'same-bytes-replaced', 'modified', 'missing']) {
  test('restart before journaled rename rejects a source whose inventory was ' + mutation, async (t) => {
    const f = fixture(t, album);
    f.ipc.download(['71'], { scope: 'missing' });
    await f.d.run();
    const file = f.file('image-0'),
      directory = path.dirname(file);
    f.library.write((db) =>
      db.exec("UPDATE works SET title='移动后',body=json_set(body,'$.name','移动后') WHERE id='71'")
    );
    await f.close();
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {openLibrary} from './server/library.mjs';
      import {createDownloads} from './server/downloads.mjs';
      const root=process.argv[1],library=openLibrary({root}),d=createDownloads({root,library,
        fileHook(name){if(name==='beforeFileMove')process.kill(process.pid,'SIGKILL');}});
      await d.run();`,
        f.root
      ],
      { cwd: repo, windowsHide: true }
    );
    assert.notEqual(child.status, 0);
    assert.equal(
      f.library.read((db) => db.prepare("SELECT COUNT(*) n FROM file_commits WHERE stage='moving'").get().n),
      1
    );
    if (mutation === 'added') fs.writeFileSync(path.join(directory, '外部文件'), '保留');
    if (mutation === 'same-bytes-replaced') {
      fs.renameSync(file, path.join(path.dirname(directory), '原图'));
      fs.copyFileSync(path.join(path.dirname(directory), '原图'), file);
    }
    if (mutation === 'modified') fs.writeFileSync(file, Buffer.alloc(small.length, 7));
    if (mutation === 'missing') fs.renameSync(file, path.join(path.dirname(directory), '原图'));
    f.start();
    await f.d.run();
    assert.equal(fs.existsSync(directory), true);
    assert.equal(fs.existsSync(path.join(path.dirname(directory), '移动后-作者')), false);
    assert.equal(
      f.library.read(
        (db) =>
          db.prepare("SELECT revision<>completed dirty FROM archive_state WHERE work_id='71'").get().dirty
      ),
      1
    );
    if (mutation === 'added') {
      assert.equal(fs.readFileSync(path.join(directory, '外部文件'), 'utf8'), '保留');
      fs.renameSync(path.join(directory, '外部文件'), path.join(path.dirname(directory), '用户另存'));
      await f.d.run();
      assert.equal(f.info().workName, '移动后');
    }
  });
}

test('repeated folder discovery and count-only updates perform no archive hashing; real presence and name changes reconcile', async (t) => {
  let entries = [{ id: '88', name: '归档夹', count: 1 }];
  let digests = 0;
  const f = fixture(t, album, {
    source: { account: () => ({ uid: '42', authEpoch: 'fixture' }), discoverFolders: async () => entries },
    fileHook(name) {
      if (name === 'beforeResourceVerify') digests++;
    }
  });
  await f.discover();
  f.command('add-folders', { ids: ['88'] });
  f.library.write((db) => db.exec("INSERT INTO source_members VALUES('folder:88','71',0,0)"));
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  const revision = () =>
    f.library.read(
      (db) => db.prepare("SELECT revision FROM archive_state WHERE work_id='71'").get()?.revision ?? 0
    );
  const baseline = revision();
  let wakes = 0;
  const drain = f.d.run;
  f.d.run = () => {
    wakes++;
    return drain();
  };
  for (const count of [1, 1, 9]) {
    entries = [{ ...entries[0], count }];
    digests = 0;
    await f.discover();
    assert.equal(wakes, 0);
    await drain();
    assert.equal(revision(), baseline);
    assert.equal(digests, 0);
  }
  entries = [{ ...entries[0], name: '新夹名' }];
  await f.discover();
  await f.d.run();
  const renamed = revision();
  assert.ok(renamed > baseline);
  assert.ok(digests > 0);
  assert.equal(f.info().collection, '新夹名');
  entries = [];
  digests = 0;
  await f.discover();
  await f.d.run();
  assert.ok(revision() > renamed);
  assert.ok(digests > 0);
});

test('multiple author sources use sorted IDs after membership recreation, and later works share the original author directory', async (t) => {
  const f = fixture(t, album);
  f.library.write((db) =>
    db.exec(
      "DELETE FROM source_members; INSERT INTO read_sources VALUES('author:B','42','作者B','{}',1,0),('author:A','42','原昵称','{}',1,0); INSERT INTO source_members VALUES('author:B','71',0,0),('author:A','71',0,0)"
    )
  );
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  const first = f.info();
  assert.equal(first.collectionId, 'author:A');
  const authorDir = path.dirname(path.dirname(f.file('image-0')));
  const second = { ...album, id: '73', name: '另外的作品' };
  f.library.write((db) => {
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(second.id, second.name, JSON.stringify(second));
    db.exec(
      "DELETE FROM source_members; INSERT INTO source_members VALUES('author:A','71',0,0),('author:B','71',0,0),('author:B','73',1,0),('author:A','73',1,0); UPDATE read_sources SET name='新昵称' WHERE source_id='author:A'"
    );
  });
  f.ipc.download(['73'], { scope: 'missing' });
  await f.d.run();
  const secondRow = f.d.store.resources('73').find((row) => row.key === 'metadata');
  const secondPath = path.join(f.d.layout.media, secondRow.relative_path);
  assert.equal(path.dirname(path.dirname(secondPath)), authorDir);
  assert.equal(JSON.parse(fs.readFileSync(secondPath)).collectionId, 'author:A');
  assert.equal(JSON.parse(fs.readFileSync(secondPath)).collection, '新昵称');
});

test('an author-owned archive keeps its physical directory after collection and title changes', async (t) => {
  const f = fixture(t, album);
  f.library.write((db) =>
    db.exec(
      "DELETE FROM source_members; INSERT INTO read_sources VALUES('author:creator1','42','昵称','{}',1,0); INSERT INTO source_members VALUES('author:creator1','71',0,0)"
    )
  );
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  const original = f.file('image-0');
  assert.equal(f.info().collectionId, 'author:creator1');
  const other = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {openLibrary} from './server/library.mjs';
    import {createDownloads} from './server/downloads.mjs';
    const root=process.argv[1],library=openLibrary({root});
    try{createDownloads({root,library});process.exitCode=1;}catch(e){process.exitCode=/locked|busy/i.test(e.message)?0:2;}`,
      f.root
    ],
    { cwd: repo, windowsHide: true }
  );
  assert.equal(other.status, 0);
  f.library.write((db) =>
    db.exec(
      "INSERT INTO source_members VALUES('total','71',0,0); UPDATE read_sources SET name='新昵称' WHERE source_id='author:creator1'; UPDATE works SET title='新名称',body=json_set(body,'$.name','新名称') WHERE id='71'"
    )
  );
  await f.d.run();
  assert.equal(f.file('image-0'), original);
  assert.equal(f.info().workName, '新名称');
  assert.equal(f.info().collection, '新昵称');
  assert.equal(f.info().collectionId, 'author:creator1');
});

const python =
  process.env.CANGXIA_TEST_COVER_PYTHON ||
  (process.platform === 'win32' &&
  fs.existsSync(
    path.join(repo, '.test-output/baseline-08e6436/.test-output/cover-build-venv/Scripts/python.exe')
  )
    ? path.join(repo, '.test-output/baseline-08e6436/.test-output/cover-build-venv/Scripts/python.exe')
    : null);
test(
  'bulk NAS repair runs original matcher, compares native crop and bytes, rejects unrelated images, prefers full platform pixels',
  { skip: !python && 'requires pinned OpenCV runtime' },
  async (t) => {
    const files = fs.mkdtempSync(path.join(tmpdir(), 'cx-hd-fixtures-'));
    t.after(() => fs.rmSync(files, { recursive: true, force: true, maxRetries: 5 }));
    execFileSync(python, ['-I', path.join(repo, 'tests/server-edition/fixtures/archive-cover.py'), files], {
      windowsHide: true
    });
    const film = {
      id: '72',
      name: '高清视频',
      type: 'video',
      author: { nickname: '合成' },
      videoUrls: ['https://v3.douyinvod.com/video'],
      coverUrls: ['https://p3.douyinpic.com/ref']
    };
    for (const [mode, reference] of [
      ['only-video-platform', 'reference'],
      ['only-video-frame', 'reference'],
      ['only-video-wrong', 'wrong'],
      ['reread-disjoint', 'reference'],
      ['reread-retained', 'reference'],
      ['late-disjoint', 'reference'],
      ['reread-fallback', 'reference'],
      ['recovery-disjoint', 'reference'],
      ['parsed-upgrade', 'reference'],
      ['changed-video', 'reference'],
      ['disjoint-cover', 'reference'],
      ['frame', 'reference'],
      ['reject', 'wrong'],
      ['platform', 'reference'],
      ['original', 'hd'],
      ['swapped', 'reference'],
      ['cancel', 'reference']
    ]) {
      const onlyVideo = mode.startsWith('only-video');
      let late = false;
      const parsed = (extra = false, changed = false) =>
        parseSourceDetail({
          workId: '72',
          status: 200,
          observedAt: '2026-11-26T10:00:00Z',
          text: JSON.stringify({
            aweme_detail: {
              aweme_id: '72',
              item_title: '高清视频',
              author: { uid: '12', nickname: '合成' },
              video: {
                vid: changed ? 'new-video' : 'same-video',
                play_addr: { uri: 'video-id', url_list: film.videoUrls },
                cover: {
                  uri: mode === 'reread-fallback' && extra ? 'alternate-page' : 'page-cover',
                  url_list:
                    (mode === 'disjoint-cover' ||
                      mode === 'reread-disjoint' ||
                      mode === 'reread-fallback' ||
                      late) &&
                    extra
                      ? ['https://p3.douyinpic.com/other-page']
                      : film.coverUrls
                },
                ...(extra
                  ? { origin_cover: { uri: 'origin-hd', url_list: ['https://p3.douyinpic.com/hd'] } }
                  : mode === 'reread-fallback'
                    ? { origin_cover: { uri: 'origin-hd', url_list: ['https://p3.douyinpic.com/tiny'] } }
                    : {})
              }
            }
          })
        });
      const realParser = [
        'parsed-upgrade',
        'changed-video',
        'disjoint-cover',
        'reread-disjoint',
        'reread-retained',
        'late-disjoint',
        'reread-fallback',
        'recovery-disjoint'
      ].includes(mode);
      const work = realParser ? parsed() : structuredClone(film);
      if (realParser)
        assert.equal(
          parsed(true).mediaQuality.identities.cover === work.mediaQuality.identities.cover,
          mode === 'reread-fallback'
        );
      let high = false,
        repair = false,
        fetchedVideo = 0;
      let intercepted = false;
      const f = fixture(t, work, {
        coverPython: python,
        fileHook(name, event) {
          if (
            mode === 'recovery-disjoint' &&
            !intercepted &&
            name === 'beforeFormalPlacement' &&
            path.basename(event.file).startsWith('高清封面-')
          ) {
            intercepted = true;
            throw Object.assign(Error('simulated storage interruption'), { code: 'EIO' });
          }
          if (
            mode === 'late-disjoint' &&
            !late &&
            name === 'beforeFormalPlacement' &&
            path.basename(event.file).startsWith('高清封面-')
          ) {
            late = true;
            f.library.write((db) =>
              saveWorks(db, { works: [parsed(true)], aux: { audioSourceHints: [], creatorProfiles: [] } })
            );
          }
          if (
            intercepted ||
            !['swapped', 'cancel'].includes(mode) ||
            name !== 'beforeFormalPlacement' ||
            !path.basename(event.file).startsWith('视频截帧-')
          )
            return;
          intercepted = true;
          if (mode === 'cancel') f.command('control-download', { action: 'cancel', jobId: 'hd:72' });
          else {
            const original = f.file('video');
            fs.renameSync(original, original + '.saved');
            fs.copyFileSync(original + '.saved', original);
          }
        },
        source: {
          account: () => ({ uid: '42', authEpoch: 'fixture' }),
          readDetail: async () => parsed(true),
          readDownloadDetail: async () =>
            realParser
              ? parsed(repair, repair && mode === 'changed-video')
              : {
                  ...work,
                  coverUrls: high ? ['https://p3.douyinpic.com/hd', ...work.coverUrls] : work.coverUrls
                }
        },
        fetchAsset: async (url) => {
          if (url.endsWith('/tiny')) return new Response(small, { headers: { 'Content-Type': 'image/png' } });
          if (url.endsWith('/video')) fetchedVideo++;
          else if (onlyVideo && !repair) return new Response(null, { status: 404 });
          return new Response(
            fs.readFileSync(
              path.join(
                files,
                url.endsWith('/video') ? 'video.mp4' : url.endsWith('/hd') ? 'hd.png' : reference + '.png'
              )
            ),
            { headers: { 'Content-Type': url.endsWith('/video') ? 'video/mp4' : 'image/png' } }
          );
        }
      });
      f.ipc.download(['72'], { scope: 'missing' });
      await f.d.run();
      assert.equal(f.state('72').state, onlyVideo ? 'failed' : 'complete', JSON.stringify(f.state('72')));
      assert.equal(
        f.rows().some((r) => r.key === 'cover'),
        !onlyVideo
      );
      if (mode.startsWith('reread-')) {
        const { jobId } = f.command('start-read', { source: { kind: 'link', id: '72' }, mode: 'full' });
        let job;
        for (let n = 0; n < 600; n++) {
          job = f.query('read-job', { jobId });
          if (job.status === 'complete') break;
          await delay(10);
        }
        assert.equal(job.status, 'complete', JSON.stringify(job));
        const row = f.library.read((db) =>
          JSON.parse(db.prepare("SELECT body FROM works WHERE id='72'").get().body)
        );
        assert.equal(row.mediaQuality.identities.cover, parsed(true).mediaQuality.identities.cover);
        assert.equal(
          row.coverVariants.some((v) => v.urls.includes(film.coverUrls[0])),
          mode === 'reread-retained'
        );
        assert.equal(
          digest(fs.readFileSync(f.file('cover'))),
          digest(fs.readFileSync(path.join(files, 'reference.png')))
        );
      }
      repair = true;
      high = mode === 'platform' || mode === 'only-video-platform';
      const { revision, scope } = f.query('list-works', { source: 'all' });
      const enqueue = () =>
        f.ipc.catalogueAction('repair-cover', {
          source: 'all',
          revision,
          scope,
          all: true,
          ids: [],
          confirmedCount: 1
        });
      if (mode === 'reread-disjoint' || mode === 'reread-fallback') {
        assert.throws(enqueue, (e) => e.code === 'NAS_MEDIA_SET_REVIEW');
        assert.equal(f.query('work-detail', { id: '72' }).hdCover, null);
        assert.equal(
          f.rows().some((r) => r.key === 'cover-hd'),
          false
        );
        continue;
      }
      const response = enqueue();
      assert.equal(response.queued, 1);
      await f.d.run();
      if (mode === 'recovery-disjoint') {
        assert.equal(f.state('hd:72').reason.code, 'EIO');
        assert.equal(
          f.d.store.fileCommits('72').filter((c) => c.stage === 'verified' && c.body.key === 'cover-hd')
            .length,
          1
        );
        await f.close();
        late = true;
        f.library.write((db) =>
          saveWorks(db, { works: [parsed(true)], aux: { audioSourceHints: [], creatorProfiles: [] } })
        );
        f.start();
        f.command('control-download', { action: 'retry', jobId: 'hd:72' });
        await f.d.run();
        assert.equal(
          fs.readdirSync(path.dirname(f.file('cover'))).some((name) => name.startsWith('高清封面-')),
          false
        );
      }
      const outcome = f.state('hd:72');
      assert.equal(fetchedVideo, 1);
      if (['changed-video', 'disjoint-cover', 'late-disjoint', 'recovery-disjoint'].includes(mode)) {
        assert.equal(outcome.reason?.code, 'NAS_MEDIA_SET_REVIEW');
        assert.equal(f.query('work-detail', { id: '72' }).hdCover, null);
        assert.equal(
          f.rows().some((r) => r.key === 'cover-hd'),
          false
        );
        continue;
      }
      if (['swapped', 'cancel'].includes(mode)) {
        assert.equal(intercepted, true);
        assert.equal(f.query('work-detail', { id: '72' }).hdCover, null);
        assert.equal(
          f.rows().some((r) => r.key === 'cover-hd'),
          false
        );
        assert.equal(
          mode === 'cancel' ? outcome.downloadState : outcome.reason.code,
          mode === 'cancel' ? 'cancelled' : 'NAS_FILE_REVIEW'
        );
        continue;
      }
      if (mode === 'reject' || mode === 'only-video-wrong') {
        assert.equal(outcome.reason.code, 'NAS_COVER_REJECTED', JSON.stringify(outcome));
        assert.equal(f.query('work-detail', { id: '72' }).hdCover, null);
        assert.equal(
          f.rows().some((r) => r.key === 'cover-hd'),
          false
        );
        continue;
      }
      assert.equal(outcome.state, 'complete', JSON.stringify(outcome));
      if (onlyVideo) {
        assert.equal(f.state('72').state, 'failed');
        assert.equal(Boolean(f.query('work-detail', { id: '72' }).downloaded), false);
        assert.equal(
          f.rows().some((r) => r.key === 'cover'),
          false
        );
      }
      const hd = f.info().hdCover;
      assert.deepEqual(hd, f.query('work-detail', { id: '72' }).hdCover);
      if (mode === 'frame' || mode === 'only-video-frame') {
        const desktop = JSON.parse(fs.readFileSync(path.join(files, 'golden.json')));
        assert.deepEqual(hd.crop, desktop.crop);
        assert.equal(hd.frame, desktop.frame);
        assert.equal(hd.sha256, digest(fs.readFileSync(path.join(files, 'desktop.png'))));
      } else {
        assert.equal(hd.source, 'platform');
        assert.equal(hd.width, 960);
        assert.equal(hd.key, mode === 'original' ? 'cover' : 'cover-hd');
      }
      assert.equal(hd.sha256, digest(fs.readFileSync(f.file(hd.key))));
      if(mode==='platform'){
        const target=f.file(hd.key);
        fs.renameSync(target,target+'.held');
        fs.writeFileSync(target,'foreign');
        const again=()=>f.ipc.repairVideoCover(['72'],f.query('list-works',{source:'all'}).revision);
        again();await f.d.run();assert.equal(f.state('hd:72').state,'failed');assert.equal(fs.readFileSync(target,'utf8'),'foreign');
        fs.renameSync(target,target+'.foreign');
        const page=f.query('list-works',{source:'media'}),selection={source:'media',scope:page.scope,revision:page.revision,ids:['72'],all:false,confirmedCount:1};
        const scan=f.command('start-check',{kind:'files',selection});
        let checked;for(let i=0;i<100;i++){checked=f.query('check-page',{id:scan.id});if(checked.state==='complete')break;await delay(20);}
        assert.equal(checked.items[0].fileStatus,'pending');
        const receipt=f.command('retry-repair',{selection:{id:scan.id,version:checked.version,revision:checked.revision,ids:['72'],all:false}});
        for(let i=0;i<100;i++){if(f.query('check-page',{id:receipt.id}).state==='complete')break;await delay(20);}
        await f.d.run();
        assert.equal(f.state('hd:72').state,'complete',JSON.stringify(f.state('hd:72').reason));
        assert.equal(digest(fs.readFileSync(f.file('cover-hd'))),hd.sha256);
        assert.equal(f.query('list-works',{source:'media'}).items[0].localStatus,'complete');
        assert.equal(fs.readFileSync(target+'.foreign','utf8'),'foreign');
      }
    }
  }
);

test(
  'derived HD recovery validates physical inputs and withdraws only owned output at both native crash boundaries',
  { skip: !python && 'requires pinned OpenCV runtime' },
  async (t) => {
    const files = fs.mkdtempSync(path.join(tmpdir(), 'cx-hd-recovery-'));
    t.after(() => fs.rmSync(files, { recursive: true, force: true, maxRetries: 5 }));
    execFileSync(python, ['-I', path.join(repo, 'tests/server-edition/fixtures/archive-cover.py'), files], {
      windowsHide: true
    });
    const observation = (base, high = false) =>
      parseSourceDetail({
        workId: '72',
        status: 200,
        observedAt: '2026-11-26T10:00:00Z',
        text: JSON.stringify({
          aweme_detail: {
            aweme_id: '72',
            item_title: '恢复测试',
            author: { uid: '12', nickname: '合成' },
            video: {
              vid: 'video-A',
              play_addr: { url_list: ['https://v3.douyinvod.com/video'] },
              cover: { uri: base, url_list: ['https://p3.douyinpic.com/' + base] },
              ...(high ? { origin_cover: { uri: 'hd-A', url_list: ['https://p3.douyinpic.com/hd'] } } : {})
            }
          }
        })
      });
    for (const [hook, mutation] of [
      ['afterFilePlacement', 'withdraw-swap'],
      ['afterStagingUnlink', 'withdraw-crash'],
      ['beforeFormalPlacement', 'external-video'],
      ['beforeFormalPlacement', 'external-cover'],
      ['afterFilePlacement', 'source'],
      ['afterStagingUnlink', 'source'],
      ['afterFilePlacement', 'external-video'],
      ['afterStagingUnlink', 'external-cover'],
      ['afterFilePlacement', 'foreign-target'],
      ['afterStagingUnlink', 'valid']
    ]) {
      const work = observation('reference'),
        fresh = observation('reference', true);
      let recoveryHook;
      const f = fixture(t, work, {
        coverPython: python,
        fileHook: (name, args) => recoveryHook?.(name, args),
        source: {
          account: () => ({ uid: '42', authEpoch: 'fixture' }),
          readDownloadDetail: async () => fresh
        },
        fetchAsset: async (url) =>
          new Response(
            fs.readFileSync(
              path.join(
                files,
                url.endsWith('/video') ? 'video.mp4' : url.endsWith('/hd') ? 'hd.png' : 'reference.png'
              )
            ),
            { headers: { 'Content-Type': url.endsWith('/video') ? 'video/mp4' : 'image/png' } }
          )
      });
      f.ipc.download(['72'], { scope: 'missing' });
      await f.d.run();
      const video = f.file('video'),
        cover = f.file('cover'),
        media = f.d.layout.media;
      f.command('control-download', { action: 'pause', ids: null });
      f.ipc.repairVideoCover(['72']);
      await f.d.run();
      await f.close();
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import fs from 'node:fs';import path from 'node:path';import {openLibrary} from './server/library.mjs';import {createDownloads} from './server/downloads.mjs';
      const [root,files,python,detail,hook]=process.argv.slice(1),library=openLibrary({root});
      const d=createDownloads({root,library,coverPython:python,source:{account:()=>({uid:'42'}),readDownloadDetail:async()=>JSON.parse(detail)},
        fetchAsset:async url=>new Response(fs.readFileSync(path.join(files,url.endsWith('/hd')?'hd.png':'reference.png')),{headers:{'Content-Type':'image/png'}}),
        fileHook(name,arg){if(name===hook && path.basename(arg.file).startsWith('高清封面-'))process.kill(process.pid,'SIGKILL');}});
      library.write(db=>d.control(db,{action:'resume',ids:null}));await d.run();`,
          f.root,
          files,
          python,
          JSON.stringify(fresh),
          hook
        ],
        // This child is killed inside publish(), before its helper can
        // remove probe.json. Its parent owns and removes the fixture tree.
        { cwd: repo, windowsHide: true, encoding: 'utf8',
          env:{...process.env,TEMP:files,TMP:files,TMPDIR:files} }
      );
      assert.notEqual(child.status, 0, child.stderr);
      const saved = f.library.read((db) =>
        db
          .prepare(
            "SELECT id,stage,body FROM file_commits WHERE work_id='72' AND json_extract(body,'$.key')='cover-hd' AND stage='verified'"
          )
          .get()
      );
      assert.ok(saved, child.stderr);
      const record = JSON.parse(saved.body),
        destination = path.join(media, record.relative);
      const stage = path.join(media, '.cangxia-staging', 'commits', saved.id, record.stagedName);
      assert.equal(fs.existsSync(stage), hook !== 'afterStagingUnlink');
      assert.equal(fs.existsSync(destination), hook !== 'beforeFormalPlacement');
      if (fs.existsSync(destination)) assert.equal(digest(fs.readFileSync(destination)), record.sha256);
      const previous = path.join(media, '原始输入');
      if (['source', 'foreign-target', 'withdraw-swap', 'withdraw-crash'].includes(mutation))
        f.library.write((db) =>
          saveWorks(db, { works: [observation('other')], aux: { audioSourceHints: [], creatorProfiles: [] } })
        );
      if (mutation === 'external-video') {
        fs.renameSync(video, previous);
        fs.copyFileSync(previous, video);
      }
      if (mutation === 'external-cover') {
        const before = fs.statSync(cover, { bigint: true });
        execFileSync(
          python,
          [
            '-I',
            '-c',
            "import os,sys; p=sys.argv[1]; s=os.stat(p); f=open(p,'r+b'); b=f.read(1); f.seek(0); f.write(bytes([b[0]^1])); f.close(); os.utime(p,ns=(s.st_atime_ns,s.st_mtime_ns))",
            cover
          ],
          { windowsHide: true }
        );
        const after = fs.statSync(cover, { bigint: true });
        assert.deepEqual([after.ino, after.size, after.mtimeNs], [before.ino, before.size, before.mtimeNs]);
      }
      let foreignIdentity;
      const replacement = path.join(media, '外部替换'),
        withheld = path.join(path.dirname(stage), 'withheld-hd');
      if (mutation.startsWith('withdraw-')) {
        fs.copyFileSync(path.join(files, 'hd.png'), replacement);
        foreignIdentity = fs.statSync(replacement, { bigint: true }).ino;
        if (mutation === 'withdraw-swap') {
          recoveryHook = (name, { file }) => {
            if (name !== 'beforeHDWithdrawal') return;
            fs.unlinkSync(file);
            fs.renameSync(replacement, file);
            recoveryHook = null;
          };
        } else {
          const crashed = spawnSync(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              `import fs from 'node:fs';
               import { openLibrary } from './server/library.mjs';
               import { createDownloads } from './server/downloads.mjs';
               const [root, replacement] = process.argv.slice(1);
               const downloads = createDownloads({
                 root,
                 library: openLibrary({ root }),
                 source: { account: () => ({ uid: '42' }) },
                 fileHook(name, { file }) {
                   if (name === 'beforeHDWithdrawal') {
                     fs.unlinkSync(file);
                     fs.renameSync(replacement, file);
                   }
                   if (name === 'afterHDWithdrawal') process.kill(process.pid, 'SIGKILL');
                 }
               });
               await downloads.run();`,
              f.root,
              replacement
            ],
            { cwd: repo, windowsHide: true, encoding: 'utf8' }
          );
          assert.notEqual(crashed.status, 0, crashed.stderr);
          assert.equal(fs.statSync(withheld, { bigint: true }).ino, foreignIdentity);
          assert.equal(fs.existsSync(destination), false);
          fs.writeFileSync(destination, '另一份用户文件', { flag: 'wx' });
        }
      }
      if (mutation === 'foreign-target') {
        fs.unlinkSync(destination);
        fs.copyFileSync(path.join(files, 'hd.png'), destination);
        foreignIdentity = fs.statSync(destination, { bigint: true }).ino;
      }
      f.start();
      await f.d.run();
      const asset = f.rows().find((row) => row.key === 'cover-hd');
      if (mutation === 'valid') {
        assert.equal(asset?.sha256, record.sha256);
        assert.equal(f.state('hd:72').state, 'complete');
        continue;
      }
      assert.equal(asset, undefined, hook + ' ' + mutation);
      assert.equal(f.query('work-detail', { id: '72' }).hdCover, null);
      assert.equal(
        f.info().assets.some((row) => row.key === 'cover-hd'),
        false
      );
      if (mutation === 'withdraw-crash') {
        const checkConflict = () => {
          assert.equal(fs.readFileSync(destination, 'utf8'), '另一份用户文件');
          assert.equal(fs.statSync(withheld, { bigint: true }).ino, foreignIdentity);
          assert.ok(f.state('hd:72').message.includes(`.cangxia-staging/commits/${saved.id}/withheld-hd`));
        };
        checkConflict();
        f.command('control-download', { action: 'cancel', jobId: 'hd:72' });
        await f.d.run();
        assert.equal(f.state('hd:72').cleanupPending, true);
        checkConflict();
        fs.renameSync(destination, replacement);
      } else if (mutation === 'foreign-target' || mutation === 'withdraw-swap')
        assert.equal(fs.statSync(destination, { bigint: true }).ino, foreignIdentity);
      else assert.equal(fs.existsSync(destination), false);
      if (mutation === 'external-video')
        assert.equal(digest(fs.readFileSync(video)), digest(fs.readFileSync(previous)));
      if (mutation === 'external-cover')
        assert.notEqual(digest(fs.readFileSync(cover)), f.rows().find((row) => row.key === 'cover').sha256);
      f.command('control-download', { action: 'cancel', jobId: 'hd:72' });
      await f.d.run();
      assert.equal(f.state('hd:72').downloadState, 'cancelled');
      assert.equal(f.state('hd:72').cleanupPending, false);
      if (mutation === 'foreign-target' || mutation.startsWith('withdraw-'))
        assert.equal(fs.statSync(destination, { bigint: true }).ino, foreignIdentity);
      if (mutation.startsWith('withdraw-')) assert.equal(fs.existsSync(withheld), false);
      if (mutation === 'withdraw-crash') assert.equal(fs.readFileSync(replacement, 'utf8'), '另一份用户文件');
      if (mutation === 'source') {
        f.library.write((db) =>
          saveWorks(db, { works: [work], aux: { audioSourceHints: [], creatorProfiles: [] } })
        );
        f.ipc.repairVideoCover(['72']);
        await f.d.run();
        assert.equal(f.state('hd:72').state, 'complete');
      }
    }
  }
);

for(const [point,code] of [
  ['beforeFileWrite','EBUSY'],
  ['beforeFileWrite','ENOSPC'],
  ['afterMetadataExchange','ENOSPC'],
  ['beforeMetadataExchange','EBUSY'],
  ['afterMetadataExchange','EBUSY'],
  ['beforeMetadataExchange','EROFS'],
  ['beforeMetadataExchange','EIO'],
  ['beforeMetadataExchange','EDQUOT']
]){
  test('an interrupted JSON cannot infer automatic retry permission from '+point+' '+code,async t=>{
    let fail=false,hits=0,requests=0;
    const f=fixture(t,album,{
      fetchAsset:async()=>{
        requests++;
        return new Response(small,{headers:{'Content-Type':'image/png'}});
      },
      fileHook(name){
        if(fail&&name===point){
          hits++;
          throw Object.assign(Error('fixture/private'),{code});
        }
      }
    });
    f.ipc.download(['71'],{scope:'missing'});
    await f.d.run();
    const transfers=requests;
    const image=digest(fs.readFileSync(f.file('image-0')));
    const initial=digest(fs.readFileSync(f.file('metadata')));
    f.library.write(db=>db.exec(`
      UPDATE works SET body=json_set(body,'$.caption','after interruption') WHERE id='71';
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES ('batch','42','fixture','boot',1,'finalizing','today');
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES ('step','batch',0,'total','synthetic','quick','finalizing');
      INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES ('step','71','op');
    `));
    const evidence=()=>f.library.read(db=>db.prepare(`SELECT f.status,f.operation_id,a.scope,a.stage,
      a.code,a.occurrences,a.resolution FROM read_finalizers f JOIN archive_failures a ON f.work_id=a.work_id
      WHERE f.work_id='71' ORDER BY a.id`).all());
    fail=true;
    const report=await f.d.archive.run('total');
    const failure=evidence();
    const published=digest(fs.readFileSync(f.file('metadata')))!==initial;
    const stage=point==='beforeFileWrite'?'staged':point==='beforeMetadataExchange'?'verified':'swapping';
    assert.equal(hits,1);
    assert.equal(report.blocked?.reason.code,code);
    assert.equal(report.pending,1);
    assert.equal(published,point==='afterMetadataExchange');
    assert.deepEqual(f.d.store.pendingFileCommits('71').map(c=>c.stage),[stage]);
    assert.deepEqual(failure.map(row=>({...row})),[{status:'pending',operation_id:'op',
      scope:code==='EBUSY'?'unknown':'storage',stage:'publication',code,occurrences:1,resolution:null}]);
    // Reopening an unresolved exchange moves the next failure to recovery.
    // Occurrences within one stage cannot represent a whole operation's budget.
    if(point==='beforeMetadataExchange' && code==='EBUSY'){
      await f.close();
      f.start();
      const second=await f.d.archive.run('total');
      assert.equal(second.blocked?.reason.code,code);
      assert.equal(hits,2);
      failure.push({...failure[0],stage:'recovery'});
      assert.deepEqual(evidence().map(row=>({...row})),failure.map(row=>({...row})));
      assert.equal(digest(fs.readFileSync(f.file('metadata'))),initial);
    }
    await f.close();
    fail=false;
    f.start();
    const restored=await f.d.archive.run('total');
    assert.equal(restored.completed,1);
    assert.equal(restored.pending,0);
    assert.deepEqual(evidence().map(row=>({...row})),failure.map(row=>({...row,status:'complete',resolution:'verified'})));
    assert.equal(f.info().caption,'after interruption');
    assert.deepEqual(f.d.store.pendingFileCommits('71'),[]);
    assert.equal(digest(fs.readFileSync(f.file('image-0'))),image);
    assert.equal(requests,transfers);
  });
}

// Terminate only the synthetic worker after proving exactly which boundary it reached.
// Reopening a download store must not manufacture a successful read receipt.
for(const boundary of ['beforeMetadataExchange','afterMetadataExchange','beforeCommit','afterCommit']){
  test('shared archive publication survives worker termination at '+boundary,async t=>{
    let freshWrites=0,fetches=0;
    const f=fixture(t,album,{
      fileHook(name){if(name==='afterMetadataExchange')freshWrites++;},
      fetchAsset:async()=>{fetches++;return new Response(small,{headers:{'Content-Type':'image/png'}});}
    });
    f.ipc.download([album.id],{scope:'missing'});
    await f.d.run();
    const transfers=fetches,media=f.file('image-0'),json=f.file('metadata');
    const inode=file=>fs.statSync(file,{bigint:true}).ino;
    const imageId=inode(media),original=fs.readFileSync(json);
    f.library.write(db=>db.exec(`
      UPDATE works SET body=json_set(body,'$.caption','durable') WHERE id='71';
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES ('batch','42','fixture','boot',1,'finalizing','today');
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status) VALUES
        ('a','batch',0,'total','total','quick','finalizing'),
        ('b','batch',1,'folder:81','folder','full','finalizing');
      INSERT INTO read_finalizers(run_id,work_id,operation_id) VALUES
        ('a','71','total-op'),('b','71','folder-op');
    `));
    await f.close();
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import fs from 'node:fs';
      import {openLibrary} from './server/library.mjs';
      import {createDownloads} from './server/downloads.mjs';
      const [,root,boundary]=process.argv;
      function interrupt(point){
        if(point!==boundary)return;
        fs.writeSync(1,point);
        process.kill(process.pid,'SIGKILL');
      }
      const library=openLibrary({root});
      const d=createDownloads({root,library,fileHook:interrupt});
      const write=d.store.withWrite;
      const complete=d.store.db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='complete'");
      d.store.withWrite=fn=>{
        const result=write(db=>{
          const value=fn(db);
          if(complete.get().n===2)interrupt('beforeCommit');
          return value;
        });
        if(complete.get().n===2)interrupt('afterCommit');
        return result;
      };
      await d.archive.reconcileArchive({workId:'71',quickRead:true});
    `,f.root,boundary],{cwd:repo,windowsHide:true,timeout:20000,encoding:'utf8'});
    assert.ifError(child.error);
    assert.notEqual(child.status,0);
    assert.equal(child.stdout,boundary,child.stderr);
    const receipts=()=>f.library.read(db=>db.prepare(
      "SELECT operation_id,status FROM read_finalizers ORDER BY run_id"
    ).all().map(row=>[row.operation_id,row.status]));
    const expected=state=>[['total-op',state],['folder-op',state]];
    const committed=boundary==='afterCommit',staged=boundary==='beforeMetadataExchange';
    assert.deepEqual(receipts(),expected(committed?'complete':'pending'));
    const published=inode(json);
    if(staged)assert.deepEqual(fs.readFileSync(json),original);
    else assert.equal(JSON.parse(fs.readFileSync(json)).caption,'durable');
    f.start();
    const resumed=await f.d.archive.run('total',undefined,{quickRead:true});
    assert.equal(resumed.completed,Number(!committed));
    assert.deepEqual(receipts(),expected('complete'));
    assert.equal(f.info().caption,'durable');
    assert.equal(digest(fs.readFileSync(json)),f.rows().find(r=>r.key==='metadata').sha256);
    if(!staged)assert.equal(inode(json),published);
    assert.equal(freshWrites,Number(staged));
    assert.equal((await f.d.archive.run('folder:81')).total,0);
    assert.equal(f.d.store.pendingFileCommits(album.id).length,0);
    assert.equal(inode(media),imageId);
    assert.deepEqual(fs.readFileSync(media),small);
    assert.equal(fetches,transfers);
  });
}

for (const point of ['afterFilePlacement', 'afterStagingUnlink', 'record-placement']) {
  test('first JSON survives failed registration at ' + point + ' and a download restart', async t => {
    let requests = 0, placements = 0, file;
    const f = fixture(t, album, {
      fetchAsset: async () => {
        requests++;
        return new Response(small, { headers: { 'Content-Type': 'image/png' } });
      },
      fileHook(name, asset) {
        if (!asset.file?.endsWith('.json')) return;
        if (name === 'afterFilePlacement') {
          placements++;
          file = asset.file;
        }
        if (name === point && placements === 1) throw Object.assign(Error('fixture'), { code: 'EIO' });
      }
    });
    if (point === 'record-placement') f.d.store.db.exec(`
      CREATE TEMP TRIGGER fail_placement BEFORE INSERT ON file_commits
      WHEN NEW.resource_id='71:metadata' AND NEW.stage='placed'
      BEGIN SELECT RAISE(ABORT,'placement unavailable'); END;
    `);
    f.ipc.download(['71'], { scope: 'missing' });
    await f.d.run();
    assert.equal(f.state('71').downloadState, 'finalization-pending');
    assert.equal(placements, 1);
    const identity = fs.statSync(file, { bigint: true });
    assert.equal(identity.nlink, point === 'afterFilePlacement' ? 2n : 1n);
    const bytes = fs.readFileSync(file);
    assert.equal(f.rows().some(row => row.key === 'metadata'), false);
    assert.deepEqual(f.d.store.pendingFileCommits('71').map(c => [c.body.key, c.stage]), [['metadata', 'verified']]);
    assert.equal(f.state('71').cleanupPending, false);
    await f.close();
    f.start();
    f.command('control-download', { action: 'retry', jobId: '71' });
    await f.d.run();
    assert.equal(f.state('71').downloadState, 'complete');
    assert.equal(requests, 1);
    assert.equal(placements, 1);
    assert.equal(f.file('metadata'), file);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const current = fs.statSync(file, { bigint: true });
    assert.equal(current.ino, identity.ino);
    assert.equal(current.nlink, 1n);
    assert.deepEqual(f.d.store.pendingFileCommits('71'), []);
    assert.deepEqual(f.d.store.fileCommits('71').filter(c => c.body.key === 'metadata').map(c => c.stage), ['registered']);
    assert.deepEqual(fs.readFileSync(f.file('image-0')), small);
  });
}

for (const outcome of ['before-link', 'cancel', 'replace', 'changed', 'missing']) {
  test('linked JSON recovery protects ownership and publication boundaries: ' + outcome, async t => {
    let fault = false, file, requests = 0;
    const f = fixture(t, album, {
      fetchAsset: async () => {
        requests++;
        return new Response(small, { headers: { 'Content-Type': 'image/png' } });
      },
      fileHook(name, asset) {
        if (!fault || !asset.file?.endsWith('.json')) return;
        if (name !== (outcome === 'before-link' ? 'beforeFormalPlacement' : 'afterStagingUnlink')) return;
        fault = false;
        file = asset.file;
        throw Object.assign(Error('fixture'), { code: 'EIO' });
      }
    });
    if (outcome === 'missing') {
      f.ipc.download(['71'], { scope: 'missing' });
      await f.d.run();
      fs.unlinkSync(f.file('metadata'));
    }
    fault = true;
    f.ipc.download(['71'], { scope: outcome === 'missing' ? 'repair' : 'missing' });
    await f.d.run();
    assert.equal(fault, false);
    assert.equal(f.state('71').downloadState, 'finalization-pending');
    const before = outcome === 'before-link';
    assert.equal(fs.existsSync(file), !before);
    assert.deepEqual(f.d.store.pendingFileCommits('71').map(c => c.stage), before ? [] : ['verified']);
    const original = before ? null : fs.statSync(file, { bigint: true }).ino;
    if (outcome === 'replace') {
      fs.renameSync(file, file + '.saved');
      fs.copyFileSync(file + '.saved', file);
    }
    if (outcome === 'changed') f.library.write(db => db.exec(
      "UPDATE works SET body=json_set(body,'$.caption','new caption') WHERE id='71'"
    ));
    f.command('control-download', { action: outcome === 'cancel' ? 'cancel' : 'retry', jobId: '71' });
    await f.d.run();
    assert.equal(requests, 1);
    assert.deepEqual(fs.readFileSync(f.file('image-0')), small);
    if (outcome === 'replace') {
      assert.equal(f.state('71').reason.code, 'NAS_FILE_REVIEW');
      assert.equal(f.rows().some(r => r.key === 'metadata'), false);
      assert.notEqual(fs.statSync(file, { bigint: true }).ino, original);
      assert.deepEqual(fs.readFileSync(file), fs.readFileSync(file + '.saved'));
      return;
    }
    assert.equal(f.state('71').downloadState, outcome === 'cancel' ? 'cancelled' : 'complete');
    assert.equal(f.state('71').cleanupPending, false);
    assert.deepEqual(f.d.store.pendingFileCommits('71'), []);
    assert.equal(f.file('metadata'), file);
    assert.equal(digest(fs.readFileSync(file)), f.rows().find(r => r.key === 'metadata').sha256);
    if (outcome === 'changed') assert.equal(f.info().caption, 'new caption');
    else if (!before) assert.equal(fs.statSync(file, { bigint: true }).ino, original);
  });
}

test('grouped receipts roll back together on the tenth update and recover without republishing', async t => {
  let exchanges = 0, checks = 0, requests = 0;
  const f = fixture(t, album, {
    fetchAsset: async () => {
      requests++;
      return new Response(small, { headers: { 'Content-Type': 'image/png' } });
    },
    fileHook(name, asset) {
      if (name === 'afterMetadataExchange') exchanges++;
      if (name === 'beforeResourceVerify' && asset.key === 'image-0') checks++;
    }
  });
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  f.library.write(db => {
    db.exec(`
      UPDATE works SET body=json_set(body,'$.caption','shared revision') WHERE id='71';
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES('batch','42','fixture','boot',1,'finalizing','today');
      WITH RECURSIVE steps(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM steps WHERE i<20)
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        SELECT 's'||i,'batch',i,CASE WHEN i=0 THEN 'total' ELSE 'folder:'||i END,'source',
          CASE WHEN i=20 THEN 'full' ELSE 'quick' END,'finalizing' FROM steps;
      INSERT INTO read_finalizers(run_id,work_id,operation_id) SELECT id,'71','op-'||id FROM read_steps;
    `);
  });
  const db = f.d.store.db;
  db.exec(`CREATE TEMP TRIGGER interrupt_receipts AFTER UPDATE OF status ON read_finalizers
    WHEN (SELECT count(*) FROM read_finalizers WHERE status='complete')=10
    BEGIN SELECT RAISE(ABORT,'receipt store busy'); END`);
  const reconcile = () => f.d.archive.reconcileArchive({ workId: '71', quickRead: true });
  const check = (status, resolution) => {
    const conn = f.d.store.db;
    assert.equal(conn.prepare("SELECT count(*) AS n FROM read_finalizers WHERE work_id='71' AND status=? AND operation_id='op-'||run_id").get(status).n, 21);
    const row = conn.prepare(`SELECT stage,tickets,resolution,completed=f.revision AS done
      FROM archive_failures f JOIN archive_state a USING(work_id) WHERE f.work_id='71'`).get();
    assert.equal(row.stage, 'registration');
    assert.equal(JSON.parse(row.tickets).length, 21);
    assert.equal(row.resolution, resolution);
    assert.equal(row.done, Number(status === 'complete'));
    assert.equal(f.info().caption, 'shared revision');
    assert.equal(exchanges, 1);
    assert.equal(requests, 1);
  };
  checks = 0;
  assert.equal((await reconcile()).pending, true);
  assert.equal(checks, 1);
  check('pending', null);
  const placed = fs.statSync(f.file('metadata'), { bigint: true }).ino;
  await f.close();
  f.start();
  assert.equal((await reconcile()).ok, true);
  assert.equal(checks, 2);
  check('complete', 'verified');
  assert.equal(fs.statSync(f.file('metadata'), { bigint: true }).ino, placed);
  assert.equal((await f.d.archive.run('folder:20')).total, 0);
});

test('cancelling while the first JSON is linked keeps recovery evidence until cleanup can settle it', async t => {
  let file;
  const f = fixture(t, album, { fileHook(name, asset) {
    if (name !== 'afterStagingUnlink' || !asset.file.endsWith('.json') || file) return;
    file = asset.file;
    f.command('control-download', { action: 'cancel', jobId: '71' });
    throw Object.assign(Error('fixture'), { code: 'EIO' });
  }});
  f.ipc.download(['71'], { scope: 'missing' });
  await f.d.run();
  assert.equal(f.state('71').downloadState, 'cancelled');
  assert.equal(f.state('71').cleanupPending, true);
  assert.deepEqual(f.d.store.pendingFileCommits('71').map(c => c.stage), ['verified']);
  const initial = fs.statSync(file, { bigint: true }).ino;
  f.command('control-download', { action: 'cancel', jobId: '71' });
  await f.d.run();
  assert.equal(f.state('71').downloadState, 'cancelled');
  assert.equal(f.state('71').cleanupPending, false);
  assert.deepEqual(f.d.store.pendingFileCommits('71'), []);
  assert.equal(fs.statSync(f.file('metadata'), { bigint: true }).ino, initial);
});
