import { withWorkFiles,workFileBarrier } from '../../server/files.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openLibrary } from '../../server/library.mjs';
import { createSessionService } from '../../server/session.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64'
);
test('confirmed NAS download persists independently of its interactive grant and validates each image', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cx-dl-'));
  const library = openLibrary({ root, mode: 'init' });

  const work = {
    id: '501',
    name: '合成图集',
    type: 'images',
    author: { nickname: '测试' },
    images: [0, 1].map((index) => ({ index, urls: ['https://p3.douyinpic.com/fixture-' + index] }))
  };
  library.write((db) => {
    db.prepare("INSERT INTO source_account VALUES (1,'42','测试','profile')").run();
    db.exec("INSERT INTO download_auth VALUES(1,'fixture-key')");
    db.prepare('INSERT INTO works VALUES (?,?,?)').run(work.id, work.name, JSON.stringify(work));
  });
  let fetches = 0;
  const { createDownloads } = await import('../../server/downloads.mjs');
  const source = { account: () => ({ uid: '42', authEpoch: 'fixture' }) };
  const downloads = createDownloads({
    library,
    root,
    source,
    fetchAsset: async () => {
      fetches++;
      return new Response(png, {
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) }
      });
    }
  });
  const session = createSessionService({ library, source, downloads });
  t.after(async () => {
    session.close();
    await downloads.close();
    library.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const who = { accountId: 'fixture', deviceId: 'pc' };
  function acquire() {
    return session.acquire(who, { deviceId: 'pc', instanceId: randomUUID(), operationId: randomUUID() });
  }
  let grant = acquire();
  const cmd = {
    kind: 'enqueue-download',
    operationId: randomUUID(),
    entityVersion: 0,
    payload: { workIds: ['501'], selection: 'missing' }
  };
  const first = session.command(who, grant, cmd);
  session.release(who, grant, randomUUID());
  await downloads.run();
  grant = acquire();
  assert.equal(session.command(who, grant, cmd).jobId, first.jobId);
  const page = session.query(who, grant, { kind: 'download-page', payload: { tab: 'all' } });
  assert.equal(page.jobs[0].state, 'complete', JSON.stringify(page.jobs[0]));
  assert.equal(fetches, 2);
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) n FROM media_files WHERE work_id=?').get('501').n),
    3
  );
});
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createDownloads } from '../../server/downloads.mjs';

function album(id, count = 2) {
  return {
    id,
    name: '测试' + id,
    author: { nickname: '离线' },
    type: 'images',
    images: Array.from({ length: count }, (_, index) => ({
      index,
      urls: ['https://p3.douyinpic.com/' + id + '-' + index]
    }))
  };
}
const response = (body = png, status = 200, headers = {}) =>
  new Response(body, {
    status,
    headers: { 'Content-Type': 'image/png', 'Content-Length': String(body.length), etag: '"v1"', ...headers }
  });
function model(t, works, options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'cx-durable-')),
    library = openLibrary({ root, mode: 'init' }),
    source = { account: () => ({ uid: '42', authEpoch: 'fixture' }) };
  library.write((db) => {
    db.exec(
      "INSERT INTO source_account VALUES (1,'42','样本','profile'); INSERT INTO download_auth VALUES(1,'fixture-key')"
    );
    for (const w of works) db.prepare('INSERT INTO works VALUES(?,?,?)').run(w.id, w.name, JSON.stringify(w));
  });
  let d;
  const open = (opts = {}) =>
    (d = createDownloads({ root, library, source, fetchAsset: async () => response(), ...options, ...opts }));
  open();
  t.after(async () => {
    await d.close();
    library.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  return {
    root,
    library,
    get d() {
      return d;
    },
    open,
    enqueue: (ids, scope = 'repair') => library.write((db) => d.enqueue(db, ids, scope)),
    control: (input) => library.write((db) => d.control(db, input)),
    job: (id) =>
      library.read((db) =>
        JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body)
      ),
    assets: (id) => d.store.resources(id),
    file: (a) => path.join(d.layout.media, a.relative_path)
  };
}
test('account collection filters and select-all preview share a yielding, lease-checked completeness scan', async t => {
  const ids = Array.from({ length: 215 }, (_, i) => String(2300 + i));
  const f = model(t, ids.map(id => album(id, 1)));
  const sha = 'a'.repeat(64);
  f.library.write(db => {
    const member = db.prepare('INSERT INTO source_members VALUES(?,?,?,0)');
    const job = db.prepare("INSERT INTO download_jobs VALUES(?,?,'complete')");
    const manifest = db.prepare('INSERT INTO download_manifests VALUES(?,?,?,0)');
    const file = db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    const asset = db.prepare("INSERT INTO archive_assets VALUES(?,'image-0','image','image/png',1)");
    const proof = db.prepare("INSERT INTO file_commits VALUES(?,?,?,'registered',?,1)");
    for (const [i,id] of ids.entries()) {
      member.run('total',id,i);
      if (i<100) member.run('folder:88',id,i);
      if (i===1) continue;
      job.run(id,id); manifest.run(id,id,JSON.stringify({legacyArchive:{recordedKeys:['image-0']}}));
      const key=id+':image-0';
      file.run(key,id,id+'/image.png',12,sha); asset.run(key); proof.run(key,id,key,JSON.stringify({size:12,sha256:sha}));
    }
  });
  const service = createSessionService({ library:f.library,downloads:f.d });
  t.after(()=>service.close());
  const who={deviceId:'pc',accountId:'fixture'};
  const grant=service.acquire(who,{deviceId:'pc',instanceId:randomUUID(),operationId:randomUUID()});
  const query=(kind,payload)=>service.interactiveQuery(who,grant,{kind,payload});
  const folder={source:'folder:88'}, all=await query('list-works',folder);
  const select={...folder,scope:all.scope,revision:all.revision,all:true,ids:[ids[0]]};
  let renewed=false;
  const heartbeat=new Promise((resolve,reject)=>setImmediate(()=>{
    try { service.renew(who,grant); renewed=true; resolve(); } catch(e) { reject(e); }
  }));
  const [filtered,preview]=await Promise.all([query('list-works',{source:'total',filter:{downloaded:'complete'}}),
    query('download-selection',select)]);
  assert.equal(renewed,true); await heartbeat;
  assert.equal(filtered.total,214); assert.equal(preview.selected,99);
  assert.equal(preview.complete,98); assert.equal(preview.unsaved,1);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_batches').get().n),0);
  // A manifest-only change can affect legacy coverage without advancing its work version.
  f.library.write(db=>db.prepare("UPDATE download_manifests SET body='{}' WHERE id=?").run(ids[0]));
  assert.equal((await query('list-works',{...folder,filter:{downloaded:'complete'}})).total,98);
  f.library.write(db=>db.prepare("DELETE FROM file_commits WHERE work_id=?").run(ids[2]));
  assert.equal((await query('list-works',{...folder,filter:{downloaded:'complete'}})).total,97);
  await assert.rejects(query('download-selection',select),{code:'CATALOGUE_CHANGED'});
  const pending=query('list-works',{...folder,filter:{downloaded:'missing'}});
  service.release(who,grant,randomUUID());
  await assert.rejects(pending,{code:'SESSION_LOST'});
});
test('active download pages show running jobs first and waiting jobs in dispatch order across pages', t => {
  const ids = Array.from({ length: 64 }, (_, i) => String(1700 + i));
  const f = model(t, ids.map(id => album(id, 1)));
  f.enqueue(ids, 'missing');
  const ordered = f.library.read(db => db.prepare('SELECT id FROM download_manifests ORDER BY rowid').all().map(row => row.id));
  function setState(id, state) {
    f.library.write(db => {
      db.prepare('UPDATE download_jobs SET state=? WHERE id=?').run(state, id);
      db.prepare("UPDATE download_manifests SET body=json_set(body,'$.state',?) WHERE id=?").run(state, id);
    });
  }
  const paused = ordered[0], registration = ordered[1], firstDone = ordered[2];
  const running = [ordered[55], ordered[62]];
  setState(paused, 'paused');
  setState(registration, 'awaiting-registration');
  setState(firstDone, 'complete');
  for (const id of running) setState(id, 'running');
  const page = (tab, page) => f.library.read(db => f.d.page(db, { tab, page }));
  const visible = pageNumber => page('active', pageNumber).jobs.map(job => job.id);
  const waiting = ordered.filter(id => ![paused, registration, firstDone, ...running].includes(id));
  const expected = [...running, ...waiting, paused, registration];
  assert.deepEqual(visible(1), expected.slice(0, 50));
  assert.deepEqual(visible(2), expected.slice(50));
  setState(running[0], 'complete');
  setState(waiting[0], 'running');
  assert.deepEqual(visible(1).slice(0, 3), [waiting[0], running[1], waiting[1]]);
  assert.deepEqual(page('complete', 1).jobs.map(job => job.id), [running[0], firstDone]);
});
test('typed keys and source identities drive filtered cards, preview and missing-only download after album growth',async t=>{
  const work={...album('505',1),name:'cover band 现场'},fetched=[];
  const f=model(t,[work],{fetchAsset:async url=>{fetched.push(url);return response();}});
  const {listWorks}=await import('../../server/catalogue.mjs');
  const state=()=>f.library.read(db=>({
    complete:listWorks(db,{source:'all',filter:{downloaded:'complete'}},{grant:{proof:'fixture'}}).ids,
    report:f.d.preview(db,[work.id])
  }));
  f.enqueue([work.id],'missing');await f.d.run();
  assert.deepEqual(state().complete,[work.id]);
  const first=f.assets(work.id).find(r=>r.key==='image-0'),firstPath=f.file(first),before=fs.statSync(firstPath,{bigint:true});
  const grow={...work,images:album(work.id,2).images};
  f.library.write(db=>db.prepare('UPDATE works SET body=? WHERE id=?').run(JSON.stringify(grow),work.id));
  assert.deepEqual(state().complete,[]);assert.equal(state().report.partial,1);
  assert.equal(f.enqueue([work.id],'missing').queued,1);await f.d.run();
  assert.deepEqual(fetched,grow.images.map(row=>row.urls[0]));
  assert.deepEqual(fs.readFileSync(f.file(f.assets(work.id).find(r=>r.key==='image-1'))),png);
  assert.equal(fs.statSync(firstPath,{bigint:true}).ino,before.ino);
  assert.deepEqual(state().complete,[work.id]);assert.equal(state().report.complete,1);
  grow.images[0].urls=['https://p3.douyinpic.com/actually-different-object'];
  f.library.write(db=>db.prepare('UPDATE works SET body=? WHERE id=?').run(JSON.stringify(grow),work.id));
  assert.equal(state().report.partial,1);assert.deepEqual(state().complete,[]);
});
function killWriter(root, hook) {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
  import {openLibrary} from './server/library.mjs';
  import {createDownloads} from './server/downloads.mjs';
  const root=process.argv[1], library=openLibrary({root});
  const d=createDownloads({root,library,fetchAsset:async()=>new Response(Buffer.from(process.argv[2],'base64'),{headers:{'Content-Type':'image/png'}}),
   fileHook(name){if(name===process.argv[3])process.kill(process.pid,'SIGKILL');}});
  await d.run();`,
      root,
      png.toString('base64'),
      hook
    ],
    { encoding: 'utf8', windowsHide: true, cwd: fileURLToPath(new URL('../../', import.meta.url)) }
  );
  assert.notEqual(child.status, 0);
}
test('daemon killed between placement and registration restarts without fetching that asset again', async (t) => {
  const f = model(t, [album('10', 1)]);
  f.enqueue(['10']);
  await f.d.close();
  killWriter(f.root, 'afterFilePlacement');
  assert.equal(
    f.library.read((db) => db.prepare('SELECT stage FROM file_commits').get().stage),
    'verified'
  );
  let duplicateAssetFetches = 0;
  f.open({
    fetchAsset: async () => {
      duplicateAssetFetches++;
      return response();
    }
  });
  await f.d.run();
  assert.equal(f.job('10').state, 'complete');
  assert.equal(duplicateAssetFetches, 0);
  const img = f.assets('10').find((r) => r.key === 'image-0');
  assert.deepEqual(fs.readFileSync(f.file(img)), png);
  assert.throws(() => createDownloads({ root: f.root, library: f.library }), /locked|busy/i);
});
test('disk full, invalid bytes, missing files and a foreign replacement retain precise per-resource results', async (t) => {
  const calls = [],
    corrupt = Buffer.from(png);
  corrupt[42] ^= 8;
  let mode = 'disk';
  const f = model(t, [album('22')], {
    fileHook(name, { kind }) {
      if (mode === 'disk' && name === 'beforeFileWrite' && kind === 'image')
        throw Object.assign(Error('full'), { code: 'ENOSPC' });
    },
    fetchAsset: async (url) => {
      calls.push(url);
      return response(mode === 'bad' && url.endsWith('-1') ? corrupt : png);
    }
  });
  f.enqueue(['22']);
  await f.d.run();
  assert.equal(f.job('22').reason.code, 'ENOSPC');
  mode = 'bad';
  f.control({ action: 'retry', jobId: '22' });
  await f.d.run();
  const badHash = f.job('22');
  assert.equal(badHash.state, 'failed');
  assert.deepEqual(badHash.completedKeys, ['image-0']);
  mode = 'good';
  f.control({ action: 'retry', jobId: '22' });
  await f.d.run();
  assert.equal(f.job('22').state, 'complete');
  assert.equal(calls.filter((u) => u.endsWith('-0')).length, 1);
  const assets = f.assets('22'),
    first = f.file(assets.find((a) => a.key === 'image-0')),
    second = f.file(assets.find((a) => a.key === 'image-1'));
  fs.unlinkSync(second);
  fs.unlinkSync(f.file(assets.find((a) => a.key === 'metadata')));
  f.enqueue(['22']);
  await f.d.run();
  assert.equal(f.job('22').state, 'complete');
  assert.equal(calls.filter((u) => u.endsWith('-0')).length, 1);
  fs.renameSync(first, first + '.previous');
  fs.writeFileSync(first, 'foreign');
  f.enqueue(['22']);
  await f.d.run();
  assert.equal(f.job('22').state, 'review');
  assert.equal(fs.readFileSync(first, 'utf8'), 'foreign');
});
test('strong ETag resumes the saved prefix after restart; a changed response restarts only the affected image', async (t) => {
  let attempts = 0;
  const f = model(t, [album('31'), album('32', 1)], { checkpointBytes: 12 });
  await f.d.close();
  const seen = [];
  const transport = async (url, opts) => {
    const headers = new Headers(opts.headers);
    seen.push([url, headers.get('range'), headers.get('if-range')]);
    if (!url.endsWith('31-1')) return response();
    attempts++;
    if (attempts === 1) {
      let sent = false;
      return new Response(
        new ReadableStream({
          pull(c) {
            if (sent) c.error(Error('cut'));
            else {
              sent = true;
              c.enqueue(png.subarray(0, 20));
            }
          }
        }),
        { headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length), etag: '"v1"' } }
      );
    }
    if (attempts === 2)
      return response(png.subarray(20), 206, {
        'Content-Range': 'bytes 20-' + (png.length - 1) + '/' + png.length,
        etag: '"v2"'
      });
    return response();
  };
  f.open({ fetchAsset: transport });
  f.enqueue(['31']);
  await f.d.run();
  assert.equal(f.job('31').state, 'failed');
  await f.d.close();
  f.open({ fetchAsset: transport });
  f.control({ action: 'retry', jobId: '31' });
  await f.d.run();
  assert.equal(f.job('31').state, 'complete');
  assert.deepEqual(
    seen.filter(([u]) => u.endsWith('31-1')).map(([, r, e]) => [r, e]),
    [
      [null, null],
      ['bytes=20-', '"v1"'],
      [null, null]
    ]
  );
  assert.equal(seen.filter(([u]) => u.endsWith('31-0')).length, 1);
  f.control({ action: 'concurrency', value: 1 });
  f.enqueue(['32']);
  f.control({ action: 'pause', ids: null });
  await f.d.close();
  f.open({ fetchAsset: transport });
  await f.d.run();
  assert.equal(f.job('32').state, 'paused');
  assert.equal(f.library.read(f.d.state).concurrency, 1);
  f.control({ action: 'resume', ids: null });
  await f.d.run();
  assert.equal(f.job('32').state, 'complete');
});

test('holding selected jobs frees the running slot, keeps its checkpoint across restart and resumes only released jobs', async t => {
  const a='6101', b='6102', c='6103', failed='6104', d='6105';
  const calls=[];
  const f=model(t,[album(a),...[b,c,failed,d].map(id=>album(id,1))],{
    checkpointBytes:12,
    fetchAsset:async (url,{headers,signal})=>{
      const name=new URL(url).pathname.slice(1), range=new Headers(headers).get('range');
      calls.push([name,range]);
      if(name===failed+'-0')return response(png,503);
      if(name!==a+'-1')return response();
      if(range)return response(png.subarray(20),206,{'Content-Range':`bytes 20-${png.length-1}/${png.length}`});
      return new Response(new ReadableStream({start(controller){
        controller.enqueue(png.subarray(0,20));
        signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
      }}),{headers:{'Content-Type':'image/png','Content-Length':String(png.length),etag:'"v1"'}});
    }
  });
  f.control({action:'concurrency',value:1});
  f.enqueue([failed]);await f.d.run();assert.equal(f.job(failed).state,'failed');
  const failedAttempts=calls.length;
  f.enqueue([a,b,c]);
  const running=f.d.run();
  for(let i=0;!f.d.store.fileCommits(a).some(commit=>commit.body.checkpoint?.offset===20);i++){
    assert.ok(i<400,'running job creates a durable prefix');
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(f.control({action:'hold',ids:[a,b,b,failed]}).changed,2);
  // An old client's global Continue may arrive while the selected socket is still stopping.
  f.control({action:'resume',ids:null});
  await f.d.run();await running;
  assert.equal(f.job(c).state,'complete');
  assert.deepEqual([a,b].map(id=>f.job(id).state),['paused','paused']);
  assert.deepEqual(f.job(a).completedKeys,['image-0']);
  const row=f.library.read(db=>f.d.page(db,{tab:'active'}).jobs.find(j=>j.id===a));
  assert.equal(row.manualHold,true);assert.match(row.message,/已单独暂停/);assert.equal(row.bytes,20);assert.ok(row.progress>50);
  f.enqueue([d]);
  f.control({action:'pause',ids:null});
  assert.equal(f.control({action:'hold',ids:[d]}).changed,1);
  assert.equal(f.control({action:'release-hold',ids:[a,failed]}).changed,1);
  await f.d.close();f.open();
  const before=calls.length;
  await f.d.run();
  assert.equal(calls.length,before);assert.equal(f.library.read(f.d.state).paused,true);
  assert.deepEqual([a,b,d].map(id=>!!f.job(id).manualHold),[false,true,true]);
  f.control({action:'resume',ids:null});await f.d.run();
  assert.deepEqual([a,b,d,failed].map(id=>f.job(id).state),['complete','paused','paused','failed']);
  assert.deepEqual(calls.slice(before),[[a+'-1','bytes=20-']]);
  assert.equal(calls.filter(([name])=>name===a+'-0').length,1);
  assert.equal(f.control({action:'release-hold',ids:[b,d,failed]}).changed,2);
  await f.d.run();
  assert.deepEqual([b,d,failed].map(id=>f.job(id).state),['complete','complete','failed']);
  assert.equal(calls.filter(([name])=>name===failed+'-0').length,failedAttempts);
});

test('rapid continue waits for the old writer and a later queue pause takes precedence', async t=>{
  const a='6191', b='6192', started=Promise.withResolvers(), responseGate=Promise.withResolvers();
  let attempts=0;
  const f=model(t,[album(a,1),album(b,1)],{fetchAsset:async()=>{
    if(++attempts===1){started.resolve();await responseGate.promise;}
    return response();
  }});
  f.control({action:'concurrency',value:1});f.enqueue([a,b]);
  const task=f.d.run();
  await started.promise;
  f.control({action:'hold',ids:[a,b]});f.d.run();
  f.control({action:'release-hold',ids:[a]});
  assert.equal(f.job(a).state,'pausing');
  f.control({action:'pause',ids:null});
  responseGate.resolve();
  await task;
  assert.equal(attempts,1);assert.equal(f.job(a).state,'paused');
  f.control({action:'resume',ids:null});await f.d.run();
  assert.deepEqual([f.job(a).state,f.job(b).state],['complete','paused']);
});

test('scoped hold actions require explicit jobs, preserve audio and enforce account and source fences', async t=>{
  const normal='6201',other='6202',audio='audio:'+other;
  let uid='42';
  const f=model(t,[album(normal,1),{...album(other,1),music:{id:'6202'}}],{source:{account:()=>({uid})}});
  f.enqueue([normal,other]);f.enqueue([other],'audio');
  for(const ids of [null,[],[''],[false]])assert.throws(()=>f.control({action:'hold',ids}),{code:'INVALID_DOWNLOAD'});
  assert.equal(f.control({action:'hold',ids:[normal,other,audio]}).changed,2);
  assert.equal(f.job(audio).state,'queued');
  uid='43';
  f.library.write(db=>db.exec("UPDATE source_account SET uid='43'"));
  assert.throws(()=>f.control({action:'release-hold',ids:[normal]}),{code:'LOGIN_REQUIRED'});
  assert.equal(f.job(normal).manualHold,true);
  uid='42';
  f.library.write(db=>{
    db.exec("UPDATE source_account SET uid='42'");
    db.prepare("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id=?").run(normal);
  });
  assert.equal(f.control({action:'release-hold',ids:[normal]}).changed,0);
  assert.equal(f.job(normal).state,'unavailable');
  assert.equal(f.job(normal).sourceFence,1);
  assert.equal(f.control({action:'release-hold',ids:[normal]}).changed,0);
  assert.equal(f.job(other).state,'paused');
  f.control({action:'cancel',ids:null});
  assert.equal(f.job(other).state,'cancelled');
  assert.equal(!!f.job(other).manualHold,false);
});

test('late callbacks respect cancellation, including retained unknown stage files; cleanup is retriable', async (t) => {
  let entered, unblock;
  const start = new Promise((r) => (entered = r)),
    gate = new Promise((r) => (unblock = r));
  const f = model(t, [album('41', 1)], {
    fetchAsset: async () => {
      entered();
      await gate;
      return response();
    }
  });
  f.enqueue(['41']);
  const running = f.d.run();
  await start;
  const commit = f.d.store.fileCommits('41')[0],
    foreign = path.join(f.d.layout.staging, 'commits', commit.id, 'external.txt');
  fs.writeFileSync(foreign, 'outside');
  f.control({ action: 'cancel', jobId: '41' });
  f.d.run();
  unblock();
  await running;
  assert.equal(f.job('41').state, 'cancelled');
  assert.equal(f.job('41').cleanupPending, true);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'outside');
  assert.equal(f.assets('41').length, 0);
  fs.renameSync(foreign, foreign + '.saved');
  fs.renameSync(foreign + '.saved', path.join(f.d.layout.media, 'external-saved.txt'));
  f.control({ action: 'cancel', jobId: '41' });
  await f.d.run();
  const retried = f.job('41');
  assert.equal(retried.cleanupPending, false, JSON.stringify({
    state: retried.state, step: retried.reason?.cleanupStep, code: retried.reason?.code,
    commits: f.d.store.fileCommits('41').map(row=>row.stage)
  }));
});
test('cancel cleanup retries transient scans and forgets stale directory entries only after a fresh empty confirmation', async t => {
  let allow, scan = 0, confirm = 0, foreign;
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = model(t, [album('410',1)], {
    fetchAsset: async () => { started.resolve(); await gate.promise; return response(); },
    fileHook(name) {
      if (name === 'beforeCleanupScan' && ++scan === 1)
        throw Object.assign(Error('private-path'),{code:'EBUSY'});
      if (name === 'beforeCleanupConfirm') {
        confirm++;
        if (allow) {
          allow = false;
          fs.renameSync(foreign, path.join(f.d.layout.media,'retained.txt'));
          throw Object.assign(Error('private-path'),{code:'EACCES'});
        }
      }
    }
  });
  f.enqueue(['410']);
  const running = f.d.run();
  await started.promise;
  const commit=f.d.store.fileCommits('410')[0];
  foreign=path.join(f.d.layout.staging,'commits',commit.id,'external.txt');
  fs.writeFileSync(foreign,'outside');
  allow=true;
  f.control({action:'cancel',jobId:'410'});
  gate.resolve();
  await running;
  assert.equal(f.job('410').state,'cancelled');
  assert.equal(f.job('410').cleanupPending,false);
  assert.equal(scan,2);
  assert.equal(confirm,2);
  assert.equal(fs.readFileSync(path.join(f.d.layout.media,'retained.txt'),'utf8'),'outside');
  assert.equal(f.assets('410').length,0);
});
test('cancel cleanup rechecks directory identity, bounds retries, retains unknown files and survives restart', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let failure = 'busy', attempts = 0, stage;
  const f=model(t,[album('411',1)],{
    fetchAsset:async()=>{ started.resolve(); await gate.promise; return response(); },
    fileHook(name) {
      if (name !== 'beforeCleanupConfirm') return;
      attempts++;
      if (failure === 'busy') throw Object.assign(Error('private-secret'),{code:'EPERM'});
      if (failure === 'replace') {
        failure=null;
        fs.renameSync(stage,stage+'-saved');
        fs.mkdirSync(stage);
      }
    }
  });
  f.enqueue(['411']);
  const running=f.d.run();
  await started.promise;
  stage=path.join(f.d.layout.staging,'commits',f.d.store.fileCommits('411')[0].id);
  const external=path.join(stage,'external.txt');
  fs.writeFileSync(external,'foreign');
  f.control({action:'cancel',jobId:'411'});
  gate.resolve();
  await running;
  assert.equal(attempts,4);
  assert.equal(f.job('411').cleanupPending,true);
  assert.equal(f.job('411').reason.cleanupStep,'confirm');
  assert.doesNotMatch(JSON.stringify(f.job('411').reason),/private-secret|external\.txt/);
  await f.d.close();
  f.open({fetchAsset:async()=>assert.fail('must not restart the download')});
  assert.equal(f.job('411').reason.cleanupStep,'confirm');
  const again=async()=>{
    f.control({action:'cancel',jobId:'411'});
    await f.d.run();
    return f.job('411');
  };
  failure='replace';
  assert.equal((await again()).cleanupPending,true,'empty replacement directory must not pass');
  assert.equal(fs.readFileSync(path.join(stage+'-saved','external.txt'),'utf8'),'foreign');
  fs.renameSync(stage,stage+'-replacement');
  fs.renameSync(stage+'-saved',stage);
  const retained=await again();
  assert.equal(retained.reason.cleanupStep,'unowned');
  assert.equal(retained.cleanupPending,true);
  fs.renameSync(external,path.join(f.d.layout.media,'outside.txt'));
  const final=await again();
  assert.equal(final.state,'cancelled');
  assert.equal(final.cleanupPending,false);
  assert.equal(final.reason,null);
  assert.equal(fs.readFileSync(path.join(f.d.layout.media,'outside.txt'),'utf8'),'foreign');
});
test('source evidence fences a failed download only after an unambiguous verdict',async t=>{
  const {parseSourceDetail}=await import('../../server/source-parser.mjs');
  const id='901';
  const work={id,name:'synthetic',type:'video',author:{nickname:'fixture'},remoteState:'available',
    videoUrls:['https://v3.douyinvod.com/video'],coverUrls:['https://p3.douyinpic.com/cover']};
  const pages=[
    {status_code:0,status_msg:'请完成安全验证',aweme_detail:{aweme_id:id,is_delete:1}},
    {status_code:0,aweme_detail:null,filter_detail:{aweme_id:id,awemeId:'999',filter_reason:''}},
    {status_code:42,status_msg:'该作品已下架'}
  ];
  let checks=0;
  const f=model(t,[work],{
    source:{account:()=>({uid:'42'}),readDownloadDetail:async({workId})=>
      parseSourceDetail({workId,status:200,text:JSON.stringify(pages[checks++]),observedAt:'2026-12-20T00:00:00Z'})},
    fetchAsset:async()=>new Response(null,{status:403})
  });
  f.enqueue([id]);
  for(let i=0;i<pages.length;i++){
    if(i)f.control({action:'retry',jobId:id});
    await f.d.run();
    assert.equal(checks,i+1);
    assert.equal(f.job(id).state,i===2?'unavailable':'failed');
    assert.equal(f.d.store.work(id).remoteState,i===2?'unavailable':'available');
  }
});

test('an unreachable video is retired on a work-bound official page verdict, not on the media HTTP error alone', async t => {
  const id = '7714509006753302248';
  const work = { id, name:'样本', type:'video', author:{nickname:'作者'},
    videoUrls:['https://v3.douyinvod.com/video'], coverUrls:['https://p3.douyinpic.com/cover'] };
  let unavailable = false, checks = 0;
  const f = model(t, [work], {
    source: { account:()=>({uid:'42'}), readDownloadDetail:async args => {
      checks++;
      assert.equal(args.verifyPage,'video');
      assert.equal(args.workId,id);
      if (!unavailable) throw Object.assign(Error('暂无法核验'),{code:'SOURCE_TIMEOUT'});
      return {id, statusOnly:true, remoteState:'unavailable', sourceStatus:{state:'unavailable',reason:'权限限制或已删除'}};
    }},
    fetchAsset:async()=>new Response(null,{status:403})
  });
  f.enqueue([id]);
  await f.d.run();
  assert.notEqual(f.job(id).state,'unavailable');
  unavailable = true;
  f.control({action:'retry',jobId:id});
  await f.d.run();
  assert.equal(checks,2);
  assert.equal(f.job(id).state,'unavailable');
  assert.equal(f.d.store.work(id).remoteState,'unavailable');
});

test('bound detail refresh is limited to the queued work; changed NAS authentication waits for the operator', async (t) => {
  const work = album('60', 1);
  work.mediaQuality = { identities: { imageCount: 1, images: ['known-id'] } };
  let requests = 0,
    details = 0;
  const f = model(t, [work], {
    source: {
      account: () => ({ uid: '42' }),
      readDownloadDetail: async (args) => {
        details++;
        assert.equal(args.uid, '42');
        assert.equal(args.workId, '60');
        assert.equal(args.verifyPage, 'note');
        return { ...work, images: [{ index: 0, urls: ['https://p3.douyinpic.com/refreshed'] }] };
      }
    },
    fetchAsset: async (url) => {
      requests++;
      return url.endsWith('/refreshed') ? response() : new Response(null, { status: 403 });
    }
  });
  f.enqueue(['60']);
  f.library.write((db) => db.prepare('UPDATE download_auth SET session_key=?').run('new-authorized'));
  await f.d.run();
  assert.equal(f.job('60').state, 'waiting-auth');
  assert.equal(requests, 0);
  assert.equal(details, 0);
  f.control({ action: 'retry', jobId: '60' });
  await f.d.run();
  assert.equal(f.job('60').state, 'complete');
  assert.equal(requests, 2);
  assert.equal(details, 1);
});
test('video plus ordinary cover and explicitly selected album music record verified media types and checksums', async (t) => {
  const box = (name, data) => {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(data.length + 8);
    h.write(name, 4);
    return Buffer.concat([h, data]);
  };
  const video = Buffer.concat([
    box('ftyp', Buffer.from('isom0000mp42')),
    box('moov', box('trak', Buffer.alloc(8))),
    box('mdat', Buffer.alloc(64))
  ]);
  const wav = Buffer.alloc(44 + 1600);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(1600, 40);
  const images = { ...album('56', 1), music: { id: '505', title: '合成音源' } };
  const film = {
    id: '55',
    name: '视频样本',
    type: 'video',
    author: { nickname: '样本' },
    videoUrls: ['https://v3.douyinvod.com/video'],
    coverUrls: ['https://p3.douyinpic.com/cover']
  };
  const f = model(t, [film, images], {
    fetchAsset: async (u) =>
      u.endsWith('video')
        ? response(video, 200, { 'Content-Type': 'video/mp4' })
        : u.endsWith('sound')
          ? response(wav, 200, { 'Content-Type': 'audio/wav' })
          : response()
  });
  f.library.write((db) =>
    db.prepare('INSERT INTO source_audio_hints VALUES(?,?)').run(
      images.id,
      JSON.stringify({
        music: images.music,
        sources: [{ kind: 'music', urls: ['https://v3.douyinvod.com/sound'] }]
      })
    )
  );
  f.enqueue(['55', '56']);
  await f.d.run();
  assert.equal(f.job('55').state, 'complete');
  assert.equal(f.job('56').state, 'complete');
  assert.deepEqual(
    f
      .assets('55')
      .map((a) => a.key)
      .sort(),
    ['cover', 'metadata', 'video']
  );
  assert(!f.assets('56').some((a) => a.kind === 'audio'));
  f.enqueue(['56'], 'audio');
  await f.d.run();
  assert.equal(f.job('audio:56').state, 'complete');
  const saved = f.assets('56').find((a) => a.key === 'audio');
  assert.equal(saved.mime, 'audio/wav');
  assert.deepEqual(fs.readFileSync(f.file(saved)), wav);
});

test('explicit repair after a changed image identity replaces only that verified resource and checks HTTP content digest', async (t) => {
  const work = album('70');
  work.mediaQuality = { identities: { imageCount: 2, images: ['one', 'two'] } };
  let calls = [],
    mismatch = false,
    etag = '"v1"';
  const f = model(t, [work], {
    fetchAsset: async (url) => {
      calls.push(url);
      return response(png, 200, {
        etag,
        ...(mismatch && { 'Content-Digest': 'sha-256=:' + Buffer.alloc(32).toString('base64') + ':' })
      });
    }
  });
  f.enqueue(['70']);
  await f.d.run();
  const previous = f.file(f.assets('70').find((a) => a.key === 'image-1'));
  work.mediaQuality.identities.images[1] = 'new-two';
  work.images[1].urls = ['https://p3.douyinpic.com/70-new'];
  f.library.write((db) => db.prepare('UPDATE works SET body=? WHERE id=?').run(JSON.stringify(work), '70'));
  calls = [];
  mismatch = true;
  f.enqueue(['70']);
  await f.d.run();
  assert.equal(f.job('70').state, 'failed');
  assert.equal(f.job('70').reason.code, 'NAS_HASH_MISMATCH');
  assert.deepEqual(fs.readFileSync(previous), png);
  mismatch = false;
  f.control({ action: 'retry', jobId: '70' });
  await f.d.run();
  assert.equal(f.job('70').state, 'failed');
  assert.equal(f.job('70').reason.code, 'NAS_HASH_MISMATCH');
  etag = '"corrected"';
  f.control({ action: 'retry', jobId: '70' });
  await f.d.run();
  assert.equal(f.job('70').state, 'complete');
  assert.deepEqual(calls, Array(3).fill('https://p3.douyinpic.com/70-new'));
  assert.equal(fs.existsSync(previous), false);
  assert.deepEqual(fs.readFileSync(f.file(f.assets('70').find((a) => a.key === 'image-1'))), png);
});

test('revisioned catalogue selection confirms all pages on the NAS and runs up to the saved concurrency', async (t) => {
  const ids = Array.from({ length: 23 }, (_, i) => String(810 + i));
  let busy = 0,
    peak = 0,
    release,
    began;
  const gate = new Promise((r) => (release = r)),
    started = new Promise((r) => (began = r));
  const f = model(
    t,
    ids.map((id) => ({ ...album(id, 1), name: '同名图集' })),
    {
      fetchAsset: async () => {
        busy++;
        peak = Math.max(peak, busy);
        if (peak === 2) began();
        await gate;
        busy--;
        return response();
      }
    }
  );
  const source = { account: () => ({ uid: '42' }) },
    session = createSessionService({ library: f.library, source, downloads: f.d }),
    who = { accountId: 'fixture', deviceId: 'pc' };
  const grant = session.acquire(who, { deviceId: 'pc', instanceId: randomUUID(), operationId: randomUUID() });
  const { revision, scope } = session.query(who, grant, { kind: 'list-works', payload: { source: 'all' } });
  const selection = { source: 'all', revision, scope, all: true, ids: [ids.at(-1)], confirmedCount: 22 };
  const submit = {
    kind: 'catalogue-action',
    entityVersion: 0,
    operationId: randomUUID(),
    payload: { action: 'download', selection }
  };
  assert.equal(session.query(who, grant, { kind: 'download-selection', payload: selection }).unsaved, 22);
  assert.throws(() =>
    session.command(who, grant, {
      ...submit,
      operationId: randomUUID(),
      payload: { ...submit.payload, selection: { ...selection, confirmedCount: 21 } }
    })
  );
  f.control({ action: 'concurrency', value: 2 });
  assert.equal(session.command(who, grant, submit).queued, 22);
  assert.equal(session.command(who, grant, submit).queued, 22);
  await started;
  assert.throws(() => session.command(who, grant, { ...submit, operationId: randomUUID() }));
  session.release(who, grant, randomUUID());
  session.close();
  release();
  await f.d.run();
  assert.equal(peak, 2);
  assert.equal(f.library.read(f.d.state).counts.complete, 22);
  assert.equal(f.assets(ids.at(-1)).length, 0);
});

import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
const digestHeader = (bytes) => 'sha-256=:' + createHash('sha256').update(bytes).digest('base64') + ':';
function captionedPNG(caption) {
  const text = Buffer.from('title\0' + caption),
    chunk = Buffer.alloc(12 + text.length);
  chunk.writeUInt32BE(text.length);
  chunk.write('tEXt', 4);
  text.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}
for (const failurePoint of ['catalogue', 'progress']) {
  test('album retry preserves placed bytes after failure writing ' + failurePoint, async t => {
    const images = [captionedPNG('first'), captionedPNG('second')], requests = [];
    const f = model(t, [album('412', 2)], { fetchAsset: async url => {
      const index = Number(url.split('-').at(-1));
      requests.push(index);
      return response(images[index]);
    } });
    const target = failurePoint === 'catalogue'
      ? "BEFORE INSERT ON archive_assets WHEN NEW.id='412:image-1'"
      : "BEFORE UPDATE ON download_manifests WHEN NEW.id='412' AND json_array_length(NEW.body,'$.completedKeys')=2";
    f.d.store.db.exec(`CREATE TEMP TRIGGER fail_second_image ${target}
      BEGIN SELECT RAISE(ABORT,'simulated registration failure'); END`);
    f.enqueue(['412']);
    await f.d.run();
    const placed = f.d.store.fileCommits('412').find(item => item.body.key === 'image-1');
    assert.equal(placed.stage, 'placed');
    assert.ok(fs.readFileSync(path.join(f.d.layout.media, placed.body.relative)).equals(images[1]));
    assert.equal(f.d.store.db.prepare('SELECT count(*) n FROM media_files WHERE id=?').get('412:image-1').n, 0);
    assert.deepEqual(f.job('412').completedKeys, ['image-0']);
    await f.d.close();
    f.open();
    f.control({ action: 'retry', jobId: '412' });
    await f.d.run();
    assert.equal(f.job('412').state, 'complete');
    assert.deepEqual(f.job('412').completedKeys, ['image-0', 'image-1']);
    assert.deepEqual(requests, [0, 1]);
    for (const [index, bytes] of images.entries()) {
      assert.ok(fs.readFileSync(f.file(f.assets('412').find(row => row.key === 'image-' + index))).equals(bytes));
    }
  });
}
test('PNG validation reads adjacent chunks together and checks CRCs across read boundaries', async () => {
  const { verifyFormat } = await import('../../server/downloads.mjs');
  // Join many real ancillary chunks, then one chunk larger than a read buffer.
  const text = captionedPNG('x'.repeat(997)).subarray(png.length - 12, -12);
  const large = captionedPNG('x'.repeat(700000)).subarray(png.length - 12, -12);
  const bytes = Buffer.concat([png.subarray(0, -12), ...Array(400).fill(text), large, png.subarray(-12)]);
  let reads = 0, shortRefills = 0;
  const handle = { async read(buffer, offset, length, position) {
    reads++;
    if (shortRefills > 0 && position >= 65536) {
      shortRefills--;
      length = Math.min(length, 2);
    }
    return { bytesRead: bytes.copy(buffer, offset, position, position + length) };
  } };
  const validate = () => verifyFormat({ size: bytes.length }, 'image/png', new AbortController().signal, { handle });
  assert.deepEqual(await validate(), { width: 1, height: 1 });
  assert.ok(reads < 20, 'buffer consecutive chunks instead of issuing a disk read per field');
  shortRefills = 4;
  assert.deepEqual(await validate(), { width: 1, height: 1 });
  bytes[bytes.length - 17] ^= 1;
  await assert.rejects(validate(), { code: 'NAS_MEDIA_FORMAT' });
});
for (const scenario of ['wrong-tail', 'valid-range', 'wrong-range-digest', 'fresh-200']) {
  test('HTTP digest across restarted Range transfer: ' + scenario, async (t) => {
    const original = captionedPNG('red'),
      changed = captionedPNG('tan'),
      cut = 20;
    let step = 0;
    const transport = async (url, { headers }) => {
      if (step++ === 0) {
        let started = false;
        return new Response(
          new ReadableStream({
            pull(c) {
              if (started) c.error(Error('connection lost'));
              else {
                started = true;
                c.enqueue(original.subarray(0, cut));
              }
            }
          }),
          {
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(original.length),
              etag: '"same"',
              'Content-Digest': digestHeader(original)
            }
          }
        );
      }
      assert.equal(new Headers(headers).get('range'), 'bytes=' + cut + '-');
      if (scenario === 'fresh-200')
        return response(changed, 200, { etag: '"new"', 'Content-Digest': digestHeader(changed) });
      const received = scenario === 'wrong-tail' ? changed : original;
      return response(received.subarray(cut), 206, {
        etag: '"same"',
        'Content-Range': 'bytes ' + cut + '-' + (received.length - 1) + '/' + received.length,
        'Content-Digest': digestHeader(
          (scenario === 'wrong-range-digest' ? changed : received).subarray(cut)
        ),
        ...(scenario !== 'wrong-tail' && { 'Repr-Digest': digestHeader(original) })
      });
    };
    const f = model(t, [album('91', 1)], { fetchAsset: transport, checkpointBytes: 10 });
    f.enqueue(['91']);
    await f.d.run();
    assert.equal(f.job('91').state, 'failed');
    await f.d.close();
    f.open({ fetchAsset: transport });
    f.control({ action: 'retry', jobId: '91' });
    await f.d.run();
    const ok = ['valid-range', 'fresh-200'].includes(scenario);
    assert.equal(f.job('91').state, ok ? 'complete' : 'failed');
    if (!ok) {
      assert.equal(f.job('91').reason.code, 'NAS_HASH_MISMATCH');
      assert.equal(f.assets('91').length, 0);
    }
  });
}

for (const hook of ['beforeFormalPlacement', 'afterFilePlacement']) {
  test('recovery after account change at ' + hook, async (t) => {
    const f = model(t, [album('92', 1)]);
    f.enqueue(['92']);
    await f.d.close();
    killWriter(f.root, hook);
    f.library.write((db) => db.exec("UPDATE download_auth SET session_key='changed'"));
    const row = f.library.read((db) =>
      JSON.parse(db.prepare("SELECT body FROM file_commits WHERE stage='verified'").get().body)
    );
    f.open({ fetchAsset: async () => assert.fail('unconfirmed network') });
    await f.d.run();
    assert.equal(f.job('92').state, 'waiting-auth');
    const alreadyPlaced = hook === 'afterFilePlacement';
    assert.equal(fs.existsSync(path.join(f.d.layout.media, row.relative)), alreadyPlaced);
    assert.equal(f.assets('92').length, alreadyPlaced ? 1 : 0);
    if (!alreadyPlaced) {
      f.control({ action: 'retry', jobId: '92' });
      await f.d.run();
      assert.equal(f.job('92').state, 'complete');
    }
  });
}
for (const hook of ['afterStagedDigest', 'afterStagingUnlink']) {
  test('persisted ownership recovers process death at ' + hook, async (t) => {
    const f = model(t, [album('93', 1)]);
    f.enqueue(['93']);
    await f.d.close();
    killWriter(f.root, hook);
    let requests = 0;
    f.open({
      fetchAsset: async () => {
        requests++;
        return response();
      }
    });
    await f.d.run();
    assert.equal(f.job('93').state, 'complete');
    assert.equal(requests, 0);
    assert.deepEqual(fs.readFileSync(f.file(f.assets('93').find((a) => a.key === 'image-0'))), png);
  });
}
test('cancellation after the staged digest keeps an unowned file with matching bytes', async (t) => {
  const f = model(t, [album('94', 1)]);
  f.enqueue(['94']);
  await f.d.close();
  killWriter(f.root, 'afterStagedDigest');
  f.open();
  const commit = f.d.store.fileCommits('94')[0],
    dir = path.join(f.d.layout.staging, 'commits', commit.id);
  const partial = path.join(dir, 'payload.png.part'),
    foreign = path.join(dir, 'payload.png');
  fs.writeFileSync(foreign, png);
  f.control({ action: 'cancel', jobId: '94' });
  await f.d.run();
  assert.equal(f.job('94').cleanupPending, true);
  assert.equal(fs.existsSync(partial), false);
  assert.deepEqual(fs.readFileSync(foreign), png);
  fs.renameSync(foreign, path.join(f.d.layout.media, 'retained.png'));
  f.control({ action: 'cancel', jobId: '94' });
  await f.d.run();
  assert.equal(f.job('94').cleanupPending, false);
});

const avif = Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAALQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAMAAAACAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAANW1kYXQSAAoJGBUv+0QENBoQMh4Ux4eGZQIIIJ5QAAAAx5O05wV4arQzPiRQz7sDBsg=',
  'base64'
);
for (const scenario of ['valid', 'zero-width', 'foreign-association']) {
  test('cover measures the primary image from real AVIF: ' + scenario, async (t) => {
    const work = {
      id: '95',
      name: '封面比较',
      type: 'video',
      author: { nickname: '图像' },
      videoUrls: ['https://v3.douyinvod.com/video'],
      coverUrls: ['https://p3.douyinpic.com/small', 'https://p3.douyinpic.com/avif']
    };
    const bytes = Buffer.from(avif);
    if (scenario === 'zero-width') bytes.writeUInt32BE(0, bytes.indexOf('ispe') + 8);
    if (scenario === 'foreign-association') bytes.writeUInt16BE(2, bytes.indexOf('ipma') + 12);
    const box = (type, data) => {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(data.length + 8);
      h.write(type, 4);
      return Buffer.concat([h, data]);
    };
    const film = Buffer.concat([
      box('ftyp', Buffer.from('isom0000mp42')),
      box('moov', box('trak', Buffer.alloc(8))),
      box('mdat', Buffer.alloc(8))
    ]);
    const f = model(t, [work], {
      fetchAsset: async (u) =>
        u.endsWith('video')
          ? response(film, 200, { 'Content-Type': 'video/mp4' })
          : u.endsWith('avif')
            ? response(bytes, 200, { 'Content-Type': 'image/avif' })
            : response()
    });
    f.enqueue(['95']);
    await f.d.run();
    assert.equal(f.job('95').state, 'complete');
    const cover = f.assets('95').find((a) => a.key === 'cover');
    assert.equal(cover.mime, scenario === 'valid' ? 'image/avif' : 'image/png');
    const meta = JSON.parse(fs.readFileSync(f.file(f.assets('95').find((a) => a.key === 'metadata'))));
    const saved = meta.assets.find((a) => a.key === 'cover');
    assert.deepEqual([saved.width, saved.height], scenario === 'valid' ? [48, 32] : [1, 1]);
  });
}

for (const shape of ['linked', 'renamed', 'unproven-copy']) {
  test('legacy pre-publication stage ' + shape + ' preserves only provable ownership', async (t) => {
    const f = model(t, [album('96', 1)]);
    f.enqueue(['96']);
    await f.d.close();
    killWriter(f.root, 'afterStagedDigest');
    const row = f.library.read((db) =>
      db.prepare("SELECT id,body FROM file_commits WHERE stage='staged'").get()
    );
    const body = JSON.parse(row.body);
    // The old ledger contained only the opened .part identity, with no durable end-of-transfer hash.
    delete body.transfer;
    f.library.write((db) =>
      db.prepare('UPDATE file_commits SET body=? WHERE id=?').run(JSON.stringify(body), row.id)
    );
    const dir = path.join(f.root, 'cangxia-server', 'media', '.cangxia-staging', 'commits', row.id),
      part = path.join(dir, 'payload.png.part'),
      alias = path.join(dir, 'payload.png');
    if (shape === 'linked') fs.linkSync(part, alias);
    else if (shape === 'renamed') fs.renameSync(part, alias);
    else fs.copyFileSync(part, alias);
    let requests = 0;
    f.open({
      fetchAsset: async () => {
        requests++;
        return response();
      }
    });
    await f.d.run();
    if (shape === 'unproven-copy') {
      assert.equal(f.job('96').state, 'review');
      assert.equal(requests, 0);
      f.control({ action: 'cancel', jobId: '96' });
      await f.d.run();
      assert.equal(f.job('96').cleanupPending, true);
      assert.deepEqual(fs.readFileSync(alias), png);
      assert.equal(fs.existsSync(part), false);
    } else {
      assert.equal(f.job('96').state, 'complete');
      assert.equal(requests, 1);
      assert.equal(fs.existsSync(alias), false);
      assert.deepEqual(fs.readFileSync(f.file(f.assets('96').find((a) => a.key === 'image-0'))), png);
    }
  });
}

function interruptedBody(bytes, cut, headers) {
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(c) {
        if (sent) c.error(Error('disconnected'));
        else {
          sent = true;
          c.enqueue(bytes.subarray(0, cut));
        }
      }
    }),
    {
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(bytes.length),
        etag: '"same"',
        ...headers
      }
    }
  );
}
for (const mode of ['correct', 'wrong-bytes', 'short', 'long', 'new-etag', 'new-url', 'conflicting-length']) {
  test('Range fallback to full body enforces the checkpoint representation: ' + mode, async (t) => {
    const original = captionedPNG('red'),
      bad = captionedPNG('tan');
    const bytes =
      mode === 'correct'
        ? original
        : mode === 'short'
          ? captionedPNG('r')
          : ['long', 'new-etag', 'new-url', 'conflicting-length'].includes(mode)
            ? captionedPNG('longer')
            : bad;
    let step = 0;
    const fetchAsset = async (url, { headers }) => {
      step++;
      if (step === 1)
        return interruptedBody(
          original,
          20,
          ['wrong-bytes', 'correct', 'new-etag', 'new-url'].includes(mode)
            ? { 'Content-Digest': digestHeader(original) }
            : {}
        );
      if (step === 2) assert.equal(new Headers(headers).get('range'), 'bytes=20-');
      if (mode === 'new-url' && !url.endsWith('/new-image'))
        return Response.redirect('https://p3.douyinpic.com/new-image', 302);
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes);
            c.close();
          }
        }),
        {
          headers: {
            'Content-Type': 'image/png',
            etag: mode === 'new-etag' ? '"new"' : '"same"',
            ...(mode === 'conflicting-length' && { 'Content-Length': String(bytes.length) })
          }
        }
      );
    };
    const f = model(t, [album('97', 1)], { fetchAsset });
    f.enqueue(['97']);
    await f.d.run();
    assert.equal(f.job('97').state, 'failed');
    await f.d.close();
    f.open({ fetchAsset });
    f.control({ action: 'retry', jobId: '97' });
    await f.d.run();
    const ok = ['correct', 'new-etag', 'new-url'].includes(mode);
    assert.equal(f.job('97').state, ok ? 'complete' : 'failed');
    if (ok) {
      assert.deepEqual(fs.readFileSync(f.file(f.assets('97').find((a) => a.key === 'image-0'))), bytes);
    } else {
      assert.equal(f.assets('97').length, 0);
      await f.d.close();
      f.open({ fetchAsset });
      f.control({ action: 'retry', jobId: '97' });
      await f.d.run();
      assert.equal(f.job('97').state, 'failed');
    }
  });
}
test('a serialized v1 NAS checkpoint without digest provenance restarts instead of accepting an unverified 206', async (t) => {
  const original = captionedPNG('red'),
    bad = captionedPNG('tan'),
    requests = [];
  const fetchAsset = async (url, { headers }) => {
    const range = new Headers(headers).get('range');
    requests.push(range);
    if (requests.length === 1)
      return interruptedBody(original, 20, { 'Content-Digest': digestHeader(original) });
    if (range)
      return response(bad.subarray(20), 206, {
        etag: '"same"',
        'Content-Range': 'bytes 20-' + (bad.length - 1) + '/' + bad.length
      });
    return response(original, 200, { etag: '"same"', 'Content-Digest': digestHeader(original) });
  };
  const f = model(t, [album('98', 1)], { fetchAsset });
  f.enqueue(['98']);
  await f.d.run();
  const r = f.library.read((db) => db.prepare("SELECT id,body FROM file_commits WHERE stage='staged'").get()),
    body = JSON.parse(r.body);
  assert.equal(body.checkpoint.offset, 20);
  body.checkpoint.version = 1;
  delete body.checkpoint.fullDigest;
  f.library.write((db) =>
    db.prepare('UPDATE file_commits SET body=? WHERE id=?').run(JSON.stringify(body), r.id)
  );
  await f.d.close();
  f.open({ fetchAsset });
  f.control({ action: 'retry', jobId: '98' });
  await f.d.run();
  assert.deepEqual(requests, [null, null]);
  assert.deepEqual(fs.readFileSync(f.file(f.assets('98').find((a) => a.key === 'image-0'))), original);
});

// Both containers decode with libavif to the same 48x32 pixels as the ordinary mdat fixture above.
const idatImage = Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAEibWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACBpbG9jAQAAAEQAAAEAAQABAAAAAQAAAAAAAAAtAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAwAAAAIAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAQANAAaAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAA1aWRhdBIACgkYFS/7RAQ0GhAyHhTHh4ZlAgggnlAAAADHk7TnBXhqtDM+JFDPuwMGyA==',
  'base64'
);
const laterMdatImage = Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAEfAAAALQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAMAAAACAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAADG1kYXR0ZXN0AAAANW1kYXQSAAoJGBUv+0QENBoQMh4Ux4eGZQIIIJ5QAAAAx5O05wV4arQzPiRQz7sDBsg=',
  'base64'
);
for (const mode of ['idat', 'later-mdat', 'past-idat', 'between-mdats']) {
  test('AVIF verifies all actual primary data extents: ' + mode, async (t) => {
    const bytes = Buffer.from(mode.includes('idat') ? idatImage : laterMdatImage);
    if (mode === 'past-idat') bytes.writeUInt32BE(1, bytes.indexOf('iloc') + 20);
    if (mode === 'between-mdats')
      bytes.writeUInt32BE(bytes.lastIndexOf('mdat') - 2, bytes.indexOf('iloc') + 18);
    const f = model(t, [album('99', 1)], {
      fetchAsset: async () => response(bytes, 200, { 'Content-Type': 'image/avif' })
    });
    f.enqueue(['99']);
    await f.d.run();
    if (['idat', 'later-mdat'].includes(mode)) {
      assert.equal(f.job('99').state, 'complete');
      const meta = JSON.parse(fs.readFileSync(f.file(f.assets('99').find((a) => a.key === 'metadata'))));
      assert.deepEqual([meta.assets[0].width, meta.assets[0].height], [48, 32]);
    } else {
      assert.equal(f.job('99').state, 'failed');
      assert.equal(f.assets('99').length, 0);
    }
  });
}

test('one queue snapshot keeps audio counts, cleanup failures, hidden history and audio pause distinct', t => {
  const f = model(t, [album('101', 1)]);
  f.library.write(db => {
    const job = db.prepare('INSERT INTO download_jobs VALUES(?,?,?)');
    const manifest = db.prepare('INSERT INTO download_manifests(id,work_id,body,hidden) VALUES(?,?,?,?)');
    for (const [id, state, hidden, cleanup] of [
      ['1', 'paused', 0, false], ['2', 'running', 0, false], ['3', 'complete', 1, false],
      ['audio:1', 'running', 0, false], ['audio:2', 'cancelled', 0, true],
      ['audio:3', 'cancelled', 0, false], ['audio:4', 'complete', 0, false]
    ]) {
      job.run(id, '101', state);
      manifest.run(id, '101', JSON.stringify({id, workId:'101', state, completedKeys:[], expected:[], cleanupPending:cleanup}), hidden);
    }
  });
  const { queue, audioQueue } = f.library.read(f.d.states);
  assert.deepEqual(queue.counts, { waiting:1, running:2, complete:1, failed:1, unavailable:0 });
  assert.deepEqual(audioQueue.counts, { waiting:0, running:1, complete:1, failed:1, unavailable:0 });
  assert.deepEqual(audioQueue.jobs.map(j => j.id), ['audio:1']);
  assert.equal(audioQueue.paused, false);
  f.library.write(db => db.exec("UPDATE download_jobs SET state='pausing' WHERE id='audio:4'"));
  assert.equal(f.library.read(f.d.states).audioQueue.paused, true);
});

test('an explicit media cooldown keeps later work queued and wakes it without retrying the refused work', async t=>{
  const calls=[];
  const f=model(t,['910','911','912'].map(id=>album(id,1)),{
    fetchAsset:async url=>{
      calls.push(new URL(url).pathname);
      if(calls.length===1)return new Response(null,{status:429,headers:{'retry-after':'1'}});
      return response();
    }
  });
  f.control({action:'concurrency',value:1});
  f.enqueue(['910','911','912']);
  f.control({action:'hold',ids:['912']});
  await f.d.run();
  assert.equal(f.job('910').state,'waiting-rate');
  assert.equal(f.job('910').reason.code,'SOURCE_RATE_LIMITED');
  assert.equal(f.job('911').state,'queued');
  assert.match(f.library.read(f.d.state).pauseReason,/限流/);
  assert.deepEqual(calls,['/910-0']);
  const deadline=Date.now()+8000;
  while(f.job('911').state!=='complete' && Date.now()<deadline)await new Promise(r=>setTimeout(r,30));
  assert.equal(f.job('911').state,'complete');
  assert.equal(f.job('910').state,'waiting-rate');
  assert.equal(f.job('912').state,'paused');
  assert.equal(f.job('912').manualHold,true);
  assert.deepEqual(calls,['/910-0','/911-0']);
  assert.equal(f.library.read(f.d.state).pauseReason,undefined);
  f.control({action:'retry',jobId:'910'});
  await f.d.run();
  assert.equal(f.job('910').state,'complete');
  assert.deepEqual(calls,['/910-0','/911-0','/910-0']);
});

test('missing media Retry-After survives restart and only a manual decision releases untouched jobs',async t=>{
  let calls=0;
  const f=model(t,['920','921','922','923'].map(id=>album(id,1)),{
    fetchAsset:async()=>++calls===1?new Response(null,{status:429}):response()
  });
  f.control({action:'concurrency',value:1});
  f.enqueue(['920','921','922','923']);
  await f.d.run();
  assert.equal(calls,1);
  assert.equal(f.job('920').state,'waiting-rate');
  assert.equal(f.job('921').state,'queued');
  assert.equal(f.library.read(f.d.state).paused,true);
  f.control({action:'hold',ids:['922']});
  f.control({action:'cancel',jobId:'923'});
  await f.d.run();
  assert.equal(f.job('923').state,'cancelled');
  await f.d.close();
  f.open();
  await f.d.run();
  assert.equal(calls,1);
  assert.match(f.library.read(f.d.state).pauseReason,/继续下载/);
  f.control({action:'resume',ids:null});
  await f.d.run();
  assert.equal(f.job('920').state,'waiting-rate');
  assert.equal(f.job('921').state,'complete');
  assert.equal(f.job('922').manualHold,true);
  assert.equal(calls,2);
});

test('concurrent 429s retain the later account deadline after retry, cancellation, restart and queue pause',async t=>{
  const start=Date.UTC(2026,0,1);
  t.mock.timers.enable({apis:['Date'],now:start});
  const both=Promise.withResolvers(), shorter=Promise.withResolvers();
  let calls=0;
  const f=model(t,['930','931','932'].map(id=>album(id,1)),{
    fetchAsset:async()=>{
      const order=++calls;
      if(order===2)both.resolve();
      if(order>2)return response();
      await both.promise;
      if(order===2)await shorter.promise;
      return new Response(null,{status:429,headers:{'retry-after':order===1?'120':new Date(start+15000).toUTCString()}});
    }
  });
  f.control({action:'concurrency',value:2});
  f.enqueue(['930','931','932']);
  const run=f.d.run();
  await both.promise;
  await new Promise(r=>setTimeout(r,30));
  shorter.resolve();
  await run;
  const stored=()=>f.library.read(db=>db.prepare("SELECT * FROM media_limits WHERE uid='42'").get());
  assert.equal(stored().resume_at,start+120000);
  assert.equal(stored().manual,0);
  assert.equal(calls,2);
  f.control({action:'retry',jobId:'930'});
  f.control({action:'cancel',jobId:'931'});
  await f.d.run();
  assert.equal(f.job('931').state,'cancelled');
  await f.d.close();
  f.open();
  t.mock.timers.tick(119000);
  await f.d.run();
  assert.equal(calls,2);
  f.control({action:'pause',ids:null});
  t.mock.timers.tick(1001);
  await f.d.run();
  assert.equal(calls,2);
  f.control({action:'resume',ids:null});
  await f.d.run();
  assert.equal(calls,4);
  assert.equal(f.job('930').state,'complete');
  assert.equal(f.job('932').state,'complete');
  assert.equal(f.job('931').state,'cancelled');
});

function failQueueRead(t,f,fail){
  const db=f.d.store.db,prepare=db.prepare.bind(db),counts=new Map();
  t.mock.method(db,'prepare',sql=>{
    const statement=prepare(sql);
    if(sql!=='SELECT body FROM download_manifests WHERE id=?')return statement;
    const get=statement.get.bind(statement);
    statement.get=id=>{
      counts.set(id,(counts.get(id)??0)+1);
      fail(id,counts.get(id));
      return get(id);
    };
    return statement;
  });
}

test('queue completion settles a new dispatcher even if the active archive rejects',async t=>{
  const f=model(t,[album('821',1)]);
  const db=f.d.store.db,query=db.prepare.bind(db);
  let dispatchReads=0,reentry;
  t.mock.method(db,'prepare',sql=>{
    if(sql.startsWith("SELECT * FROM download_batches WHERE state='pending'"))dispatchReads++;
    return query(sql);
  });
  const error=Error('archive failure');
  t.mock.method(f.d.archive,'run',async()=>{
    reentry=f.d.run();
    reentry.catch(()=>{});
    throw error;
  });
  await assert.rejects(f.d.run(),err=>err===error);
  await assert.rejects(reentry,err=>err===error);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(dispatchReads,1,'reentry must stop before another batch read');
});

test('queue completion waits for the active writer before propagating a dispatch loop error',async t=>{
  const f=model(t,[album('800',1),album('801',1)]);
  f.enqueue(['800','801']);
  const problem=Error('dispatch read failed');
  failQueueRead(t,f,(id,n)=>{if(id==='801'&&n===1)throw problem;});
  let outcome,settled=false;
  await withWorkFiles(f.d.layout,'800',async()=>{
    outcome=Promise.allSettled([f.d.run()]).then(rows=>{settled=true;return rows[0];});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(settled,false);
  });
  assert.equal((await outcome).reason,problem);
  assert.equal(f.job('800').state,'complete');
  assert.equal(f.job('801').state,'queued');
  await f.d.run();
  assert.equal(f.job('801').state,'complete');
});

test('queue completion preserves simultaneous slot and loop failures and admits no later work',async t=>{
  const f=model(t,['810','811','812'].map(id=>album(id,1)));
  f.enqueue(['810','811','812']);
  const slot=Error('slot read'),loop=Error('loop read');
  failQueueRead(t,f,(id,n)=>{
    if(id==='810'&&n===2)throw slot;
    if(id==='811'&&n===1)throw loop;
  });
  await assert.rejects(f.d.run(),error=>{
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors,[loop,slot]);
    return true;
  });
  for(const id of ['810','811','812'])assert.equal(f.job(id).state,'queued');
});

for(const overlap of ['wake','close']){
  test('queue completion propagates an unexpected slot failure during '+overlap,async t=>{
    const f=model(t,[album('820',1)]);
    f.enqueue(['820']);
    const error=Error('unexpected slot failure');
    failQueueRead(t,f,(id,n)=>{if(id==='820'&&n===2)throw error;});
    const archiveClose=f.d.archive.close;
    t.mock.method(f.d.archive,'close',async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      await archiveClose();
    });
    const running=f.d.run();
    const other=overlap==='wake'?f.d.run():f.d.close();
    const results=await Promise.allSettled([running,other]);
    assert.deepEqual(results.map(r=>r.reason),[error,error]);
    assert.equal(f.job('820').state,'queued');
    assert.equal(f.d.store.db.isOpen,overlap!=='close');
  });
}

test('queue completion aborts a blocked response after the batch cancels its original partial job',{timeout:12000},async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let calls=0;
  const f=model(t,[album('831',2)],{fetchAsset:async(url,{signal})=>{
    calls++;
    if(url.endsWith('831-0'))return response();
    entered.resolve(signal);
    await release.promise;
    signal.throwIfAborted();
    return response();
  }});
  f.control({action:'concurrency',value:1});
  f.enqueue(['831']);
  const running=f.d.run();
  const signal=await Promise.race([entered.promise,running.then(()=>assert.fail('second image did not start'))]);
  const before=f.assets('831').find(a=>a.key==='image-0');
  let dispatch,timer;
  try{
    const rows=f.library.read(db=>f.d.admissionRows(db,['831']));
    assert.equal(rows[0].unsaved,'remove');
    f.library.write(db=>f.d.admitPreview(db,rows,'unsaved',{uid:'42',operationId:randomUUID(),account:'fixture'}));
    dispatch=f.d.run();
    await Promise.race([
      new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('batch did not abort its blocked transfer')),3000);})
    ]);
    assert.equal(f.job('831').state,'cancelling');
  }finally{
    clearTimeout(timer);
    release.resolve();
    await Promise.all([running,dispatch]);
  }
  assert.equal(f.job('831').state,'cancelled');
  assert.equal(calls,2);
  assert.deepEqual(fs.readFileSync(f.file(before)),png);
  assert.ok(!f.assets('831').some(a=>a.key==='image-1'));
});

test('queue completion rejects a failed batch query and can start a clean pass',async t=>{
  const f=model(t,[album('832',1)]);
  const db=f.d.store.db,prepare=db.prepare.bind(db),error=Error('batch query failed');
  const hook=t.mock.method(db,'prepare',sql=>{
    if(sql.startsWith("SELECT * FROM download_batches WHERE state='pending'"))throw error;
    return prepare(sql);
  });
  await assert.rejects(f.d.run(),reason=>reason===error);
  hook.mock.restore();
  f.enqueue(['832']);
  await f.d.run();
  assert.equal(f.job('832').state,'complete');
});


async function pendingTagArchive(t,options) {
  const f=model(t,['980','981','982','983'].map(id=>album(id,1)),options);
  f.control({action:'concurrency',value:1});
  f.enqueue(['980']);
  await f.d.run();
  assert.equal(f.job('980').state,'complete');
  f.library.write(db=>db.exec("INSERT INTO work_tags VALUES('980','updated')"));
  const pending=()=>f.library.read(db=>!!db.prepare(
    "SELECT 1 FROM archive_state WHERE work_id='980' AND revision<>completed AND error IS NULL").get());
  assert.ok(pending());
  const tags=()=>JSON.parse(fs.readFileSync(f.file(f.assets('980').find(row=>row.key==='metadata')))).localTags;
  return {f,pending,tags};
}

async function withParkedArchive(t,f,check,immediate=false) {
  const entered=Promise.withResolvers(),run=f.d.archive.run,runs=[];
  t.mock.method(f.d.archive,'run',(...args)=>{
    const pass=run(...args);
    entered.resolve();
    return pass;
  });
  try {
    await withWorkFiles(f.d.layout,'980',async()=>{
      runs.push(f.d.run());
      let timer;
      const deadline=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('queue waited for the unrelated archive lock')),5000);
      });
      try {
        if(!immediate)await Promise.race([entered.promise,deadline]);
        await Promise.race([check(runs),deadline]);
      } finally {clearTimeout(timer);}
    });
  } finally {await Promise.all(runs);}
}

test('archive handoff runs new downloads once in queue order before an unrelated lock releases',async t=>{
  const calls=[],last=Promise.withResolvers();
  const {f,pending,tags}=await pendingTagArchive(t,{fetchAsset:async url=>{
    const file=new URL(url).pathname;
    calls.push(file);
    if(file==='/982-0')last.resolve();
    return response();
  }});
  await withParkedArchive(t,f,async runs=>{
    f.enqueue(['983','981','982']);
    f.control({action:'hold',ids:['981']});
    runs.push(f.d.run(),f.d.run(),f.d.run());
    await last.promise;
    assert.equal(f.job('983').state,'complete');
    assert.equal(f.job('981').state,'paused');
    assert.ok(pending());
  });
  assert.deepEqual(calls,['/980-0','/983-0','/982-0']);
  assert.equal(f.job('982').state,'complete');
  assert.equal(f.job('981').manualHold,true);
  assert.deepEqual(tags(),['updated']);
  assert.equal(pending(),false);
});

test('archive handoff cannot lose a same-turn enqueue before the idle wait',async t=>{
  const incoming=Promise.withResolvers();
  const {f,tags}=await pendingTagArchive(t,{fetchAsset:async url=>{
    if(new URL(url).pathname==='/981-0')incoming.resolve();
    return response();
  }});
  await withParkedArchive(t,f,async runs=>{
    f.enqueue(['981']);
    runs.push(f.d.run());
    await incoming.promise;
  },true);
  assert.equal(f.job('981').state,'complete');
  assert.deepEqual(tags(),['updated']);
});

test('archive handoff lets an active JSON replacement finish in its original pass',async t=>{
  const {f,tags}=await pendingTagArchive(t);
  const archive=t.mock.method(f.d.archive,'run');
  let incoming,exchanges=0;
  t.mock.method(f.d.store,'fileHook',name=>{
    if(name==='beforeMetadataExchange' && ++exchanges===1){
      f.enqueue(['981']);
      incoming=f.d.run();
    }
  });
  await f.d.run();
  assert.ok(incoming);
  await incoming;
  const result=await archive.mock.calls[0].result;
  assert.equal(result.completed,1);
  assert.equal(result.pending,0);
  assert.equal(exchanges,1);
  assert.deepEqual(tags(),['updated']);
  assert.equal(f.job('981').state,'complete');
});

test('archive handoff closes while parked and preserves the queue pause and pending revision',async t=>{
  const {f,pending,tags}=await pendingTagArchive(t);
  await withParkedArchive(t,f,async runs=>{
    f.enqueue(['981']);
    f.control({action:'pause',ids:null});
    runs.push(f.d.run());
    await f.d.close();
    assert.ok(pending());
  });
  f.open();
  await f.d.run();
  assert.equal(f.job('981').state,'paused');
  assert.deepEqual(f.assets('981'),[]);
  assert.deepEqual(tags(),['updated']);
  f.control({action:'resume',ids:null});
  await f.d.run();
  assert.equal(f.job('981').state,'complete');
});

test('queue coexistence fills idle slots on the first valid recovery headers before the body completes',async t=>{
  const first=Promise.withResolvers(),others=Promise.withResolvers(),release=Promise.withResolvers();
  const requests=[];
  const f=model(t,['940','941','942','943','944'].map(id=>album(id,1)),{
    fetchAsset:async url=>{
      const id=new URL(url).pathname.slice(1).split('-')[0];
      requests.push(id);
      if(id==='940')return new Response(null,{status:429});
      if(id==='941'){
        first.resolve();
        return new Response(new ReadableStream({async pull(controller){
          await release.promise;
          controller.enqueue(png);
          controller.close();
        }},{highWaterMark:0}),{headers:{'content-type':'image/png','content-length':String(png.length)}});
      }
      if(requests.includes('943')&&requests.includes('944'))others.resolve();
      return response();
    }
  });
  f.control({action:'concurrency',value:3});
  f.enqueue(['940']);
  await f.d.run();
  assert.equal(f.job('940').state,'waiting-rate');
  f.enqueue(['941','942','943','944']);
  f.control({action:'hold',ids:['942']});
  f.control({action:'resume',ids:null});
  const running=f.d.run();
  try{
    await first.promise;
    const timeout=AbortSignal.timeout(2500);
    await Promise.race([others.promise,new Promise((_,reject)=>timeout.addEventListener('abort',
      ()=>reject(Error('free slots stayed idle during the probe body')),{once:true}))]);
    assert.equal(f.job('941').state,'running');
    assert.equal(f.assets('941').length,0);
    assert.equal(requests[1],'941');
    assert.deepEqual(requests.slice(2).sort(),['943','944']);
  }finally{release.resolve();await running;}
  assert.equal(f.job('940').state,'waiting-rate');
  assert.equal(f.job('942').manualHold,true);
  for(const id of ['941','943','944']){
    assert.equal(f.job(id).state,'complete');
    assert.deepEqual(fs.readFileSync(f.file(f.assets(id).find(row=>row.key==='image-0'))),png);
  }
});

for(const action of ['hold','cancel']){
  test('queue coexistence keeps the account deadline when '+action+' races the 429',async t=>{
    const start=Date.UTC(2026,0,1);
    t.mock.timers.enable({apis:['Date'],now:start});
    const requests=[];
    const f=model(t,['945','946'].map(id=>album(id,1)),{
      fetchAsset:async url=>{
        const key=new URL(url).pathname;
        requests.push(key);
        if(key!=='/945-0')return response();
        f.control({action,ids:['945']});
        return new Response(null,{status:429,headers:{'retry-after':'90'}});
      }
    });
    f.control({action:'concurrency',value:1});
    f.enqueue(['945','946']);
    await f.d.run();
    assert.deepEqual(requests,['/945-0']);
    assert.equal(f.job('945').state,action==='hold'?'paused':'cancelled');
    assert.equal(f.job('946').state,'queued');
    assert.equal(f.library.read(db=>db.prepare("SELECT resume_at FROM media_limits WHERE uid='42'").get()?.resume_at),start+90000);
    await f.d.close();
    f.open();
    t.mock.timers.tick(89999);
    await f.d.run();
    assert.equal(requests.length,1);
    t.mock.timers.tick(1);
    await f.d.run();
    assert.deepEqual(requests,['/945-0','/946-0']);
    assert.equal(f.job('945').state,action==='hold'?'paused':'cancelled');
    assert.equal(f.job('946').state,'complete');
  });
}

function refreshingFixture(t,id='950',index=0,detail){
  const work=album(id,index+1);
  work.mediaQuality={identities:{imageCount:index+1,images:work.images.map((_,i)=>id+'-'+i)}};
  const calls=[], requests=[], entered=Promise.withResolvers(), release=Promise.withResolvers();
  const refreshed=()=>({...work,images:work.images.map(image=>({
    ...image,urls:['https://p3.douyinpic.com/new/'+id+'-'+image.index]
  }))});
  const f=model(t,[work,album(id+'1',1)],{
    source:{
      account:()=>({uid:'42'}),
      readDownloadDetail:async args=>{
        calls.push(args.workId);
        entered.resolve(args.signal);
        await release.promise;
        return detail ? detail(refreshed()) : refreshed();
      }
    },
    fetchAsset:async url=>{
      const path=new URL(url).pathname;
      if (path==='/limit-fixture') return new Response(null,{status:429,headers:{'retry-after':'60'}});
      requests.push(path);
      return path==='/'+id+'-'+index ? new Response(null,{status:403}) : response();
    }
  });
  f.control({action:'concurrency',value:1});
  f.enqueue([id,id+'1']);
  const running=f.d.run();
  t.after(()=>release.resolve());
  return {f,work,entered,release,running,calls,requests};
}

test('an expired second image releases the work lock for preparation but keeps its queue place and budget',async t=>{
  const x=refreshingFixture(t,'950',1);
  await x.entered.promise;
  try {
    assert.equal(workFileBarrier(x.f.d.layout,'950'),undefined,'a source lookup owns no file writer');
    assert.equal(x.f.job('950').phase,'preparing');
    assert.equal(x.f.job('9501').state,'queued');
    assert.deepEqual(x.f.job('950').completedKeys,['image-0']);
    await withWorkFiles(x.f.d.layout,'950',()=>x.f.library.write(db=>{
      db.exec("UPDATE works SET title='renamed' WHERE id='950'");
    }));
    const held=Promise.withResolvers(), lock=Promise.withResolvers();
    const holder=withWorkFiles(x.f.d.layout,'950',async()=>{held.resolve();await lock.promise;});
    await held.promise;
    try {
      x.release.resolve();
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(x.requests,['/950-0','/950-1']);
      assert.equal(x.f.job('950').candidates['image-1'][0],x.work.images[1].urls[0]);
    } finally {lock.resolve();await holder;}
  } finally {x.release.resolve();await x.running;}
  assert.equal(x.f.job('950').state,'complete');
  assert.equal(x.f.job('9501').state,'complete');
  assert.deepEqual(x.calls,['950']);
  assert.deepEqual(x.requests,['/950-0','/950-1','/new/950-1','/9501-0']);
  for(const key of ['image-0','image-1']) {
    const file=x.f.assets('950').find(a=>a.key===key);
    assert.deepEqual(fs.readFileSync(x.f.file(file)),png);
  }
});

for (const change of ['cancel','hold','profile','login','work','media','job','scope','journal','limited']) {
  test('late download preparation cannot publish after '+change,async t=>{
    const id='951';
    const x=refreshingFixture(t,id,0,work=>({id:work.id,remoteState:'unavailable',statusOnly:true}));
    const {f}=x;
    const signal=await x.entered.promise;
    const old=f.job(id);
    f.control({action:'hold',ids:[id+'1']});
    const expected={cancel:'cancelled',hold:'paused',profile:'waiting-auth',login:'waiting-auth',
      work:'review',media:'review',job:'paused',scope:'review',journal:'review',limited:'waiting-rate'};
    try {
      if(change==='cancel'||change==='hold'){
        f.control({action:change,ids:[id]});
        const timeout=AbortSignal.timeout(5000);
        await Promise.race([f.d.run(),new Promise((_,reject)=>timeout.addEventListener('abort',
          ()=>reject(Error('still waiting for stale detail')),{once:true}))]);
        assert.ok(signal.aborted);
      } else if(change==='limited') {
        // Same queue, different media request. The provider returns only after
        // this deadline has expired. Its older result must still be discarded.
        const now=Date.now();
        t.mock.timers.enable({apis:['Date'],now});
        const gate=f.d.fetchSourceMedia('https://p3.douyinpic.com/limit-fixture',{},()=>{});
        await assert.rejects(gate,{code:'SOURCE_RATE_LIMITED'});
        t.mock.timers.tick(61000);
      } else f.library.write(db=>{
        if(change==='profile')db.exec("UPDATE source_account SET profile_id='rotated'");
        if(change==='login')db.exec("UPDATE download_auth SET session_key='different'");
        if(change==='work')db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='951'");
        if(change==='media')db.exec("UPDATE works SET body=json_set(body,'$.mediaQuality.identities.images[0]','replacement') WHERE id='951'");
        if(change==='job')db.exec(`
          UPDATE download_jobs SET state='paused' WHERE id='951';
          UPDATE download_manifests SET body=json_set(body,'$.instanceId','replacement','$.manualHold',json('true'),'$.state','paused') WHERE id='951'`);
        if(change==='scope')db.exec("UPDATE download_manifests SET body=json_set(body,'$.expected[0].identity','new') WHERE id='951'");
        if(change==='journal')db.exec("INSERT INTO file_commits VALUES('foreign','951',NULL,'review','{}',1)");
      });
    } finally {
      x.release.resolve();
      await x.running;
    }
    assert.equal(f.job(id).state,expected[change],JSON.stringify(f.job(id).reason));
    if(change==='job')assert.equal(f.job(id).instanceId,'replacement');
    if(change==='hold'||change==='job')assert.equal(f.job(id).manualHold,true);
    assert.notEqual(f.d.store.work(id).remoteState,'unavailable');
    assert.deepEqual(f.job(id).candidates,old.candidates);
    assert.equal(f.assets(id).length,0);
    assert.deepEqual(x.calls,[id]);
  });
}

test('an expired asset gets one refresh for the whole work, even if a later resource is also refused',async t=>{
  const id='952',work=album(id,2);
  let calls=0;
  const requests=[];
  const f=model(t,[work],{
    source:{account:()=>({uid:'42'}),readDownloadDetail:async()=>{
      calls++;
      return {...work,images:work.images.map(image=>({index:image.index,urls:[image.urls[0]+'?x-signature=fresh']}))};
    }},
    fetchAsset:async url=>{
      requests.push(url);
      return url.includes('952-0?')?response():new Response(null,{status:403});
    }
  });
  f.enqueue([id]);
  await f.d.run();
  assert.equal(calls,1);
  assert.equal(f.job(id).state,'failed');
  assert.deepEqual(f.job(id).completedKeys,['image-0']);
  assert.equal(requests.length,3);
  assert.deepEqual(fs.readFileSync(f.file(f.assets(id).find(a=>a.key==='image-0'))),png);
});

test('a manual hold releases the admitted slot while a refreshed detail waits for the work lock',async t=>{
  const x=refreshingFixture(t,'953');
  await x.entered.promise;
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const owner=withWorkFiles(x.f.d.layout,'953',async()=>{entered.resolve();await release.promise;});
  try {
    await entered.promise;
    x.release.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(x.f.job('9531').state,'queued');
    x.f.control({action:'hold',ids:['953']});
    const timeout=AbortSignal.timeout(5000);
    await Promise.race([x.f.d.run(),new Promise((_,reject)=>timeout.addEventListener('abort',
      ()=>reject(Error('pause blocked on another owner')),{once:true}))]);
    assert.equal(x.f.job('953').manualHold,true);
    assert.equal(x.f.job('9531').state,'complete');
    assert.deepEqual(x.requests,['/953-0','/9531-0']);
  } finally {release.resolve();await owner;await x.running;}
});

test('a service restart during source preparation preserves the first image and ignores the old provider',async t=>{
  const x=refreshingFixture(t,'954',1);
  await x.entered.promise;
  const first=x.f.assets('954').find(r=>r.key==='image-0');
  const before=fs.readFileSync(x.f.file(first));
  await x.f.d.close();
  x.release.resolve();
  await x.running;
  x.f.open();
  await x.f.d.run();
  assert.equal(x.f.job('954').state,'complete');
  assert.deepEqual(x.requests,['/954-0','/954-1','/954-1','/new/954-1','/9541-0']);
  assert.equal(x.calls.length,2);
  const after=x.f.assets('954').find(r=>r.key==='image-0');
  assert.equal(after.sha256,first.sha256);
  assert.deepEqual(fs.readFileSync(x.f.file(after)),before);
});

test('an archive move can settle while a source lookup waits; the resumed image uses the new registered home',async t=>{
  const x=refreshingFixture(t,'955',1);
  await x.entered.promise;
  const {f}=x;
  try {
    const previous=f.assets('955').find(row=>row.key==='image-0');
    f.library.write(db=>db.exec(`
      INSERT INTO read_sources VALUES('folder:75','42','fixture-folder','{}',1,0);
      INSERT INTO source_members VALUES('folder:75','955',0,1);
      INSERT INTO work_tags VALUES('955','fixture-tag');`));
    const wait=AbortSignal.timeout(10000);
    const result=await Promise.race([f.d.archive.run(),new Promise((_,reject)=>wait.addEventListener('abort',
      ()=>reject(Error('archive blocked by provider')),{once:true}))]);
    assert.equal(result.completed,1);
    const moved=f.assets('955').find(row=>row.key==='image-0');
    assert.equal(moved.sha256,previous.sha256);
    assert.notEqual(moved.relative_path,previous.relative_path);
    assert.deepEqual(x.requests,['/955-0','/955-1']);
  } finally {x.release.resolve();await x.running;}
  assert.equal(f.job('955').state,'complete');
  const assets=f.assets('955');
  assert.equal(assets.length,3);
  assert.equal(new Set(assets.map(row=>path.dirname(row.relative_path))).size,1);
  const info=JSON.parse(fs.readFileSync(f.file(assets.find(row=>row.key==='metadata'))));
  assert.equal(info.collectionId,'75');
  assert.deepEqual(info.localTags,['fixture-tag']);
  assert.deepEqual(info.assets.map(row=>row.key).sort(),['image-0','image-1']);
  assert.deepEqual(x.requests,['/955-0','/955-1','/new/955-1','/9551-0']);
});

test('a preparing work counts toward N and a lower concurrency delays the next queued work',async t=>{
  const [a,b,c]=['956','957','958'].map(id=>album(id,1));
  const lookup=Promise.withResolvers(),allow=Promise.withResolvers();
  const transfer=Promise.withResolvers(),finish=Promise.withResolvers();
  const requests=[];
  const f=model(t,[a,b,c],{
    source:{account:()=>({uid:'42'}),readDownloadDetail:async()=>{
      lookup.resolve();
      await allow.promise;
      return {...a,images:[{index:0,urls:[a.images[0].urls[0]+'?x-signature=next']}]};
    }},
    fetchAsset:async url=>{
      const address=new URL(url);
      requests.push(address.pathname);
      if(address.pathname==='/956-0' && !address.search)return new Response(null,{status:403});
      if(address.pathname==='/957-0'){transfer.resolve();await finish.promise;}
      return response();
    }
  });
  f.control({action:'concurrency',value:2});
  f.enqueue([a.id,b.id,c.id]);
  const running=f.d.run();
  try {
    await Promise.all([lookup.promise,transfer.promise]);
    assert.equal(f.job(c.id).state,'queued');
    assert.equal(workFileBarrier(f.d.layout,a.id),undefined);
    assert.ok(workFileBarrier(f.d.layout,b.id));
    f.control({action:'concurrency',value:1});
    finish.resolve();
    const limit=Date.now()+8000;
    while(f.job(b.id).state!=='complete' && Date.now()<limit)await new Promise(done=>setTimeout(done,25));
    assert.equal(f.job(b.id).state,'complete');
    assert.equal(f.job(a.id).state,'running');
    assert.equal(f.job(c.id).state,'queued');
    assert.ok(!requests.includes('/958-0'));
  } finally {finish.resolve();allow.resolve();await running;}
  assert.equal(f.job(a.id).state,'complete');
  assert.equal(f.job(c.id).state,'complete');
  assert.deepEqual(requests.slice(-2),['/956-0','/958-0']);
});

test('an older manifest with no instance identity retains its guarded refresh and byte verification',async t=>{
  const work=album('959',1);
  let locked,observed=0;
  const f=model(t,[work],{
    source:{account:()=>({uid:'42'}),readDownloadDetail:async()=>{
      locked=!!workFileBarrier(f.d.layout,work.id);
      observed++;
      return {...work,images:[{index:0,urls:[work.images[0].urls[0]+'?x-signature=next']}]};
    }},
    fetchAsset:async url=>url.includes('x-signature')?response():new Response(null,{status:410})
  });
  f.enqueue([work.id]);
  f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_remove(body,'$.instanceId') WHERE id='959'"));
  await f.d.run();
  assert.equal(observed,1);
  assert.equal(locked,true);
  assert.equal(f.job(work.id).state,'complete');
  const file=f.assets(work.id).find(row=>row.key==='image-0');
  assert.deepEqual(fs.readFileSync(f.file(file)),png);
});

test('a foreign directory at the old download path is preserved when preparation returns',async t=>{
  const x=refreshingFixture(t,'960',1);
  await x.entered.promise;
  const image=x.f.assets('960').find(row=>row.key==='image-0');
  const home=path.dirname(x.f.file(image));
  const held=home+'-original';
  const sentinel=path.join(home,'outside.txt');
  try {
    fs.renameSync(home,held);
    fs.mkdirSync(home);
    fs.writeFileSync(sentinel,'outside');
  } finally {x.release.resolve();await x.running;}
  assert.equal(x.f.job('960').state,'review');
  assert.equal(x.f.job('960').reason.code,'NAS_FILE_REVIEW');
  assert.deepEqual(x.requests,['/960-0','/960-1','/9601-0']);
  assert.deepEqual(fs.readdirSync(home),['outside.txt']);
  assert.equal(fs.readFileSync(sentinel,'utf8'),'outside');
  assert.deepEqual(fs.readFileSync(path.join(held,path.basename(image.relative_path))),png);
});

test('download slots cover open response bodies through cancellation and preserve each album order',async t=>{
  const ids=['9601','9602','9603','9604'];
  const first=Promise.withResolvers(),third=Promise.withResolvers(),release=Promise.withResolvers();
  let peak=0;
  const open=new Set(), requests=[];
  let violation;
  const f=model(t,ids.map(id=>album(id,2)),{
    fetchAsset:async(url,{signal})=>{
      const name=new URL(url).pathname.slice(1);
      const [work,index]=name.split('-');
      requests.push(name);
      if(open.has(work))violation='duplicate transfer for '+work;
      open.add(work);
      peak=Math.max(peak,open.size);
      const waiting=(work===ids[0] && index==='1') || (work===ids[1] && index==='0');
      const body=new ReadableStream({
        async pull(controller){
          const stopped=Promise.withResolvers();
          const cancel=()=>stopped.resolve();
          signal.addEventListener('abort',cancel,{once:true});
          try {
            if(signal.aborted)cancel();
            if(work===ids[0] && index==='1') first.resolve();
            if(work===ids[2])third.resolve();
            if(waiting)await Promise.race([release.promise,stopped.promise]);
            if(signal.aborted)controller.error(signal.reason);
            else {controller.enqueue(png);controller.close();}
          } finally {
            signal.removeEventListener('abort',cancel);
            open.delete(work);
          }
        },
        cancel(){open.delete(work);}
      },{highWaterMark:0});
      return new Response(body,{headers:{'Content-Type':'image/png','Content-Length':String(png.length)}});
    }
  });
  f.control({action:'concurrency',value:2});
  f.enqueue(ids);
  const running=f.d.run();
  const timeout=new Promise((_,reject)=>AbortSignal.timeout(12000).addEventListener('abort',()=>reject(Error('transfer stalled')),{once:true}));
  try {
    await Promise.race([first.promise,timeout]);
    assert.equal(f.job(ids[2]).state,'queued');
    assert.equal(f.job(ids[3]).state,'queued');
    assert.deepEqual(f.job(ids[0]).completedKeys,['image-0']);
    f.control({action:'cancel',jobId:ids[0]});
    f.d.run();
    await Promise.race([third.promise,timeout]);
    assert.equal(f.job(ids[0]).state,'cancelled');
    assert.equal(f.job(ids[1]).state,'running');
    assert.equal(f.job(ids[3]).state,'queued');
  } finally {
    release.resolve();
    await running;
  }
  assert.equal(violation,undefined);
  assert.equal(peak,2);
  assert.equal(open.size,0);
  assert.deepEqual(ids.map(id=>f.job(id).state),['cancelled','complete','complete','complete']);
  for(const id of ids)assert.deepEqual(requests.filter(path=>path.startsWith(id+'-')),[id+'-0',id+'-1']);
  assert.ok(requests.indexOf('9603-0')<requests.indexOf('9604-0'));
  assert.deepEqual(fs.readFileSync(f.file(f.assets(ids[0]).find(r=>r.key==='image-0'))),png);
});

for(const pauseFirst of [false,true]){
  test('same-work retries share no completed detail between media and music, hold='+pauseFirst,
    {timeout:15000},async t=>{
      const id='971',audioId='audio:'+id;
      const file=fs.readFileSync(new URL('./fixtures/generic-audio.m4a',import.meta.url));
      const work={...album(id,2),music:{id:'81',title:'fixture'}};
      const url='https://p3.douyinpic.com/music';
      const hint=suffix=>({workId:id,music:work.music,sources:[{kind:'music',urls:[url+suffix]}]});
      const entered=Promise.withResolvers(),release=Promise.withResolvers();
      const scopes=[],requests=[];
      const f=model(t,[work],{
        source:{account:()=>({uid:'42'}),async readDownloadDetail({workId,signal,queueRefresh,verifyPage}){
          const n=scopes.push({workId,signal,queueRefresh,verifyPage});
          if(n===1){
            entered.resolve(signal);
            await release.promise;
          }
          const signature='?x-signature='+n;
          return {...work,images:work.images.map(i=>({...i,urls:[i.urls[0]+signature]})),
            audioSourceHints:hint(signature)};
        }},
        async fetchAsset(address){
          const {pathname,searchParams}=new URL(address),version=searchParams.get('x-signature');
          requests.push([pathname,version]);
          if(!version)return new Response(null,{status:403});
          return pathname==='/music'?response(file,200,{'Content-Type':'audio/mp4'}):response();
        }
      });
      f.library.write(db=>db.prepare('INSERT INTO source_audio_hints VALUES(?,?)').run(id,JSON.stringify(hint(''))));
      f.control({action:'concurrency',value:6});
      assert.equal(f.enqueue([id],'missing').queued,1);
      assert.equal(f.enqueue([id],'audio').queued,1);
      const instance=f.job(id).instanceId,music=f.job(audioId).instanceId;
      const task=f.d.run();
      try{
        const signal=await Promise.race([entered.promise,task.then(()=>assert.fail('no media lookup'))]);
        assert.equal(workFileBarrier(f.d.layout,id),undefined);
        assert.equal(f.job(audioId).state,'queued');
        assert.equal(f.enqueue([id],'missing').queued,0);
        assert.equal(f.enqueue([id],'audio').queued,0);
        assert.equal(scopes.length,1);
        if(pauseFirst){
          f.control({action:'hold',ids:[id]});
          await f.d.run();
          assert.equal(signal.aborted,true);
          assert.equal(f.job(id).state,'paused');
          assert.equal(f.job(audioId).state,'complete');
        }
      }finally{release.resolve();await task;}
      assert.equal(scopes.length,2);
      assert.ok(scopes.every(s=>s.workId===id&&s.verifyPage==='note'&&s.queueRefresh===true));
      assert.notEqual(scopes[0].signal,scopes[1].signal);
      assert.equal(f.job(id).instanceId,instance);
      assert.equal(f.job(audioId).instanceId,music);
      assert.equal(f.job(audioId).state,'complete');
      assert.equal(f.job(id).state,pauseFirst?'paused':'complete');
      assert.deepEqual(requests,[['/971-0',null],
        ...(pauseFirst?[]:[['/971-0','1'],['/971-1','1']]),['/music',null],['/music','2']]);
      const audio=f.assets(id).find(a=>a.key==='audio');
      assert.ok(fs.readFileSync(f.file(audio)).equals(file));
      if(pauseFirst){
        assert.deepEqual(f.job(id).candidates['image-0'],work.images[0].urls);
        assert.equal(f.assets(id).some(a=>a.key.startsWith('image-')),false);
      }
    });
}
