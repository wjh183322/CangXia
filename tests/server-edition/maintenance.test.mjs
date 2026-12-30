import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {putJob} from '../../server/download-records.mjs';
import {withWorkFiles,workFileBarrier} from '../../server/files.mjs';
import {sourceStateSql} from '../../server/download-resources.mjs';
import {parseSourcePage} from '../../server/source-parser.mjs';
import {saveWorks} from '../../server/read-store.mjs';
import {serverSourceState, sourceState} from '../../shared/source-state.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash, X509Certificate } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import selfsigned from 'selfsigned';
import { openLibrary } from '../../server/library.mjs';
import { createMaintenance } from '../../server/maintenance.mjs';
import { createDownloads } from '../../server/downloads.mjs';
import { createSessionService } from '../../server/session.mjs';
import { createHttpsService } from '../../server/http.mjs';
import { ServerClient } from '../../electron/server-client.mjs';

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64'
);
const keys = selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
  keySize: 2048,
  algorithm: 'sha256'
});
async function fixture(t, optionsForDownloads = {}, alternateSpelling=false) {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-maint-'));
  const root=alternateSpelling&&process.platform==='win32'
    ?created.replace(/^[A-Z]:/i,drive=>drive===drive.toUpperCase()?drive.toLowerCase():drive.toUpperCase()):created;
  const library = openLibrary({ root, mode: 'init' });
  const observed = new Map();
  const source = {
    account: () => ({ uid: '22' }),
    readDownloadDetail: async ({ workId, signal }) => {
      signal.throwIfAborted();
      const verdict = observed.get(workId);
      if (typeof verdict === 'function') return verdict(signal);
      if (verdict instanceof Error) throw verdict;
      return { id: workId, remoteState: verdict, sourceStatus: { state: verdict } };
    }
  };
  const openDownloads = () => createDownloads({
    root,
    library,
    source,
    fetchAsset: async () =>
      new Response(image, {
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(image.length) }
      }),
    ...optionsForDownloads
  });
  let downloads=openDownloads();
  const file = path.join(downloads.layout.media, 'folder', 'one', 'video.mp4');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'test');
  const sha = createHash('sha256').update('test').digest('hex');
  const identity = (p) => {
    const stat = fs.statSync(p, { bigint: true });
    return { dev: String(stat.dev), ino: String(stat.ino) };
  };
  library.write((db) => {
    for (const id of ['11', '12']) {
      const body = {
        id,
        type: 'video',
        name: 'private-token',
        remoteState: 'available',
        cookie: 'private-token',
        url: 'https://example.invalid/?token=private-token'
      };
      db.prepare('INSERT INTO works VALUES(?,?,?)').run(id, 'private-token', JSON.stringify(body));
      db.prepare("INSERT INTO source_members VALUES('total',?,1,1)").run(id);
    }
    db.exec(
      "INSERT INTO media_files VALUES('11:video','11','folder/one/video.mp4',4,'" +
        sha +
        "'); INSERT INTO archive_assets VALUES('11:video','video','video','video/mp4',1)"
    );
    db.prepare('INSERT INTO file_commits VALUES(?,?,?,?,?,1)').run(
      'file',
      '11',
      '11:video',
      'registered',
      JSON.stringify({
        identity: identity(file),
        mtimeNs: String(fs.statSync(file, { bigint: true }).mtimeNs),
        size: 4,
        sha256: sha
      })
    );
    db.prepare('INSERT INTO archive_homes VALUES(?,?)').run(
      '11',
      JSON.stringify({
        identity: identity(path.dirname(file)),
        home: { kind: 'collection', id: 'one', folder: 'folder', workFolder: 'one' }
      })
    );
    db.exec(
      "INSERT INTO source_account VALUES(1,'22','test','synthetic'); INSERT INTO download_auth VALUES(1,'test');"
    );
  });
  let sessions = createSessionService({ library, source, downloads });
  const tls = await keys,
    token = 'a'.repeat(48);
  const options = {
    sessions,
    downloads,
    source,
    key: tls.private,
    cert: tls.cert,
    credentials: { A: { accountId: 'family', token } }
  };
  const server = createHttpsService(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new ServerClient();
  t.after(async () => {
    client.lock();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await sessions.close();
    await downloads.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = {
    url: 'https://127.0.0.1:' + server.address().port,
    deviceId: 'A',
    token,
    fingerprint: new X509Certificate(tls.cert).fingerprint256
  };
  await client.connect(config);
  await client.acquire();
  const query = (kind, payload = {}) => client.query(kind, payload);
  const command = (kind, payload, operationId = randomUUID()) =>
    client.command({ kind, payload, operationId, entityVersion: 0 });
  async function start(kind, ids) {
    const view = await query('list-works', { source: 'all' });
    return command('start-check', {
      kind,
      selection: {
        source: 'all',
        scope: view.scope,
        revision: view.revision,
        all: false,
        ids,
        confirmedCount: ids.length
      }
    });
  }
  async function result(id, attempts = 100) {
    for (let i = 0; i < attempts; i++) {
      const page = await query('check-page', { id });
      if (page.state !== 'running') return page;
      await delay(10);
    }
    assert.fail('maintenance operation did not settle');
  }
  async function restart({reopenDownloads=false}={}) {
    client.lock();
    await sessions.close();
    if(reopenDownloads){
      await downloads.close();
      downloads=openDownloads();
    }
    options.sessions = sessions = createSessionService({ library, source, downloads });
    await client.connect(config);
    await client.acquire();
  }
  return { file, observed, query, command, start, result, library, get downloads(){return downloads;}, client, restart, get service(){return sessions;} };
}
test('file checks distinguish a missing archive from an identity conflict and retain works and memberships', async (t) => {
  const f = await fixture(t);
  fs.renameSync(f.file, f.file + '.saved');
  const first = await f.result((await f.start('files', ['11'])).id);
  assert.equal(first.state, 'complete');
  assert.ok(first.items[0].issues.some((i) => i.code === 'NAS_FILE_MISSING'));
  assert.equal(first.stageCounts.files, 1);
  const overview = await f.query('check-history');
  assert.equal(overview.problems.files, 1);
  assert.equal((await f.query('list-works', { source: 'total' })).total, 2);
  fs.writeFileSync(f.file, 'test');
  const second = await f.result((await f.start('files', ['11'])).id);
  assert.ok(second.items[0].issues.some((i) => i.code === 'NAS_FILE_REVIEW'));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'test');
  const diagnostic = await f.query('work-diagnostic', { workId: '11' });
  assert.equal(diagnostic.workId, '11');
  assert.doesNotMatch(JSON.stringify(diagnostic), /private-token|https?:|cookie|sessionKey/i);
  assert.ok(diagnostic.checks.some((c) => c.issues.some((i) => i.code === 'NAS_FILE_REVIEW')));
  f.library.write((db) =>
    db
      .prepare(
        "UPDATE maintenance_items SET result=json_set(result,'$.raw','private-token','$.issues[0].reason','private-token') WHERE run=?"
      )
      .run(second.id)
  );
  assert.doesNotMatch(JSON.stringify(await f.query('work-diagnostic', { workId: '11' })), /private-token/);
});
test('source SQL and the desktop resolve the same status for sparse and mixed historical evidence', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const row = db.prepare(`SELECT (${sourceStateSql}) AS state FROM (SELECT ? AS body) w`);
    const values=[undefined,'available','unavailable','unknown','unchecked'];
    for (const remoteState of values) for (const verdict of values) for (const attempt of [undefined,'unknown']) {
      const work = {remoteState,sourceStatus: verdict && {state:verdict},sourceAttempt:attempt && {state:attempt}};
      assert.equal(row.get(JSON.stringify(work)).state,serverSourceState(work),JSON.stringify(work));
    }
    assert.equal(serverSourceState({}),'unchecked');
    assert.equal(serverSourceState({remoteState:'available',sourceStatus:{state:'unavailable'}}),'unavailable');
  } finally { db.close(); }
});
test('list observations, inconclusive checks and trusted results agree across active views', async t => {
  const f = await fixture(t);
  const at = '2026-11-26T12:00:00.000Z';
  const page = parseSourcePage({source:{kind:'total',id:'__all__'},inputCursor:'0',status:200,observedAt:at,
    text:JSON.stringify({aweme_list:[{aweme_id:'11',item_title:'列表测试'}],has_more:false,cursor:'0'})});
  f.library.write(db => saveWorks(db,page,'total'));
  const detail = () => f.query('work-detail',{id:'11'});
  const check = async (value) => {
    f.observed.set('11',value);
    return f.result((await f.start('source',['11'])).id);
  };
  const assertViews = async expected => {
    const d=await detail();
    assert.equal(serverSourceState(d),expected);
    for(const source of ['total','library']) {
      const view = await f.query('list-works',{source,filter:{source:expected}});
      assert.ok(view.ids.includes('11'),source+' '+expected);
      assert.equal(serverSourceState(view.items.find(w=>w.id==='11')),expected);
    }
    const files=await f.result((await f.start('files',['11'])).id);
    assert.equal(files.items[0].sourceStatus,expected);
  };
  assert.equal(sourceState(await detail()),'unchecked','legacy backup rule unchanged');
  assert.equal((await detail()).lastRead?.sourceId,'total');
  await assertViews('available');
  const timeout=Object.assign(Error('private-token'),{code:'SOURCE_TIMEOUT'});
  const failed=await check(timeout);
  assert.equal(failed.items[0].sourceStatus,'unknown');
  await assertViews('unknown');
  assert.equal((await detail()).remoteState,'available','raw list hint remains separate');
  assert.equal((await detail()).sourceAttempt.code,'SOURCE_TIMEOUT');
  assert.doesNotMatch(JSON.stringify((await detail()).sourceAttempt),/private-token/);
  await f.restart();
  await assertViews('unknown');
  await check('available');
  const confirmed=(await detail()).sourceStatus;
  assert.equal(confirmed.state,'available');
  assert.equal((await detail()).sourceAttempt,undefined);
  const retry=await check(timeout);
  assert.equal(retry.items[0].sourceStatus,'unknown','report retains actual outcome');
  assert.deepEqual((await detail()).sourceStatus,confirmed);
  assert.equal((await detail()).sourceAttempt.code,'SOURCE_TIMEOUT');
  await assertViews('available');
  await check('unavailable');
  await check(timeout);
  await assertViews('unavailable');
  assert.equal((await detail()).sourceAttempt.code,'SOURCE_TIMEOUT');
  await check('available');
  await assertViews('available');
  assert.equal((await f.query('check-page',{id:failed.id})).items[0].sourceStatus,'unknown');
  assert.equal(fs.readFileSync(f.file,'utf8'),'test');
});
test('an inconclusive verification cannot write to a later manual mark or a different login', async t => {
  for(const change of ['manual','relogin','replace']) await t.test(change,async t=>{
    const f=await fixture(t);
    const started=Promise.withResolvers(), release=Promise.withResolvers();
    f.observed.set('11',async()=>{
      started.resolve();
      await release.promise;
      throw Object.assign(Error('discard-me'),{code:'SOURCE_TIMEOUT'});
    });
    const run=await f.start('source',['11']);
    await started.promise;
    if(change==='manual') {
      const {revision}=await f.query('list-works',{source:'all'});
      await f.command('mark-source-unavailable',{revision,workId:'11'});
    } else if(change==='relogin') f.library.write(db=>db.exec("UPDATE download_auth SET session_key='other-session'"));
    else f.library.write(db=>db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='11'"));
    release.resolve();
    const history=await f.result(run.id);
    const detail=await f.query('work-detail',{id:'11'});
    assert.equal(detail.sourceAttempt,undefined);
    assert.equal(detail.sourceStatus?.method,change==='manual'?'manual':undefined);
    if(change!=='relogin')assert.equal(history.items[0].issues[0].code,'SOURCE_CHANGED');
  });
});
for(const outcome of ['available','unavailable','SOURCE_ACCESS_DENIED','SOURCE_AUTH','SOURCE_TIMEOUT','SOURCE_RATE_LIMITED']){
  test('profile-only rotation rejects a late verification and protects the queue: '+outcome,async t=>{
    const f=await fixture(t);
    addAlbum(f);
    addAlbum(f,'88');
    f.library.write(db=>db.exec(`UPDATE works SET body=json_set(body,'$.remoteState','available',
      '$.sourceStatus',json_object('state','available','method','platform'),
      '$.sourceAttempt',json_object('state','unknown','code','SOURCE_TIMEOUT','checkedAt','earlier')) WHERE id='77'`));
    await f.command('control-download',{action:'pause',ids:null});
    await f.command('enqueue-download',{workIds:['77'],selection:'missing'});
    if(outcome==='available'){
      const {revision}=await f.query('list-works',{source:'all'});
      await f.command('mark-source-unavailable',{revision,workId:'77'});
    }
    const snapshot=()=>f.library.read(db=>db.prepare(`SELECT w.body AS work,j.state,m.body AS manifest
      FROM works w JOIN download_jobs j ON j.work_id=w.id JOIN download_manifests m ON j.id=m.id
      WHERE w.id='77'`).get());
    const before=snapshot();
    assert.ok(before);
    const binding=()=>f.library.read(db=>db.prepare(
      'SELECT uid,session_key,auth_epoch FROM source_account,download_auth,download_options'
    ).get());
    const auth=binding(),calls=[];
    f.observed.set('11','available');
    f.observed.set('88','available');
    f.observed.set('77',outcome.startsWith('SOURCE_')?Object.assign(Error('synthetic-secret'),{code:outcome}):outcome);
    const read=f.downloads.readMediaDetail;
    let rotated=false;
    f.downloads.readMediaDetail=async(id,...args)=>{
      calls.push(id);
      try{return await read(id,...args);}
      finally{
        if(id==='77' && !rotated){
          rotated=true;
          f.library.write(db=>db.exec("UPDATE source_account SET profile_id='second-private-profile'"));
        }
      }
    };
    const run=await f.start('source',['11','77','88']);
    const report=await f.result(run.id);
    assert.equal(rotated,true);
    assert.deepEqual(binding(),auth);
    assert.deepEqual(snapshot(),before);
    assert.doesNotMatch(JSON.stringify(report),/second-private-profile|synthetic-secret/);
    if(outcome==='SOURCE_RATE_LIMITED'){
      assert.equal(report.state,'paused');
      assert.deepEqual(calls,['11','77']);
      assert.equal(report.processed,1);
      f.observed.set('77','available');
      await f.command('control-check',{id:run.id,action:'resume'});
      const resumed=await f.result(run.id);
      assert.equal(resumed.state,'complete');
      assert.deepEqual(calls,['11','77','77','88']);
      assert.equal(resumed.processed,3);
      assert.equal(JSON.parse(snapshot().work).sourceAttempt,undefined);
    }else{
      assert.equal(report.state,'complete');
      assert.deepEqual(calls,['11','77','88']);
      assert.deepEqual(report.items.map(i=>i.issues[0]?.code),[undefined,'SOURCE_CHANGED',undefined]);
      assert.equal(report.items[1].sourceStatus,outcome==='available'?'unavailable':'available');
      assert.equal(report.processed,3);
    }
    assert.equal(snapshot().manifest,before.manifest);
    assert.doesNotMatch(JSON.stringify(await f.query('work-diagnostic',{workId:'77'})),/second-private-profile|synthetic-secret/);
  });
}

test('a profile-only switch and a manual mark during a 429 cannot advance to the next request',async t=>{
  const f=await fixture(t);
  const calls=[];
  f.observed.set('11',()=>{
    calls.push('11');
    f.library.write(db=>db.exec(`
      UPDATE source_account SET profile_id='next-profile';
      UPDATE works SET body=json_set(body,'$.remoteState','unavailable',
        '$.sourceStatus',json_object('method','manual','state','unavailable')) WHERE id='11';
    `));
    throw Object.assign(Error('fixture'),{code:'SOURCE_RATE_LIMITED'});
  });
  f.observed.set('12',()=>{calls.push('12');return {id:'12',remoteState:'available'};});
  const run=await f.result((await f.start('source',['11','12'])).id);
  assert.equal(run.state,'paused');
  assert.deepEqual(calls,['11']);
  assert.equal(run.items[0].issues[0].code,'SOURCE_CHANGED');
  await f.command('control-check',{id:run.id,action:'resume'});
  const end=await f.result(run.id);
  assert.equal(end.state,'complete');
  assert.deepEqual(calls,['11','12']);
  const first=await f.query('work-detail',{id:'11'});
  assert.equal(first.sourceStatus.method,'manual');
  assert.equal(first.sourceAttempt,undefined);
});

test('one-work verification keeps a previous status and its download until reliable source evidence arrives',async t=>{
  const {registerMaintenanceHandlers}=await import('../../electron/server-maintenance.mjs');
  const {parseSourceDetail}=await import('../../server/source-parser.mjs');
  const f=await fixture(t);
  const handlers={};
  registerMaintenanceHandlers({ipc:(name,role,fn)=>{handlers[name]=fn;},client:f.client,cache:{directory:'fixture'}});
  const id='77';
  addAlbum(f);
  await f.command('control-download',{action:'pause',ids:null});
  await f.command('enqueue-download',{workIds:[id],selection:'missing'});
  const job=()=>f.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE id='77'").get().body);
  const detail=()=>f.query('work-detail',{id});
  const check=async data=>{
    f.observed.set(id,()=>parseSourceDetail({workId:id,observedAt:'2026-12-20T00:00:00Z',
      status:200,text:JSON.stringify({status_code:0,...data})}));
    return handlers.checkSource(id);
  };
  const note={aweme_id:id,aweme_type:68,video:{play_addr:{url_list:['https://v3.douyinvod.com/mix.mp4']}}};
  const full={aweme_detail:{...note,images:[{url_list:['https://p3.douyinpic.com/image.jpg']}]}};
  assert.equal((await check(full)).state,'available');
  const before=job(),confirmed=(await detail()).sourceStatus;
  for(const data of [
    {status_msg:'作品不存在或仅好友可看'},
    {aweme_id:'88',aweme_detail:{aweme_id:id,is_delete:1}},
    {status_msg:'请完成验证',aweme_detail:{aweme_id:id,is_delete:1}}
  ]){
    assert.equal((await check(data)).state,'unknown');
    assert.deepEqual((await detail()).sourceStatus,confirmed);
    assert.equal(job(),before);
  }
  assert.equal((await check({aweme_detail:null,filter_detail:{aweme_id:id,filter_reason:''}})).state,'unavailable');
  const stopped=job(),verdict=(await detail()).sourceStatus;
  assert.equal(JSON.parse(stopped).state,'unavailable');
  for(const data of [{aweme_detail:note},{...full,status_code:42,status_msg:'该作品已下架'}]){
    assert.equal((await check(data)).state,'unknown');
    assert.deepEqual((await detail()).sourceStatus,verdict);
    assert.equal(job(),stopped);
  }
  assert.equal((await check(full)).state,'available');
  assert.equal(job(),stopped,'source recovery must not authorize a download');
  f.observed.set(id,()=>{
    f.library.write(db=>db.exec("UPDATE source_account SET profile_id='new-profile'"));
    return {id,remoteState:'unavailable'};
  });
  const stale=await handlers.checkSource(id);
  assert.equal(stale.state,'unknown');
  assert.match(stale.reason,/改变/);
  assert.equal((await detail()).sourceStatus.state,'available');
  assert.equal(job(),stopped);
});

test('temporary source failure preserves reliable state, confirmed unavailability affects only its work', async (t) => {
  const f = await fixture(t);
  f.observed.set('11', Object.assign(Error('private-token'), { code: 'SOURCE_ACCESS_DENIED' }));
  const first = await f.result((await f.start('source', ['11'])).id);
  assert.equal(first.items[0].issues[0].code, 'SOURCE_ACCESS_DENIED');
  assert.equal((await f.query('work-detail', { id: '11' })).remoteState, 'available');
  f.observed.set('11', 'unavailable');
  const second = await f.result((await f.start('source', ['11'])).id);
  assert.equal(second.items[0].sourceStatus, 'unavailable');
  assert.equal((await f.query('work-detail', { id: '12' })).remoteState, 'available');
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'test');
  assert.equal((await f.query('list-works', { source: 'total' })).total, 2);
});
test('checking one original records a first inconclusive attempt and persists the confirmed work-specific reason', async t => {
  const f = await fixture(t);
  f.library.write(db => db.exec("UPDATE works SET body=json_remove(body,'$.remoteState','$.sourceStatus') WHERE id='11'"));
  f.observed.set('11', Object.assign(Error(),{code:'SOURCE_AUTH'}));
  await f.result((await f.start('source',['11'])).id);
  assert.equal((await f.query('work-detail',{id:'11'})).sourceStatus.state, 'unknown');
  f.observed.set('11', () => ({id:'11',remoteState:'unavailable',sourceStatus:{
    state:'unavailable',reason:'权限限制或已删除，当前无法观看。平台提示：因作品权限或已被删除，无法观看'
  }}));
  const checked = await f.result((await f.start('source',['11'])).id);
  assert.match(checked.items[0].issues[0].reason,/权限受限或已被删除/);
  assert.match((await f.query('work-detail',{id:'11'})).sourceStatus.reason,/权限受限或已被删除/);
  assert.equal(fs.readFileSync(f.file,'utf8'),'test');
});
test('repair rechecks cover display reports without downloading healthy files or clearing the display failure', async t => {
  const f = await fixture(t);
  const healthy = await f.result((await f.start('files', ['11'])).id);
  await assert.rejects(f.command('retry-repair', { selection: {
    id: healthy.id, version: healthy.version, revision: healthy.revision, ids: ['11'], all: false
  } }), { code: 'NO_REPAIR_WORK' });
  f.library.write(db => db.exec("INSERT INTO maintenance_cover_failures(work_id) VALUES ('11'),('12')"));
  const scan = await f.result((await f.start('files', ['11', '12'])).id);
  assert.ok(scan.items.every(item => item.fileStatus === 'complete' && !item.repairable));
  const selection = { id: scan.id, version: scan.version, revision: scan.revision, stage: 'cover' };
  for (const [ids, all, expected] of [[['11', '12'], false, ['11', '12']], [[], true, ['11', '12']], [['12'], true, ['11']]]) {
    const receipt = await f.command('retry-repair', { selection: { ...selection, ids, all } });
    const result = await f.result(receipt.id);
    assert.deepEqual(result.items.map(item => item.workId), expected);
    assert.equal(result.items[0].verified, 1);
    assert.ok(result.items.every(item => item.fileStatus === 'complete' && !item.queued));
  }
  assert.equal((await f.query('check-history')).problems.cover, 2);
  assert.equal((await f.query('download-page', { page: 1, tab: 'all' })).total, 0);
  fs.renameSync(f.file, f.file + '.saved');
  const retry = await f.result((await f.command('retry-repair', { selection: { ...selection, ids: ['11'], all: false } })).id);
  assert.ok(retry.items[0].issues.some(item => item.code === 'NAS_FILE_MISSING'));
  assert.equal(retry.items[0].jobs[0].scope, 'media');
});

test('repair confirmation uses the exact checked page and checks the disk once more before enqueue', async (t) => {
  const f = await fixture(t);
  fs.renameSync(f.file, f.file + '.saved');
  const run = await f.result((await f.start('files', ['11'])).id);
  const selection = { id: run.id, version: run.version, revision: run.revision, ids: ['11'], all: false };
  await assert.rejects(f.command('retry-repair', { selection: { ...selection, ids: ['12'] } }));
  await assert.rejects(f.command('retry-repair', { selection: { ...selection, version: run.version - 1 } }));
  fs.renameSync(f.file + '.saved', f.file);
  const op = randomUUID();
  const receipt = await f.command('retry-repair', { selection }, op);
  assert.deepEqual(await f.command('retry-repair', { selection }, op), receipt);
  const results = await f.result(receipt.id);
  assert.equal(results.items[0].queued, false);
  assert.equal((await f.query('download-page', { page: 1, tab: 'all' })).total, 0);
});
test('storage refresh counts actual archived and staged bytes separately and preserves completed history', async (t) => {
  const f = await fixture(t,{},true);
  const run = await f.result((await f.command('start-check', { kind: 'storage' })).id);
  assert.equal(run.state, 'complete');
  assert.equal(run.totals.archiveBytes, 4);
  assert.equal(run.totals.works, 2);
  assert.equal(run.totals.memberships, 2);
  assert.ok(run.totals.stagingBytes >= 0);
  assert.ok((await f.query('check-history')).items.some((r) => r.id === run.id));
});
test('rate limit stops at the item boundary and resume never replays already committed observations', async (t) => {
  const f = await fixture(t);
  f.observed.set('11', 'available');
  f.observed.set('12', Object.assign(Error('busy'), { code: 'SOURCE_RATE_LIMITED' }));
  const run = await f.result((await f.start('source', ['11', '12'])).id);
  assert.equal(run.state, 'paused');
  assert.equal((await f.query('work-detail',{id:'12'})).sourceAttempt.code,'SOURCE_RATE_LIMITED');
  f.observed.set('12', 'available');
  await f.command('control-check', { id: run.id, action: 'resume' });
  const done = await f.result(run.id);
  assert.equal(done.state, 'complete');
  assert.equal(done.processed, 2);
});
test('manual status and cover reports stay per-work and stale manual confirmation cannot change source', async (t) => {
  const f = await fixture(t);
  f.library.write((db) =>
    db.exec(
      "UPDATE works SET body=json_set(body,'$.coverUrls',json('[\"https://p3.douyinpic.com/fixture/cover\"]')) WHERE id='11'"
    )
  );
  const identity = (await f.query('work-detail', { id: '11' })).mediaCover;
  const { revision } = await f.query('list-works', { source: 'all' });
  await assert.rejects(f.command('mark-source-unavailable', { workId: '11', revision: revision - 1 }));
  await f.command('mark-source-unavailable', { workId: '11', revision });
  fs.renameSync(f.file, f.file + '.saved');
  await f.command('cover-display', { workId: '11', failed: true, identity });
  assert.ok(
    (await f.query('work-diagnostic', { workId: '11' })).stages.some((i) => i.code === 'COVER_DISPLAY_FAILED')
  );
  const page = await f.result((await f.start('files', ['11'])).id);
  assert.equal(page.items[0].repairable, false);
  assert.equal(page.items[0].fileStatus, 'pending');
  assert.ok(page.items[0].issues.some((i) => i.stage === 'cover'));
  const fresh = (await f.query('list-works', { source: 'all' })).items.find((w) => w.id === '11');
  assert.equal(fresh.coverFailed, true);
  await assert.rejects(
    f.command('cover-display', {
      workId: '11',
      failed: false,
      identity: { ...identity, version: 'obsolete' }
    })
  );
  f.library.write((db) =>
    db
      .prepare("UPDATE works SET body=json_set(body,'$.coverUrls',json(?)) WHERE id='11'")
      .run(JSON.stringify(['https://p3.douyinpic.com/fixture/replaced']))
  );
  const replacement = (await f.query('work-detail', { id: '11' })).mediaCover;
  assert.notEqual(replacement.version, identity.version);
  await f.command('cover-display', { workId: '11', failed: true, identity: replacement });
  await assert.rejects(f.command('cover-display', { workId: '11', failed: false, identity }));
  await f.command('cover-display', { workId: '11', failed: false, identity: replacement });
  assert.ok(!(await f.query('work-diagnostic', { workId: '11' })).stages.some((i) => i.stage === 'cover'));
});
test('audio-only removal preview never selects registered video and cannot confirm an empty audio scope', async (t) => {
  const f = await fixture(t),
    view = await f.query('list-works', { source: 'media' });
  const selection = { source: 'media', scope: view.scope, revision: view.revision, all: false, ids: ['11'] };
  const preview = await f.command('preview-removal', { scope: 'files', asset: 'audio', selection });
  assert.equal(preview.files, 0);
  await assert.rejects(f.command('confirm-removal', { token: preview.token }));
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'test');
});
test('download selection validation drops jobs outside the requested tab', async (t) => {
  const f = await fixture(t);
  const value = await f.query('validate-downloads', { tab: 'failed', ids: ['11', '12'] });
  assert.deepEqual(value.ids, []);
  assert.equal(value.invalid, 2);
});
test('stopping a multi-category cache cleanup preserves unprocessed cache objects', async (t) => {
  const { ServerMediaCache } = await import('../../electron/server-media-cache.mjs');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-maint-cache-')),
    cache = new ServerMediaCache(profile);
  t.after(() => {
    cache.db.close();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  for (const scope of ['audio', 'cover'])
    for (let n = 0; n < 4; n++)
      cache.db
        .prepare('INSERT INTO objects VALUES(?,?,?,?,?,?,?)')
        .run(scope + n, scope, 'test', 'test', 1, n, Buffer.from('x'));
  const cleaning = cache.clearCancellable(['audio', 'cover']);
  cache.stopClear();
  await cleaning;
  assert.ok(cache.summary().used.cover > 0);
  assert.equal(cache.summary().cleaning, false);
  await cache.clearCancellable(['audio', 'cover']);
  assert.equal(cache.summary().used.cover + cache.summary().used.audio, 0);
});
test('selected repair uses the NAS queue, replaces only missing bytes and retains the final job result', async (t) => {
  const f = await fixture(t);
  const work = {
    id: '77',
    name: 'album',
    type: 'images',
    author: { nickname: 'test' },
    images: [0, 1].map((index) => ({ index, urls: ['https://p3.douyinpic.com/test-' + index] }))
  };
  f.library.write((db) =>
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(work.id, work.name, JSON.stringify(work))
  );
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  await f.downloads.run();
  const stored = f.downloads.store.resources('77'),
    asset = (n) =>
      path.join(f.downloads.layout.media, stored.find((a) => a.key === 'image-' + n).relative_path);
  const keep = fs.statSync(asset(0), { bigint: true }).ino;
  fs.renameSync(asset(1), asset(1) + '.outside');
  const metadata = path.join(
    f.downloads.layout.media,
    stored.find((a) => a.key === 'metadata').relative_path
  );
  fs.renameSync(metadata, metadata + '.outside');
  await f.command('control-download', { action: 'pause', ids: null });
  const scan = await f.result((await f.start('files', ['77'])).id),
    selection = { id: scan.id, revision: scan.revision, version: scan.version, ids: ['77'], all: false };
  assert.equal(
    (await f.query('list-works', { source: 'media' })).items.find((w) => w.id === '77').downloaded,
    false
  );
  assert.equal((await f.query('preview-download', { workIds: ['77'] })).partial, 1);
  const receipt = await f.command('retry-repair', { selection });
  const queued = (await f.result(receipt.id)).items[0];
  assert.equal(queued.queued, true);
  assert.equal(queued.registration, 'pending');
  assert.equal(fs.existsSync(metadata), false);
  await f.command('control-download', { action: 'resume', ids: null });
  await f.downloads.run();
  const complete = await f.result(receipt.id);
  assert.equal(complete.items[0].downloadState, 'complete');
  assert.equal(complete.items[0].fileStatus, 'complete');
  assert.equal(complete.items[0].registration, 'complete');
  assert.equal(JSON.parse(fs.readFileSync(metadata)).workId, '77');
  assert.equal(
    (await f.query('list-works', { source: 'media' })).items.find((w) => w.id === '77').downloaded,
    true
  );
  assert.equal(fs.statSync(asset(0), { bigint: true }).ino, keep);
  assert.deepEqual(fs.readFileSync(asset(1)), fs.readFileSync(asset(1) + '.outside'));
});
test('resume archive reconciles pending work only and reports a missing registered file', async (t) => {
  const f = await fixture(t);
  fs.renameSync(f.file, f.file + '.saved');
  f.library.write((db) =>
    db.exec(
      "INSERT INTO archive_state(work_id,revision) VALUES('11',2) ON CONFLICT(work_id) DO UPDATE SET revision=revision+1"
    )
  );
  const history = await f.query('check-history');
  assert.equal(history.pendingArchive, 1);
  const run = await f.result(
    (await f.command('start-check', { kind: 'reconcile', revision: history.revision })).id
  );
  assert.equal(run.items.length, 1);
  assert.equal(run.items[0].fileStatus, 'failed');
  assert.equal(run.items[0].issues[0].stage, 'registration');
  assert.equal((await f.query('check-history')).pendingArchive, 1);
});
test('replayed stop receipt cannot interrupt resumed source work; late source results after stop do not publish', async (t) => {
  const f = await fixture(t);
  let resolve, entered;
  const wait = new Promise((r) => (entered = r));
  f.observed.set('11', async () => {
    entered();
    return new Promise((r) => {
      resolve = r;
    });
  });
  const id = (await f.start('source', ['11'])).id;
  await wait;
  const op = randomUUID();
  await f.command('control-check', { id, action: 'stop' }, op);
  assert.equal((await f.result(id)).state, 'paused');
  let resume, notifyReady;
  const restarted = new Promise((r) => (notifyReady = r));
  f.observed.set('11', async (signal) => {
    notifyReady();
    await new Promise((r) => (resume = r));
    signal.throwIfAborted();
    return { id: '11', remoteState: 'available' };
  });
  await f.command('control-check', { id, action: 'resume' });
  resolve({ id: '11', remoteState: 'unavailable' });
  await Promise.race([restarted, delay(2000)]);
  assert.ok(resume, 'resumed source check must start');
  await f.command('control-check', { id, action: 'stop' }, op);
  resume();
  assert.equal((await f.result(id)).state, 'complete');
  assert.equal((await f.query('work-detail', { id: '11' })).remoteState, 'available');
});
test('missing archive directory requires mount review; prevents repair admission', async (t) => {
  const f = await fixture(t);
  fs.renameSync(path.dirname(f.file), path.dirname(f.file) + '.renamed');
  const scan = await f.result((await f.start('files', ['11'])).id);
  assert.equal(scan.items[0].fileStatus, 'blocked');
  assert.equal(scan.items[0].repairable, false);
});
test('dismissing removal preview invalidates its token and preserves the record', async (t) => {
  const f = await fixture(t),
    view = await f.query('list-works', { source: 'all' });
  const selection = { source: 'all', scope: view.scope, revision: view.revision, all: false, ids: ['11'] };
  const { token } = await f.command('preview-removal', { scope: 'records', selection });
  const operation = randomUUID();
  const discard = () => f.command('control-removal', { token, action: 'discard' }, operation);
  const receipt = await discard();
  assert.deepEqual(await discard(), receipt);
  assert.equal(f.library.read(db => db.prepare('SELECT count(*) n FROM removal_items WHERE token=?').get(token).n), 0);
  assert.equal((await f.query('removal-status', { token })).state, 'discarded');
  await assert.rejects(f.command('confirm-removal', { token }));
  assert.equal((await f.query('list-works', { source: 'total' })).total, 2);
});
test('a later manual decision survives an older in-flight platform observation', async (t) => {
  const f = await fixture(t);
  let notify, finish;
  const started = new Promise((r) => (notify = r));
  f.observed.set('11', () => {
    notify();
    return new Promise((r) => (finish = r));
  });
  const run = await f.start('source', ['11']);
  await started;
  const { revision } = await f.query('list-works', { source: 'all' });
  await f.command('mark-source-unavailable', { revision, workId: '11' });
  finish({ id: '11', remoteState: 'available' });
  const page = await f.result(run.id);
  assert.equal(page.items[0].issues[0].code, 'SOURCE_CHANGED');
  assert.equal((await f.query('work-detail', { id: '11' })).sourceStatus.method, 'manual');
});
test('resuming a sparse maintenance run preserves committed rows and visits pending ordinals in order', async t => {
  const f = await fixture(t);
  const run = randomUUID();
  const seen = [];
  const pending = [];
  f.library.write(db => {
    db.prepare(`INSERT INTO maintenance_runs(id,account,kind,state,created)
      VALUES (?,'family','source','paused',?)`).run(run, Date.now());
    const addWork = db.prepare("INSERT INTO works VALUES(?,'test','{}')");
    const addItem = db.prepare('INSERT INTO maintenance_items(run,ordinal,work_id,result) VALUES(?,?,?,?)');
    for (let i = 0; i < 145; i++) {
      const id = String(3000 - i);
      addWork.run(id);
      const saved = i % 3 === 0;
      addItem.run(run, i, id, saved ? JSON.stringify({ workId:id, sourceStatus:'unknown', issues:[] }) : null);
      if (!saved) pending.push(id);
      f.observed.set(id, () => {
        seen.push(id);
        return { id, remoteState:'available' };
      });
    }
  });
  await f.restart();
  await f.command('control-check', { id: run, action: 'resume' });
  const done = await f.result(run, 400);
  assert.equal(done.state, 'complete');
  assert.equal(done.processed, 145);
  assert.equal(done.items[0].sourceStatus, 'unknown');
  assert.deepEqual(seen, pending);
});

test('maintenance reuses only the same report version and checks live counts and ownership on every request', async t => {
  const f = await fixture(t);
  const scan = await f.result((await f.start('files', ['11','12'])).id);
  const owner = {who:{accountId:'family'}};
  const {queries} = createMaintenance({library:f.library, downloads:f.downloads});
  let totals = 0, stages = 0;
  function query(kind, payload, who = owner) {
    return f.library.read(db => queries[kind]({
      prepare(sql) {
        if (sql.includes('count(result)')) totals++;
        if (sql.includes('count(DISTINCT i.work_id)')) stages++;
        return db.prepare(sql);
      }
    }, payload, who));
  }
  const first = query('check-page', {id:scan.id});
  first.stageCounts.files = 99;
  f.library.write(db => db.exec("INSERT INTO work_tags VALUES('11','new-tag')"));
  assert.equal(query('check-history', {}).items[0].processed, 2);
  const again = query('check-page', {id:scan.id,stage:'cover'});
  assert.notEqual(again.revision, first.revision);
  assert.deepEqual(again.stageCounts, scan.stageCounts);
  assert.equal(again.count, 0);
  assert.deepEqual([totals, stages], [1,1]);
  assert.throws(() => query('check-page', {id:scan.id}, {who:{accountId:'other'}}), {code:'CHECK_UNKNOWN'});
  f.library.write(db => {
    db.prepare("UPDATE maintenance_items SET result=json_set(result,'$.issues',json(?)) WHERE run=? AND work_id='11'")
      .run(JSON.stringify([{stage:'cover'}]), scan.id);
    db.prepare('UPDATE maintenance_runs SET version=version+1 WHERE id=?').run(scan.id);
  });
  assert.throws(() => query('check-page', {id:scan.id,version:first.version}), {code:'CHECK_CHANGED'});
  const changed = query('check-page', {id:scan.id,stage:'cover'});
  assert.equal(changed.count, 1);
  assert.equal(changed.stageCounts.cover, 1);
  assert.deepEqual([totals, stages], [2,2]);
});

test('saved check pages and cross-page exceptions survive a new service boot; stale versions are rejected', async (t) => {
  const f = await fixture(t),
    ids = Array.from({ length: 55 }, (_, i) => String(100 + i));
  f.library.write((db) => {
    const insert = db.prepare("INSERT INTO works VALUES(?,'test','{}')");
    for (const id of ids) insert.run(id);
  });
  const run = await f.start('files', ids),
    first = await f.result(run.id);
  assert.equal(first.count, 55);
  assert.equal(first.items.length, 50);
  await f.restart();
  const second = await f.query('check-page', { id: run.id, page: 2, version: first.version });
  assert.equal(second.items.length, 5);
  const selection = {
    id: run.id,
    revision: second.revision,
    version: second.version,
    all: true,
    ids: [first.items[0].workId, second.items[0].workId]
  };
  assert.equal((await f.query('validate-check-selection', selection)).count, 53);
  await assert.rejects(f.query('check-page', { id: run.id, page: 3 }));
  await f.command('set-tags', { id: '100', tags: ['test'] });
  await assert.rejects(f.query('validate-check-selection', selection));
});

test('cancelled storage scan retains its state across reboot and recounts exact bytes on resume', async (t) => {
  const f = await fixture(t);
  const directory = path.join(f.downloads.layout.media, 'synthetic-size');
  fs.mkdirSync(directory);
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(directory, String(i)), '1234');
  const { id } = await f.command('start-check', { kind: 'storage' });
  await f.command('control-check', { id, action: 'stop' });
  await f.restart();
  assert.equal((await f.result(id)).state, 'paused');
  await f.command('control-check', { id, action: 'resume' });
  const done = await f.result(id);
  assert.equal(done.state, 'complete');
  assert.equal(done.totals.archiveBytes, 2404);
});

test('whole-library maintenance includes retained media after record removal and excludes removed records without files', async (t) => {
  const f = await fixture(t);
  for (const id of ['11', '12']) {
    const view = await f.query('list-works', { source: 'all' });
    const { token } = await f.command('preview-removal', {
      scope: 'records',
      selection: { source: 'all', scope: view.scope, revision: view.revision, all: false, ids: [id] }
    });
    await f.command('confirm-removal', { token });
  }
  const view = await f.query('list-works', { source: 'maintenance' });
  assert.deepEqual(view.ids, ['11']);
  const receipt = await f.command('start-check', {
    kind: 'files',
    selection: {
      source: 'maintenance',
      scope: view.scope,
      revision: view.revision,
      all: true,
      ids: [],
      confirmedCount: 1
    }
  });
  assert.equal((await f.result(receipt.id)).items[0].workId, '11');
});

function addAlbum(f, id = '77') {
  const work = {
    id,
    name: 'album',
    type: 'images',
    author: { nickname: 'test' },
    images: [{ index: 0, urls: ['https://p3.douyinpic.com/picture-' + id] }],
    music: { id: '100' }
  };
  f.library.write((db) => {
    db.prepare('INSERT INTO works VALUES(?,?,?)').run(id, work.name, JSON.stringify(work));
    db.prepare('INSERT INTO source_audio_hints(work_id,body) VALUES(?,?)').run(
      id,
      JSON.stringify({
        workId: id,
        music: work.music,
        sources: [{ kind: 'music', urls: ['https://p3.douyinpic.com/sound-' + id] }]
      })
    );
  });
}
async function repairWork(f, id) {
  const scan = await f.result((await f.start('files', [id])).id);
  return f.command('retry-repair', {
    selection: { id: scan.id, revision: scan.revision, version: scan.version, all: false, ids: [id] }
  });
}
test('maintenance retries the failed audio scope and preserves individual outcomes for a multi-scope repair', async (t) => {
  const f = await fixture(t, { fetchAsset: async () => new Response(null, { status: 503 }) });
  addAlbum(f);
  await f.command('enqueue-download', { workIds: ['77'], selection: 'audio' });
  await f.downloads.run();
  await f.command('control-download', { action: 'pause', ids: null });
  const single = await f.result((await repairWork(f, '77')).id);
  assert.deepEqual(single.items[0].jobs, [{ id: 'audio:77', scope: 'audio', state: 'queued' }]);
  assert.deepEqual(
    (await f.query('download-page', { tab: 'all' })).jobs.map((j) => j.id),
    ['audio:77']
  );
  await f.command('control-download', { action: 'resume', ids: null });
  await f.downloads.run();
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  await f.downloads.run();
  await f.command('control-download', { action: 'pause', ids: null });
  const multi = await f.result((await repairWork(f, '77')).id);
  assert.deepEqual(multi.items[0].jobs.map((j) => j.id).sort(), ['77', 'audio:77']);
  assert.equal(multi.pendingJobs, 2);
  await f.command('control-download', { action: 'cancel', ids: ['audio:77'] });
  await f.downloads.run();
  const partial = await f.result(multi.id);
  assert.equal(partial.pendingJobs, 1);
  assert.equal(partial.items[0].jobs.find((j) => j.id === 'audio:77').state, 'cancelled');
  await f.command('control-download', { action: 'resume', ids: null });
  await f.downloads.run();
  const end = await f.result(multi.id);
  assert.equal(end.pendingJobs, 0);
  assert.equal(end.items[0].fileStatus, 'failed');
  const exported = await f.query('work-diagnostic', { workId: '77' });
  assert.deepEqual(exported.checks.find((r) => r.kind === 'repair').jobs, end.items[0].jobs);
});
test('repair retries cancelled staging cleanup, retains foreign files, and never restarts the download', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let requests = 0;
  const f = await fixture(t, { fetchAsset: async () => {
    requests++;
    entered.resolve();
    await release.promise;
    return new Response(null, { status: 503 });
  } });
  addAlbum(f);
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  const running = f.downloads.run();
  await entered.promise;
  const stage = f.downloads.store.fileCommits('77')[0];
  const foreign = path.join(f.downloads.layout.staging, 'commits', stage.id, 'external.txt');
  fs.writeFileSync(foreign, 'keep');
  try {
    await f.command('control-download', { action: 'cancel', ids: ['77'] });
  } finally {
    release.resolve();
  }
  await running;
  const first = await f.result((await repairWork(f, '77')).id);
  const cleanup = first.items[0].issues.find(i => i.code === 'NAS_CLEANUP_PENDING');
  assert.equal(cleanup.cleanupStep,'unowned');
  assert.match(cleanup.reason,/未确认归属/);
  const report = await f.query('work-diagnostic',{workId:'77'});
  assert.equal(report.stages.find(i=>i.stage==='cleanup').cleanupStep,'unowned');
  assert.equal(report.checks.find(c=>c.kind==='repair').issues.find(i=>i.stage==='cleanup').cleanupStep,'unowned');
  assert.doesNotMatch(JSON.stringify(report),/external\.txt|\.cangxia-staging|private-token/);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'keep');
  fs.renameSync(foreign, path.join(f.downloads.layout.media, 'saved-external.txt'));
  const second = await f.result((await repairWork(f, '77')).id);
  assert.deepEqual(second.items[0].issues, []);
  assert.equal(second.items[0].queued, false);
  assert.equal(requests, 1);
  assert.equal(f.library.read(db => db.prepare("SELECT state FROM download_jobs WHERE id='77'").get().state), 'cancelled');
});

test('a failed media task uses a newly discovered missing cover and keeps the verified video', async t => {
  const video = fs.readFileSync(new URL('./fixtures/media-preview.mp4', import.meta.url));
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  const requests = [];
  const f = await fixture(t, { fetchAsset: async url => {
    requests.push(url);
    const isVideo = url.endsWith('/video');
    return new Response(isVideo ? video : image, {headers:{'Content-Type':isVideo ? 'video/mp4':'image/png'}});
  } });
  const id = '77', videoURL = 'https://v3.douyinvod.com/video', coverURL = 'https://p3.douyinpic.com/cover';
  f.library.write(db => db.prepare('INSERT INTO works VALUES(?,?,?)').run(id, '样本',
    JSON.stringify({id,name:'样本',type:'video',remoteState:'available',videoUrls:[videoURL],coverUrls:[]})));
  await f.command('enqueue-download',{workIds:[id],selection:'missing'});
  await f.downloads.run();
  const file = key => path.join(f.downloads.layout.media, f.downloads.store.resources(id).find(r => r.key === key).relative_path);
  const before = fs.statSync(file('video'),{bigint:true});
  f.library.write(db => db.prepare("UPDATE works SET body=json_set(body,'$.coverUrls',json(?)) WHERE id=?").run(JSON.stringify([coverURL]),id));
  const scan = await f.result((await f.start('files',[id])).id);
  assert.equal(scan.items[0].verified, 1);
  assert.ok(scan.items[0].issues.some(i => i.stage === 'download'));
  assert.ok(scan.items[0].issues.some(i => i.code === 'NAS_FILE_MISSING' && i.key === 'cover'));
  const repair = await f.command('retry-repair',{selection:{id:scan.id,version:scan.version,revision:scan.revision,stage:'files',ids:[id],all:false}});
  await f.result(repair.id);
  await f.downloads.run();
  const end = await f.result(repair.id);
  assert.equal(end.items[0].fileStatus,'complete');
  assert.deepEqual(end.items[0].issues,[]);
  assert.deepEqual(requests,[videoURL,coverURL]);
  assert.deepEqual(fs.readFileSync(file('cover')),image);
  assert.equal(fs.statSync(file('video'),{bigint:true}).ino,before.ino);
});
test('one selected work retries failed media before completing its pending archive registration', async t => {
  let failing = true;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const f = await fixture(t, { fetchAsset: async () => failing
    ? new Response(null, { status: 503 })
    : new Response(png, { headers: { 'Content-Type': 'image/png' } }) });
  addAlbum(f);
  f.library.write(db => db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='77'"));
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  await f.downloads.run();
  f.library.write(db => db.exec("INSERT INTO archive_state(work_id,revision,error) VALUES('77',1,'pending') ON CONFLICT(work_id) DO UPDATE SET revision=revision+1,error='pending'"));
  const scan = await f.result((await f.start('files', ['77'])).id);
  assert.equal(scan.items[0].verified, 0);
  assert.deepEqual(scan.items[0].issues.map(i => i.stage).sort(), ['download','registration']);
  const history = await f.query('check-history');
  const organized = await f.result((await f.command('start-check', { kind: 'reconcile', revision: history.revision })).id);
  assert.deepEqual(organized.items[0].issues.map(i => i.stage).sort(), ['download','registration']);
  failing = false;
  const run = await f.command('retry-repair', { selection: { id:scan.id, version:scan.version, revision:scan.revision,
    all:false, ids:['77'], stage:'registration' } });
  await f.result(run.id);
  await f.downloads.run();
  const end = await f.result(run.id);
  assert.equal(end.items[0].fileStatus, 'complete');
  assert.equal(end.items[0].registration, 'complete');
  assert.deepEqual(end.items[0].issues, []);
  assert.ok(end.items[0].verified >= 2);
  assert.equal(end.items[0].observedAt,undefined);
  assert.equal(end.items[0].atCheck,undefined);
  const observed=await f.query('check-history-page',{id:run.id,stage:'registration'});
  assert.equal(observed.view,'history');
  assert.equal(observed.count,1);
  assert.equal(observed.items[0].evidence,'observed');
  assert.ok(Date.parse(observed.items[0].observedAt)>0);
  assert.equal(observed.items[0].verified,0);
  assert.deepEqual(observed.items[0].issues.map(i=>i.stage).sort(),['download','registration']);
  assert.equal(observed.items[0].followUp.fileStatus,'complete');
  assert.equal(observed.items[0].followUp.registration,'complete');
  assert.equal(observed.items[0].followUp.verified,end.items[0].verified);
  assert.equal((await f.query('check-page',{id:run.id,stage:'registration'})).count,0);
  assert.equal(observed.stageCounts.registration,1);
  assert.equal(end.stageCounts.registration,undefined);
  assert.equal((await f.query('check-history-page',{id:run.id,fileStatus:'pending'})).count,1);
  assert.equal((await f.query('check-history-page',{id:run.id,fileStatus:'complete'})).count,0);
  assert.equal((await f.query('check-history-page',{id:scan.id})).items[0].evidence,'observed');
  assert.equal((await f.query('check-history')).pendingArchive, 0);
  await f.restart();
  assert.deepEqual((await f.query('check-history-page',{id:run.id})).items,observed.items);
  assert.deepEqual((await f.query('check-page',{id:run.id})).items,end.items);
});

test('selected registration-only repair reconciles metadata without admitting a download', async (t) => {
  let requests = 0;
  const f = await fixture(t, {
    fetchAsset: async () => {
      requests++;
      throw Error('unexpected transfer');
    }
  });
  f.library.write((db) =>
    db.exec(
      "INSERT INTO archive_state(work_id,revision,error) VALUES('11',3,'interrupted') ON CONFLICT(work_id) DO UPDATE SET revision=revision+1,error='interrupted'"
    )
  );
  const run = await f.result((await repairWork(f, '11')).id);
  assert.equal(run.items[0].registration, 'complete');
  assert.equal(run.items[0].fileStatus, 'complete');
  assert.equal((await f.query('check-history')).pendingArchive, 0);
  assert.equal((await f.query('download-page', { tab: 'all' })).total, 0);
  assert.equal(requests, 0);
});
test('recovered source is visible to the worker and only its individual task can be retried',async t=>{
  const f=await fixture(t);
  addAlbum(f);
  const workId='77';
  await f.command('control-download',{action:'pause',ids:null});
  await f.command('enqueue-download',{workIds:[workId],selection:'missing'});
  const check=async state=>{
    f.observed.set(workId,state);
    return f.result((await f.start('source',[workId])).id);
  };
  const page=async()=>f.query('check-current',{stage:'download'});
  const withdrawn=async()=>(await f.query('download-page',{tab:'unavailable'})).jobs;
  await check('unavailable');
  assert.deepEqual((await page()).items,[]);
  assert.equal((await withdrawn())[0].retryVersion,undefined);
  await check('available');
  const report=await f.result((await f.start('files',[workId])).id);
  const current=await page();
  const counts=await f.query('check-history');
  const diagnostic=await f.query('work-diagnostic',{workId});
  assert.ok(report.items[0].issues.some(i=>i.code==='NAS_DOWNLOAD_FAILED'));
  assert.deepEqual(current.items.map(i=>i.workId),[workId]);
  assert.equal(counts.problems.download,1);
  assert.equal(current.stageCounts.download,1);
  assert.match(diagnostic.stages.find(i=>i.code==='NAS_DOWNLOAD_FAILED').retryWhen,/单独重试/);
  assert.equal((await f.query('download-page',{tab:'failed'})).total,0);
  assert.equal((await f.command('control-download',{action:'retry',ids:null})).queued,0);
  const [job]=await withdrawn();
  assert.equal(job.downloadState,'unavailable');
  assert.match(job.retryVersion,/^[a-f0-9]{64}$/);
  const retry={action:'retry',state:'unavailable',ids:[workId],retryVersion:job.retryVersion};
  assert.equal((await f.command('control-download',{action:'retry',state:'failed',ids:[workId]})).queued,0);
  await assert.rejects(f.command('control-download',{action:'retry',state:'unavailable',ids:[workId]}));
  await assert.rejects(f.command('control-download',{...retry,ids:null}));
  await assert.rejects(f.command('control-download',{...retry,ids:[workId,'11']}));
  await check('unavailable');
  await assert.rejects(f.command('control-download',retry));
  await check('available');
  const [again]=await withdrawn();
  assert.notEqual(again.retryVersion,job.retryVersion);
  await assert.rejects(f.command('control-download',retry));
  const original=f.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE id='77'").get().body);
  const edit=body=>f.library.write(db=>db.prepare("UPDATE download_manifests SET body=? WHERE id='77'").run(body));
  for(const patch of [{manualHold:true},{finalizationPending:true},{instanceId:randomUUID()},{title:'later'}]){
    edit(JSON.stringify({...JSON.parse(original),...patch}));
    if(patch.manualHold || patch.finalizationPending)assert.equal((await withdrawn())[0].retryVersion,undefined);
    await assert.rejects(f.command('control-download',{...retry,retryVersion:again.retryVersion}));
  }
  edit(original);
  const op=randomUUID(),approved={...retry,retryVersion:again.retryVersion};
  const receipt=await f.command('control-download',approved,op);
  assert.equal(receipt.queued,1);
  assert.deepEqual(await f.command('control-download',approved,op),receipt);
  assert.deepEqual(await withdrawn(),[]);
  assert.equal((await page()).count,0);
  assert.equal((await f.query('check-history')).problems.download,undefined);
  const history=await f.query('check-history-page',{id:report.id});
  assert.ok(history.items[0].issues.some(i=>i.code==='NAS_DOWNLOAD_FAILED'));
  assert.equal((await f.query('download-page',{tab:'active'})).jobs[0].id,workId);
  assert.equal(f.downloads.store.resources(workId).length,0);
});

test('confirmed unavailability fences active I/O and paused work; later verified availability allows exact-job retry', async (t) => {
  const transfers = [],
    inFlight = Promise.withResolvers(),
    release = Promise.withResolvers();
  const f = await fixture(t, {
    fetchAsset: async (url) => {
      transfers.push(url);
      inFlight.resolve();
      await release.promise;
      return new Response(null, { status: 503 });
    }
  });
  addAlbum(f);
  addAlbum(f, '78');
  addAlbum(f, '79');
  await f.command('control-download', { action: 'pause', ids: null });
  await f.command('enqueue-download', { workIds: ['77', '78', '79'], selection: 'missing' });
  await f.command('control-download', { action: 'pause', ids: ['79'] });
  await f.command('set-tags', { id: '78', tags: ['test'] });
  f.observed.set('79', 'unavailable');
  await f.result((await f.start('source', ['79'])).id);
  await f.command('control-download', { action: 'resume', ids: null });
  await inFlight.promise;
  const view = await f.query('list-works', { source: 'all' });
  await f.command('mark-source-unavailable', { workId: '77', revision: view.revision });
  const before = await f.query('download-page', { tab: 'all' });
  release.resolve();
  await f.downloads.run();
  assert.equal(before.jobs.find((j) => j.id === '77').downloadState, 'unavailable');
  assert.ok(!transfers.some((url) => url.endsWith('-79')));
  assert.equal(f.downloads.store.resources('77').length, 0);
  assert.equal(
    (await f.query('download-page', { tab: 'all' })).jobs.find((j) => j.id === '78').downloadState,
    'failed'
  );
  assert.equal((await f.command('control-download', { action: 'retry', ids: ['77', '79'] })).queued, 0);
  f.observed.set('77', 'available');
  await f.result((await f.start('source', ['77'])).id);
  const failedRows = (await f.query('download-page', { tab: 'failed' })).jobs;
  assert.deepEqual(
    failedRows.map((j) => j.id),
    ['78']
  );
  assert.equal(
    (await f.command('control-download', { action: 'retry', ids: null })).queued,
    failedRows.length
  );
  await f.downloads.run();
  assert.equal(
    (await f.query('download-page', { tab: 'unavailable' })).jobs.some((j) => j.id === '77'),
    true
  );
  assert.equal((await f.command('control-download', { action: 'retry', ids: ['77', '79'] })).queued, 1);
});

test('interrupted download registration is retried without fetching the primary resource again', async (t) => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'base64'
  );
  let fail = true,
    transfers = 0;
  const f = await fixture(t, {
    fileHook(name, info) {
      if (fail && name === 'beforeFileWrite' && info.kind === 'metadata')
        throw Object.assign(Error('storage'), { code: 'EIO' });
    },
    fetchAsset: async () => {
      transfers++;
      return new Response(png, {
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(png.length) }
      });
    }
  });
  addAlbum(f);
  await f.command('enqueue-download', { selection: 'missing', workIds: ['77'] });
  await f.downloads.run();
  assert.equal(
    (await f.query('download-page', { tab: 'all' })).jobs[0].downloadState,
    'finalization-pending'
  );
  const bytes = f.downloads.store.resources('77').find((i) => i.key === 'image-0'),
    count = transfers;
  fail = false;
  const { id } = await repairWork(f, '77');
  await f.result(id);
  await f.downloads.run();
  assert.equal((await f.result(id)).items[0].fileStatus, 'complete');
  assert.equal(transfers, count);
  assert.equal(f.downloads.store.resources('77').find((i) => i.key === 'image-0').revision, bytes.revision);
});
test('a fresh source observation at file placement blocks registration and other paused scopes of the same work', async (t) => {
  const { saveWorks } = await import('../../server/read-store.mjs');
  let f,
    marked = false;
  f = await fixture(t, {
    fileHook(name, info) {
      if (marked || name !== 'afterFilePlacement' || info.workId !== '77') return;
      marked = true;
      try {
        f.library.write((db) =>
          saveWorks(db, {
            works: [
              {
                id: '77',
                name: 'album',
                type: 'images',
                images: [],
                coverUrls: [],
                coverVariants: [],
                videoUrls: [],
                observedFields: [],
                remoteState: 'unavailable',
                sourceStatus: { state: 'unavailable', method: 'platform' }
              }
            ],
            aux: { creatorProfiles: [], audioSourceHints: [] }
          })
        );
      } catch (e) {
        t.diagnostic(e.stack);
        throw e;
      }
    }
  });
  addAlbum(f);
  await f.command('control-download', { action: 'pause', ids: null });
  await f.command('enqueue-download', { selection: 'audio', workIds: ['77'] });
  await f.command('control-download', { action: 'pause', ids: ['audio:77'] });
  // An individual job may stay paused even when the global worker is enabled.
  f.library.write((db) => db.exec('UPDATE download_options SET paused=0'));
  await f.command('enqueue-download', { selection: 'missing', workIds: ['77'] });
  await f.downloads.run();
  assert.ok(marked);
  assert.equal((await f.query('work-detail', { id: '77' })).remoteState, 'unavailable');
  assert.equal(f.downloads.store.resources('77').length, 0);
  assert.deepEqual(
    (await f.query('download-page', { tab: 'all' })).jobs.map((j) => j.downloadState),
    ['unavailable', 'unavailable']
  );
  f.observed.set('77', 'available');
  await f.result((await f.start('source', ['77'])).id);
  await f.command('control-download', { action: 'retry', ids: ['77'] });
  await f.downloads.run();
  assert.equal(f.downloads.store.resources('77').filter((i) => i.key === 'image-0').length, 1);
  assert.equal(
    (await f.query('download-page', { tab: 'all' })).jobs.find((j) => j.id === 'audio:77').downloadState,
    'unavailable'
  );
});

test('a newly forbidden response chunk cannot extend the retained transfer prefix', async (t) => {
  let controller, stage;
  const f = await fixture(t, {
    fileHook(name, info) {
      if (name === 'beforeFileWrite' && info.kind === 'image') stage = info.file;
    },
    fetchAsset: async () =>
      new Response(
        new ReadableStream({
          start(c) {
            controller = c;
            c.enqueue(new Uint8Array(32));
          }
        }),
        { headers: { 'Content-Type': 'image/png', 'Content-Length': '256', etag: '"same-asset"' } }
      )
  });
  addAlbum(f);
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  let partial;
  for (let i = 0; i < 150; i++) {
    const name = stage && fs.readdirSync(stage).find((n) => n.endsWith('.part'));
    if (name) {
      partial = path.join(stage, name);
      if (fs.statSync(partial).size === 32) break;
    }
    await delay(10);
  }
  assert.equal(fs.statSync(partial).size, 32);
  f.library.write((db) =>
    db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id='77'")
  );
  controller.enqueue(new Uint8Array(32));
  controller.close();
  await f.downloads.run();
  assert.equal(fs.statSync(partial).size, 32);
  assert.equal(f.downloads.store.resources('77').length, 0);
});

test('a foreign metadata file appearing after repair admission is retained and registration stays unresolved', async (t) => {
  const f = await fixture(t);
  addAlbum(f);
  await f.command('enqueue-download', { workIds: ['77'], selection: 'missing' });
  await f.downloads.run();
  const resource = (key) =>
    path.join(
      f.downloads.layout.media,
      f.downloads.store.resources('77').find((r) => r.key === key).relative_path
    );
  const picture = resource('image-0'),
    metadata = resource('metadata');
  fs.renameSync(picture, picture + '.saved');
  fs.renameSync(metadata, metadata + '.saved');
  await f.command('control-download', { action: 'pause', ids: null });
  const plan = await repairWork(f, '77'),
    queued = await f.result(plan.id);
  assert.equal(queued.items[0].registration, 'pending');
  const foreign = Buffer.from('independent metadata');
  fs.writeFileSync(metadata, foreign);
  const inode = fs.statSync(metadata, { bigint: true }).ino;
  await f.command('control-download', { action: 'resume', ids: null });
  await f.downloads.run();
  const item = (await f.result(plan.id)).items[0];
  assert.equal(item.registration, 'failed');
  assert.notEqual(item.fileStatus, 'complete');
  assert.equal(
    (await f.query('list-works', { source: 'media' })).items.find((w) => w.id === '77').localStatus,
    'checking'
  );
  assert.deepEqual(fs.readFileSync(metadata), foreign);
  assert.equal(fs.statSync(metadata, { bigint: true }).ino, inode);
});

test('a resumed check refuses the replaced target but keeps unrelated work and ordinary edits',async t=>{
  const f=await fixture(t);
  const run=randomUUID();
  const observed=[];
  f.library.write(db=>{
    db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,'family','source','paused',1)").run(run);
    for(const [i,id] of ['700','701','702','703'].entries()){
      db.prepare("INSERT INTO works VALUES(?,'sample','{}')").run(id);
      db.prepare('INSERT INTO maintenance_items(run,ordinal,work_id,target_version) VALUES(?,?,?,1)').run(run,i,id);
      f.observed.set(id,()=>{observed.push(id);return {id,remoteState:'available'};});
    }
    db.exec(`UPDATE works SET title='updated' WHERE id='700';
      DELETE FROM works WHERE id='701'; INSERT INTO works VALUES('701','replacement','{}');
      INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='702';
      SAVEPOINT before_replace;
      INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='703';
      ROLLBACK TO before_replace;RELEASE before_replace;`);
  });
  await f.restart();
  await f.command('control-check',{id:run,action:'resume'});
  const report=await f.result(run);
  assert.equal(report.state,'complete');
  assert.equal(report.processed,4);
  assert.deepEqual(observed,['700','703']);
  assert.deepEqual(report.items.map(item=>item.issues[0]?.code),[undefined,'SOURCE_CHANGED','SOURCE_CHANGED',undefined]);
  assert.equal((await f.query('work-detail',{id:'701'})).sourceStatus,undefined);
  const selection={id:report.id,revision:report.revision,version:report.version,all:false,ids:['701']};
  await assert.rejects(f.command('start-check',{kind:'source',selection}),{code:'CHECK_CHANGED'});
  const fresh=await f.result((await f.start('source',['701'])).id);
  assert.equal(fresh.items[0].sourceStatus,'available');
  assert.deepEqual(observed,['700','703','701']);
});

test('file checks bind work versions, retire their obsolete job links and retain history',async t=>{
  const f=await fixture(t);
  const scan=await f.result((await f.start('files',['11'])).id);
  const before=(await f.query('check-history-page',{id:scan.id})).items;
  f.library.write(db=>{
    const item=db.prepare('SELECT target_version FROM maintenance_items WHERE run=?');
    assert.ok(item.get(scan.id).target_version>0);
    db.prepare("INSERT INTO maintenance_queue_links VALUES(?,'11','11')").run(scan.id);
    db.exec("UPDATE works SET title='new title' WHERE id='11'");
    assert.ok(item.get(scan.id).target_version>0);
    db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='11'");
    assert.equal(item.get(scan.id).target_version,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM maintenance_queue_links WHERE run=?').get(scan.id).n,0);
  });
  assert.deepEqual((await f.query('check-history-page',{id:scan.id})).items,before);
});

test('a prefetched source target is rechecked after another work completes',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec(`INSERT INTO works VALUES('501','first','{}'),('502','second','{}'),('503','third','{}')`));
  const sent=[];
  f.observed.set('501',()=>{
    sent.push('501');
    f.library.write(db=>db.exec(`
      UPDATE works SET id='802' WHERE id='502';
      INSERT INTO works VALUES('502','new second','{}');
      INSERT INTO works VALUES('503','ordinary update','{}') ON CONFLICT(id) DO UPDATE SET title=excluded.title;
    `));
    return {id:'501',remoteState:'available'};
  });
  for(const id of ['502','503'])f.observed.set(id,()=>{sent.push(id);return {id,remoteState:'available'};});
  const run=await f.start('source',['501','502','503']);
  const report=await f.result(run.id);
  assert.equal(report.processed,3);
  assert.deepEqual(sent,['501','503']);
  assert.equal(report.items[1].issues[0].code,'SOURCE_CHANGED');
  assert.equal(report.items[2].sourceStatus,'available');
  assert.equal((await f.query('work-detail',{id:'502'})).sourceStatus,undefined);
  assert.equal((await f.query('work-detail',{id:'802'})).sourceStatus,undefined);
});

test('paused repair never starts downloads for a replacement even if it has the same body',async t=>{
  let requests=0;
  const f=await fixture(t,{fetchAsset:async()=>{requests++;throw Error('unexpected asset');}});
  addAlbum(f);
  const id=randomUUID();
  f.library.write(db=>{
    db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,'family','repair','paused',1)").run(id);
    db.prepare("INSERT INTO maintenance_items(run,ordinal,work_id,target_version) SELECT ?,0,work_id,revision FROM download_work_versions WHERE work_id='77'").run(id);
    db.exec(`INSERT INTO download_jobs VALUES ('77','77','failed');
      INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='77';`);
  });
  await f.restart();
  await f.command('control-check',{id,action:'resume'});
  const result=await f.result(id);
  assert.equal(result.state,'complete');
  assert.equal(result.items[0].issues[0].code,'CHECK_TARGET_CHANGED');
  assert.equal(result.items[0].repairable,false);
  assert.equal(requests,0);
  assert.equal(f.library.read(db=>db.prepare("SELECT state FROM download_jobs WHERE id='77'").get().state),'failed');
  assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM maintenance_queue_links WHERE work_id='77'").get().n),0);
});

function currentSelection(page,filter,all,ids,confirmedCount){
  return {...filter,view:'current',version:page.version,revision:page.revision,all,ids,confirmedCount};
}

test('current issue file checks admit exactly the filtered and confirmed subset, with idempotent receipts',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec(`
    INSERT INTO maintenance_cover_failures(work_id,version) VALUES('11','one'),('12','two');
    INSERT INTO works VALUES('13','other','{}');
    INSERT INTO maintenance_file_state VALUES('13','checking');
  `));
  const filter={stage:'cover'};
  const report=await f.query('check-current',filter);
  assert.equal(report.count,2);
  const selection=currentSelection(report,filter,true,['12'],1);
  assert.deepEqual(await f.query('validate-check-selection',selection),{count:1});
  const operationId=randomUUID();
  const payload={kind:'files',selection};
  const receipt=await f.command('start-check',payload,operationId);
  assert.equal(receipt.id,operationId);
  const finished=await f.result(receipt.id);
  assert.equal(finished.state,'complete');
  assert.deepEqual(finished.items.map(i=>i.workId),['11']);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
  f.library.write(db=>db.exec("DELETE FROM maintenance_cover_failures WHERE work_id='11'"));
  assert.deepEqual(await f.command('start-check',payload,operationId),receipt);
  await f.restart();
  assert.deepEqual(await f.command('start-check',payload,operationId),receipt);
  await assert.rejects(f.command('start-check',{...payload,kind:'source'},operationId),{code:'OPERATION_CONFLICT'});
  assert.equal((await f.query('check-history')).items.length,1);
  assert.ok(f.client.state().owned);
});

test('current source checks preserve explicit long IDs and never recheck a different work',async t=>{
  const f=await fixture(t);
  const id='7733455678991234567';
  f.library.write(db=>{
    db.prepare("INSERT INTO works VALUES(?,'fixture',?)").run(id,JSON.stringify({id,type:'video',remoteState:'unknown'}));
    db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unknown') WHERE id='11'");
  });
  const sent=[];
  for(const key of [id,'11'])f.observed.set(key,()=>{sent.push(key);return {id:key,remoteState:'available'};});
  const filter={sourceStatus:'unknown',stage:'source'};
  const page=await f.query('check-current',filter);
  assert.equal(page.count,2);
  const selection=currentSelection(page,filter,false,[id],1);
  const receipt=await f.command('start-check',{kind:'source',selection});
  const report=await f.result(receipt.id);
  assert.deepEqual(sent,[id]);
  assert.deepEqual(report.items.map(item=>item.workId),[id]);
  assert.equal(report.items[0].sourceStatus,'available');
  assert.equal((await f.query('check-current',filter)).count,1);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
});

test('current checks never widen into reconciliation, storage or repair on malformed or stale selection',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures VALUES('11','old')"));
  const page=await f.query('check-current',{stage:'cover'});
  const selection=currentSelection(page,{stage:'cover'},false,['11'],1);
  for(const kind of ['storage','reconcile','repair']){
    await assert.rejects(f.command('start-check',{kind,selection,revision:page.revision}),{code:'INVALID_CHECK'});
  }
  await assert.rejects(f.command('retry-repair',{selection}),{code:'INVALID_CHECK'});
  for(const kind of ['storage','reconcile']){
    await assert.rejects(f.command('start-check',{kind,selection:{...selection,view:'invalid'},revision:page.revision}),{code:'INVALID_CHECK'});
  }
  for(const patch of [{stage:'all'},{ids:['12']},{all:true},{confirmedCount:3}]){
    await assert.rejects(f.command('start-check',{kind:'files',selection:{...selection,...patch}}),{code:'CHECK_CHANGED'});
  }
  const preflight=await f.query('validate-check-selection',selection);
  assert.equal(preflight.count,1);
  f.library.write(db=>db.exec("UPDATE maintenance_cover_failures SET version='new'"));
  assert.equal((await f.query('check-current',{})).revision,page.revision);
  await assert.rejects(f.command('start-check',{kind:'source',selection}),{code:'CHECK_CHANGED'});
  assert.equal((await f.query('check-history')).items.length,0);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
});

for (const race of ['non-catalogue evidence','recreated work','released grant']) {
  test('current admission rejects '+race+' between validation and the write transaction',async t=>{
    const f=await fixture(t);
    f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures VALUES('12','original')"));
    const selection=currentSelection(await f.query('check-current'),{},false,['12'],1);
    const request={operationId:randomUUID(),kind:'start-check',entityVersion:0,payload:{kind:'files',selection}};
    const original=f.service.command.bind(f.service);
    let changed=0;
    f.service.command=(who,grant,command,prepared)=>{
      if(command.operationId===request.operationId){
        changed++;
        if(race==='released grant')f.service.release(who,grant,randomUUID());
        else f.library.write(db=>db.exec(race==='recreated work'?
          "INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='12'":
          "UPDATE maintenance_cover_failures SET version='replacement' WHERE work_id='12'"));
      }
      return original(who,grant,command,prepared);
    };
    await assert.rejects(f.client.command(request),{code:race==='released grant'?'SESSION_LOST':'CHECK_CHANGED'});
    assert.equal(changed,1);
    f.library.read(db=>{
      assert.equal(db.prepare("SELECT count(*) n FROM command_receipts WHERE operation_id=?").get(request.operationId).n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM maintenance_runs').get().n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM maintenance_items').get().n,0);
    });
  });
}

test('current admission copies intent and keeps resolved targets off public responses',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures VALUES('11','a'),('12','b')"));
  const selection=currentSelection(await f.query('check-current'),{},false,['11'],1);
  const request={operationId:randomUUID(),kind:'start-check',entityVersion:0,payload:{kind:'files',selection}};
  const grant=f.client.grant;
  const who={deviceId:'A',accountId:'family'};
  const pending=f.service.interactiveCommand(who,grant,request);
  selection.ids[0]='12';
  const result=await pending;
  const report=await f.result(result.id);
  assert.deepEqual(report.items.map(item=>item.workId),['11']);
  assert.deepEqual(Object.keys(result).sort(),['id','kind','operationId']);
  assert.deepEqual(f.service.receipt(who,grant,result.id),result);
});

test('current admission refuses a new operation under a different grant even when counts match',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures VALUES('12','old')"));
  const report=await f.query('check-current');
  const selection=currentSelection(report,{},false,['12'],1);
  await f.restart();
  const fresh=await f.query('check-current');
  assert.equal(fresh.count,report.count);
  assert.equal(fresh.revision,report.revision);
  assert.notEqual(fresh.version,report.version);
  await assert.rejects(f.command('start-check',{kind:'source',selection}),{code:'CHECK_CHANGED'});
  assert.equal((await f.query('check-history')).items.length,0);
});

test('current admission skips a prefetched replacement after the original approval',async t=>{
  const f=await fixture(t);
  const sent=[];
  f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures VALUES ('11','a'),('12','b')"));
  f.observed.set('11',()=>{
    sent.push('11');
    f.library.write(db=>db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='12'"));
    return {id:'11',remoteState:'available'};
  });
  f.observed.set('12',()=>{sent.push('12');return {id:'12',remoteState:'available'};});
  const view=await f.query('check-current');
  const selection=currentSelection(view,{},true,[],2);
  const accepted=await f.command('start-check',{kind:'source',selection});
  const report=await f.result(accepted.id);
  assert.deepEqual(sent,['11']);
  assert.equal(report.processed,2);
  assert.equal(report.items[1].workId,'12');
  assert.equal(report.items[1].issues[0].code,'SOURCE_CHANGED');
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
});

for(const unregistered of [false,true]){
  test('frozen repair skips new gaps after a pause, including lookahead, unregistered='+unregistered,async t=>{
    const sent=[];
    const f=await fixture(t,{fetchAsset:async url=>{
      sent.push(new URL(url).pathname);
      return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
    }});
    const work={id:'77',name:'album',type:'images',author:{nickname:'test'},
      images:[0,1,2].map(index=>({index,urls:['https://p3.douyinpic.com/test-'+index]}))};
    f.library.write(db=>db.prepare('INSERT INTO works VALUES(?,?,?)').run(work.id,work.name,JSON.stringify(work)));
    await f.command('enqueue-download',{workIds:['77'],selection:'missing'});
    await f.downloads.run();
    const stored=f.downloads.store.resources('77');
    const file=index=>path.join(f.downloads.layout.media,stored.find(row=>row.key==='image-'+index).relative_path);
    const keep=fs.statSync(file(2),{bigint:true}).ino;
    const repair=async()=>{
      const scan=await f.result((await f.start('files',['77'])).id);
      const selection={id:scan.id,revision:scan.revision,version:scan.version,ids:['77'],all:false,stage:'files'};
      const receipt=await f.command('retry-repair',{selection});
      return (await f.result(receipt.id)).items[0];
    };
    const pause=()=>f.command('control-download',{action:'pause',ids:null});
    const resume=async()=>{
      sent.length=0;
      await f.command('control-download',{action:'resume',ids:null});
      await f.downloads.run();
    };
    await pause();
    fs.renameSync(file(0),file(0)+'.outside');
    assert.equal((await repair()).queued,true);
    fs.renameSync(file(1),file(1)+'.outside');
    if(unregistered)f.library.write(db=>{
      const id=stored.find(row=>row.key==='image-1').id;
      db.prepare('DELETE FROM file_commits WHERE resource_id=?').run(id);
      db.prepare('DELETE FROM archive_assets WHERE id=?').run(id);
      db.prepare('DELETE FROM media_files WHERE id=?').run(id);
    });
    await f.restart({reopenDownloads:true});
    await resume();
    assert.deepEqual([...new Set(sent)],['/test-0']);
    assert.equal(fs.existsSync(file(0)),true);
    assert.equal(fs.existsSync(file(1)),false);
    const state=()=>f.library.read(db=>db.prepare("SELECT state FROM download_jobs WHERE id='77'").get().state);
    assert.equal(state(),'review');
    // Retrying the old queue item is not permission to repair the next gap.
    sent.length=0;
    await f.command('control-download',{action:'retry',ids:['77']});
    await f.downloads.run();
    assert.equal(state(),'review');
    assert.deepEqual(sent,[]);
    await pause();
    assert.equal((await repair()).queued,true);
    await resume();
    assert.deepEqual([...new Set(sent)],['/test-1']);
    assert.equal(state(),'complete');
    assert.equal(fs.statSync(file(2),{bigint:true}).ino,keep);
  });
}

function repairSelection(report,ids,stage='files',all=false,confirmedCount=ids.length) {
  return {view:'current',report:{id:report.id,version:report.version,revision:report.revision,
    ids,all,confirmedCount,stage}};
}

async function scannedAlbum(t,mode){
  const sent=[];
  const f=await fixture(t,{fetchAsset:async url=>{
    sent.push(new URL(url).pathname);
    return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
  }});
  const work={id:'77',name:'album',remoteState:'available',type:'images',author:{nickname:'test'},
    images:[0,1,2].map(index=>({index,urls:['https://p3.douyinpic.com/item-'+index]}))};
  f.library.write(db=>db.prepare('INSERT INTO works VALUES(?,?,?)').run(work.id,work.name,JSON.stringify(work)));
  await f.command('enqueue-download',{workIds:['77'],selection:'missing'});
  await f.downloads.run();
  await f.command('control-download',{action:'pause',ids:null});
  const stored=f.downloads.store.resources('77');
  const file=index=>path.join(f.downloads.layout.media,stored.find(row=>row.key==='image-'+index).relative_path);
  const remove=index=>fs.renameSync(file(index),file(index)+'.outside');
  if(mode==='cover')f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures(work_id) VALUES ('77')"));
  else remove(0);
  sent.length=0;
  const scan=await f.result((await f.start('files',['77'])).id);
  return {f,scan,sent,file,remove};
}

for(const mode of ['cover','extra','restored','ordinary']){
  test('limited repair intersects the checked report with the actual files: '+mode,async t=>{
    const {f,scan,sent,file,remove}=await scannedAlbum(t,mode);
    const selection=repairSelection(scan,['77'],mode==='cover'?'cover':'files');
    if(mode==='cover'||mode==='extra')remove(1);
    if(mode==='restored')fs.renameSync(file(0)+'.outside',file(0));
    const operationId=randomUUID();
    const run=await f.command('retry-repair',{selection},operationId);
    const result=(await f.result(run.id)).items[0];
    assert.equal(result.queued,mode==='ordinary'||mode==='extra');
    const scope=f.library.read(db=>JSON.parse(db.prepare('SELECT repair_scope FROM maintenance_items WHERE run=?').get(run.id).repair_scope));
    assert.deepEqual(scope.keys,mode==='cover'?[]:['image-0']);
    assert.equal(scope.report,scan.id);
    assert.equal(result.repair_scope,undefined);
    await f.restart({reopenDownloads:true});
    assert.deepEqual(await f.command('retry-repair',{selection},operationId),run);
    await f.command('control-download',{action:'resume',ids:null});
    await f.downloads.run();
    assert.deepEqual([...new Set(sent)],result.queued?['/item-0']:[]);
    assert.equal(fs.existsSync(file(0)),true);
    if(mode==='extra'||mode==='cover'){
      assert.equal(fs.existsSync(file(1)),false);
      assert.ok(result.issues.some(item=>item.code==='NAS_FILE_MISSING'&&item.key==='image-1'));
      await f.command('control-download',{action:'pause',ids:null});
      sent.length=0;
      const fresh=await f.result((await f.start('files',['77'])).id);
      const next=await f.command('retry-repair',{selection:repairSelection(fresh,['77'])});
      assert.equal((await f.result(next.id)).items[0].queued,true);
      await f.command('control-download',{action:'resume',ids:null});
      await f.downloads.run();
      assert.deepEqual([...new Set(sent)],['/item-1']);
    }
  });
}

test('limited repair rejects malformed and stale evidence before persisting a command',async t=>{
  const {f,scan,sent}=await scannedAlbum(t,'ordinary');
  const selection=repairSelection(scan,['77']);
  for(const override of [{confirmedCount:2},{ids:[77]},{ids:['11']},{stage:'download'},
    {keys:['image-0','image-1']},{view:'history'},{version:scan.version-1},{ids:[]}]){
    await assert.rejects(f.command('retry-repair',{selection:{...selection,report:{...selection.report,...override}}}));
  }
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.name','new') WHERE id='77'"));
  selection.report.revision=(await f.query('check-page',{id:scan.id})).revision;
  await assert.rejects(f.command('retry-repair',{selection}),{code:'CHECK_CHANGED'});
  assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM maintenance_runs WHERE kind='repair'").get().n),0);
  assert.deepEqual(sent,[]);
});

test('limited repair binds cross-page exclusions and ignores a new gap behind cover-only evidence',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<51)
      INSERT INTO works SELECT cast(i+100 AS text),'test','{}' FROM n;
    INSERT INTO maintenance_cover_failures(work_id) SELECT id FROM works;
  `));
  const ids=['11','12',...Array.from({length:51},(_,i)=>String(i+101))];
  const scan=await f.result((await f.start('files',ids)).id,500);
  const selection=repairSelection(scan,['12','151'],'cover',true,51);
  const receipt=await f.command('retry-repair',{selection});
  await f.result(receipt.id,500);
  const targets=f.library.read(db=>db.prepare('SELECT work_id,repair_scope FROM maintenance_items WHERE run=? ORDER BY ordinal').all(receipt.id));
  assert.deepEqual(targets.map(r=>r.work_id),ids.filter(id=>!selection.report.ids.includes(id)));
  assert.ok(targets.every(r=>JSON.parse(r.repair_scope).keys.length===0));
  assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM download_jobs").get().n),0);
});

test('limited repair refuses changed work even after its receipt is committed',async t=>{
  const {f,scan,sent}=await scannedAlbum(t,'ordinary');
  const original=f.service.command.bind(f.service);
  f.service.command=(...args)=>{
    const receipt=original(...args);
    if(args[2].kind==='retry-repair')f.library.write(db=>db.exec(
      "UPDATE works SET body=json_set(body,'$.name','new') WHERE id='77'"));
    return receipt;
  };
  const run=await f.command('retry-repair',{selection:repairSelection(scan,['77'])});
  const result=(await f.result(run.id)).items[0];
  assert.equal(result.issues[0].code,'REPAIR_SCOPE_CHANGED');
  assert.deepEqual(sent,[]);
});

for(const state of ['paused','waiting-rate','waiting-auth']){
  test('limited repair leaves the old job untouched when '+state,async t=>{
    const {f,sent}=await scannedAlbum(t,'ordinary');
    f.library.write(db=>{
      db.prepare("UPDATE download_jobs SET state=? WHERE id='77'").run(state);
      db.prepare("UPDATE download_manifests SET body=json_set(body,'$.state',?) WHERE id='77'").run(state);
    });
    const job=()=>f.library.read(db=>db.prepare("SELECT state,body FROM download_jobs JOIN download_manifests USING(id) WHERE id='77'").get());
    const before=job();
    const report=await f.result((await f.start('files',['77'])).id);
    const run=await f.command('retry-repair',{selection:repairSelection(report,['77'])});
    assert.equal((await f.result(run.id)).items[0].queued,false);
    assert.deepEqual(job(),before);
    assert.deepEqual(sent,[]);
  });
}

for(const replaced of [false,true]){
  test('limited repair uses the approved keys across a stopped run and engine restart, replaced='+replaced,async t=>{
    const {f,scan,sent,remove}=await scannedAlbum(t,'ordinary');
    const original=f.service.command.bind(f.service);
    f.service.command=(...args)=>{
      const receipt=original(...args);
      if(args[2].kind==='retry-repair')original(args[0],args[1],{
        operationId:randomUUID(),kind:'control-check',entityVersion:0,payload:{id:receipt.id,action:'stop'}
      });
      return receipt;
    };
    const op=randomUUID();
    const payload={selection:repairSelection(scan,['77'])};
    const run=await f.command('retry-repair',payload,op);
    const paused=await f.result(run.id);
    assert.equal(paused.state,'paused');
    assert.equal(paused.processed,0);
    remove(1);
    await f.restart({reopenDownloads:true});
    if(replaced)f.library.write(db=>db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='77'"));
    assert.deepEqual(await f.command('retry-repair',payload,op),run);
    assert.equal((await f.result(run.id)).state,'paused');
    await f.command('control-check',{id:run.id,action:'resume'});
    const result=(await f.result(run.id)).items[0];
    if(replaced)assert.equal(result.issues[0].code,'CHECK_TARGET_CHANGED');
    else assert.equal(result.queued,true);
    await f.command('control-download',{action:'resume',ids:null});
    await f.downloads.run();
    assert.deepEqual([...new Set(sent)],replaced?[]:['/item-0']);
  });
}

for(const state of ['unknown','unavailable','unchecked']){
  test('limited repair keeps saved bytes without a new transfer when source is '+state,async t=>{
    const {f,sent,file}=await scannedAlbum(t,'ordinary');
    const identity=fs.statSync(file(2),{bigint:true}).ino;
    f.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.remoteState',?) WHERE id='77'").run(state));
    const scan=await f.result((await f.start('files',['77'])).id);
    const run=await f.command('retry-repair',{selection:repairSelection(scan,['77'])});
    const result=(await f.result(run.id)).items[0];
    assert.equal(result.queued,false);
    assert.equal(result.sourceStatus,state);
    assert.equal(fs.statSync(file(2),{bigint:true}).ino,identity);
    assert.equal(fs.existsSync(file(0)),false);
    assert.deepEqual(sent,[]);
  });
}

async function checkedProblems(t, count=1027){
  const f=await fixture(t);
  const reportId=randomUUID();
  const key=i=>String(7600000000000000000n+BigInt(i));
  f.library.write(db=>{
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO works SELECT cast(7600000000000000000+i AS text),'album','{}' FROM n`).run(count);
    db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,'family','files','complete',1)").run(reportId);
    db.prepare(`INSERT INTO maintenance_items(run,ordinal,work_id,target_version,result)
      SELECT ?,rowid*2,id,1,json_object('workId',id,'checkedVersion',1,'repairable',1,
        'sourceStatus','available','fileStatus','pending','issues',json_array(
        json_object('code','NAS_FILE_MISSING','stage','files','key','image-1'),
        json_object('code','NAS_FILE_MISSING','stage','files','key','audio'),
        json_object('code','NAS_FILE_MISSING','stage','files','key','metadata')))
      FROM works WHERE id NOT IN ('11','12')`).run(reportId);
  });
  const page=await f.query('check-page',{id:reportId});
  const selection=repairSelection(page,[key(2),key(1025)],'files',true,count-2);
  return {f,selection,key};
}

test('large limited admission prepares away from the writer, permits HTTPS renewal and preserves replay',async t=>{
  const {f,selection,key}=await checkedProblems(t,12000);
  const events=[];
  let renewed;
  const original=f.service.command.bind(f.service);
  const renew=f.service.renew.bind(f.service);
  f.service.renew=(...args)=>{events.push('renew');return renew(...args);};
  const interactive=f.service.interactiveCommand.bind(f.service);
  f.service.interactiveCommand=(...args)=>{
    const task=interactive(...args);
    if(args[2].kind==='retry-repair')renewed??=f.client.renew();
    return task;
  };
  f.service.command=(...args)=>{
    const value=original(...args);
    if(args[2].kind==='retry-repair'){
      events.push('write');
      original(args[0],args[1],{kind:'control-check',operationId:randomUUID(),entityVersion:0,payload:{id:value.id,action:'stop'}});
    }
    return value;
  };
  const op=randomUUID();
  const receipt=await f.command('retry-repair',{selection},op);
  await renewed;
  assert.deepEqual(events,['renew','write']);
  assert.deepEqual(await f.command('retry-repair',{selection},op),receipt);
  assert.deepEqual(events,['renew','write']);
  const rows=f.library.read(db=>db.prepare('SELECT * FROM maintenance_items WHERE run=? ORDER BY ordinal').all(receipt.id));
  assert.equal(rows.length,11998);
  assert.equal(rows[0].work_id,key(1));
  assert.equal(rows[1].work_id,key(3));
  assert.equal(rows[1023].work_id,key(1026));
  for(const [i,row] of rows.entries()){
    assert.equal(row.ordinal,i);
    assert.equal(row.result,null);
    assert.deepEqual(JSON.parse(row.repair_scope),{version:1,report:selection.report.id,keys:['image-1','audio']});
  }
});

for(const change of ['result','identity','grant']){
  test('large limited admission rechecks '+change+' between scan and BEGIN IMMEDIATE',async t=>{
    const {f,selection,key}=await checkedProblems(t);
    const op=randomUUID();
    const original=f.service.command.bind(f.service);
    f.service.command=(who,grant,command,prepared)=>{
      if(command.kind==='retry-repair'){
        if(change==='grant')f.service.release(who,grant,randomUUID());
        else f.library.write(db=>{
          if(change==='identity')db.prepare("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id=?").run(key(1027));
          else db.prepare("UPDATE maintenance_items SET result=json_set(result,'$.issues[0].key','image-9') WHERE work_id=?").run(key(1));
        });
      }
      return original(who,grant,command,prepared);
    };
    await assert.rejects(f.command('retry-repair',{selection},op),{code:change==='grant'?'SESSION_LOST':'CHECK_CHANGED'});
    f.library.read(db=>{
      assert.equal(db.prepare('SELECT count(*) n FROM maintenance_items WHERE run=?').get(op).n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM command_receipts WHERE operation_id=?').get(op).n,0);
    });
  });
}

async function failedAlbum(t,ids=['77'],audio=false){
  let fail=true;
  const sent=[];
  const f=await fixture(t,{fetchAsset:async url=>{
    sent.push(new URL(url).pathname);
    if(fail)return new Response(null,{status:503});
    return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
  }});
  for(const id of ids)addAlbum(f,id);
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE title='album'"));
  for(const selection of audio?['missing','audio']:['missing']){
    await f.command('enqueue-download',{workIds:ids,selection});
    await f.downloads.run();
  }
  await f.command('control-download',{action:'pause',ids:null});
  sent.length=0;
  fail=false;
  const job=id=>f.library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body));
  assert.ok(ids.every(id=>job(id).state==='failed'));
  const scan=async()=>f.result((await f.start('files',ids)).id);
  return {f,job,scan,sent};
}

async function failedCoverWithArchive(t,state='available',display=false){
  const id='77',requests=[];
  const video=fs.readFileSync(new URL('./fixtures/media-preview.mp4',import.meta.url));
  let fail=true;
  const f=await fixture(t,{fetchAsset:async url=>{
    const key=new URL(url).pathname.slice(1);
    requests.push(key);
    assert.ok(['cover','video'].includes(key));
    if(key==='cover'&&fail)return new Response(null,{status:503});
    return new Response(key==='video'?video:image,{headers:{'Content-Type':key==='video'?'video/mp4':'image/png'}});
  }});
  const work={id,name:'video',remoteState:'available',type:'video',
    videoUrls:['https://v3.douyinvod.com/video'],coverUrls:['https://p3.douyinpic.com/cover']};
  f.library.write(db=>db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,work.name,JSON.stringify(work)));
  const file=key=>path.join(f.downloads.layout.media,f.downloads.store.resources(id).find(r=>r.key===key).relative_path);
  const job=()=>f.library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body));
  await f.command('enqueue-download',{workIds:[id],selection:'missing'});
  await f.downloads.run();
  assert.equal(job().state,'failed');
  const first=job().instanceId,original=fs.statSync(file('video'),{bigint:true}).ino;
  await f.command('control-download',{action:'pause',ids:null});
  await f.downloads.run();
  f.library.write(db=>db.prepare(`INSERT INTO archive_state(work_id,revision,error) VALUES(?,1,'waiting')
    ON CONFLICT(work_id) DO UPDATE SET revision=revision+1,error='waiting'`).run(id));
  if(state!=='available')f.library.write(db=>db.prepare(
    "UPDATE works SET body=json_set(body,'$.remoteState',?,'$.sourceStatus',json_object('state',?)) WHERE id=?"
  ).run(state,state,id));
  if(display){
    const identity=(await f.query('work-detail',{id})).mediaCover;
    await f.command('cover-display',{workId:id,failed:true,identity});
  }
  const report=await f.result((await f.start('files',[id])).id);
  const before=report.items[0];
  assert.ok(before.issues.some(i=>i.stage==='files'&&i.key==='cover'));
  requests.length=0;
  const payload={selection:repairSelection(report,[id],'download')};
  return {id,f,first,original,video,job,file,before,report,payload,requests,allow:()=>{fail=false;}};
}

test('reopening after a lost repair reply reads the original receipt and never submits the selection twice',async t=>{
  const {registerMaintenanceHandlers}=await import('../../electron/server-maintenance.mjs');
  const {maintenanceSelection,scopedRepair}=await import('../../src/server-maintenance-view.mjs');
  const {id,f,first,job,report,requests,allow}=await failedCoverWithArchive(t);
  const handlers={};
  registerMaintenanceHandlers({ipc:(name,role,fn)=>{handlers[name]=fn;},client:f.client,cache:{directory:'fixture'}});
  const selected=maintenanceSelection(report,{stage:'download'},{ids:[id],all:false});
  const selection=scopedRepair(report,selected);
  assert.deepEqual(selection,repairSelection(report,[id],'download'));
  const send=f.client.request;
  const calls=[];
  let op,run;
  f.client.request=async(config,route,body,signal)=>{
    const answer=await send(config,route,body,signal);
    if(route==='receipt'||route==='command')calls.push([route,body.operationId]);
    if(route==='command'&&body.kind==='retry-repair'){
      op=body.operationId;
      run=answer.id;
      // Keep the ordinary queue paused until the reconnect. Lose only
      // the IPC caller's reply after the server linked the original job.
      assert.equal((await f.result(run)).items[0].queued,true);
      throw Object.assign(Error('repair reply lost'),{code:'ECONNRESET'});
    }
    return answer;
  };
  await assert.rejects(handlers.startDefectRepair(selection),{code:'ECONNRESET'});
  assert.equal(f.client.state().owned,false);
  await f.restart({reopenDownloads:true});
  assert.deepEqual(f.client.state().recent,{operationId:op,confirmed:true});
  assert.deepEqual(calls,[['command',op],['receipt',op]]);
  assert.deepEqual(requests,[]);
  assert.equal(job().instanceId,first);
  assert.equal((await f.result(run)).pendingJobs,1);
  allow();
  await f.command('control-download',{action:'resume',ids:null});
  await f.downloads.run();
  assert.deepEqual(requests,['cover']);
  assert.equal((await f.result(run)).items[0].registration,'complete');
  assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM maintenance_runs WHERE kind='repair'").get().n),1);
});

test('file-only confirmation cannot retry a failed cover job or settle unrelated registration',async t=>{
  const {id,f,report,first,original,video,job,file,requests,allow}=await failedCoverWithArchive(t);
  allow();
  const accepted=await f.command('retry-repair',{selection:repairSelection(report,[id],'files')});
  const page=await f.result(accepted.id);
  assert.equal(page.pendingJobs,0);
  assert.equal(page.items[0].queued,false);
  assert.ok(page.items[0].issues.some(i=>i.scope==='archive'));
  assert.equal(job().instanceId,first);
  assert.equal(job().state,'failed');
  assert.equal(fs.statSync(file('video'),{bigint:true}).ino,original);
  assert.deepEqual(fs.readFileSync(file('video')),video);
  assert.deepEqual(requests,[]);
});

for(const mode of ['restart','display','new-version']){
  test('scoped retry of a failed cover settles only the verified archive: '+mode,async t=>{
    const {id,f,first,original,video,job,file,before,report,payload,requests,allow}=
      await failedCoverWithArchive(t,'available',mode==='display');
    const stages=['download','files','registration'];
    if(mode==='display')stages.push('cover');
    assert.deepEqual(before.issues.map(i=>i.stage).sort(),stages.sort());
    const op=randomUUID();
    const accepted=await f.command('retry-repair',payload,op);
    const queued=await f.result(accepted.id);
    assert.equal(queued.items[0].queued,true);
    assert.equal(queued.items[0].registration,'pending');
    assert.equal(job().instanceId,first);
    await f.downloads.run();
    if(mode==='restart'){
      // Also exercise a pending link from before registration tracking.
      f.library.write(db=>db.prepare("UPDATE maintenance_items SET result=json_remove(result,'$.registration') WHERE run=?")
        .run(accepted.id));
      await f.restart({reopenDownloads:true});
      assert.deepEqual(await f.command('retry-repair',payload,op),accepted);
    }
    let edited=false;
    if(mode==='new-version'){
      const run=f.downloads.archive.reconcileArchive;
      f.downloads.archive.reconcileArchive=async request=>{
        const result=await run(request);
        if(!edited&&result.ok&&request.workId===id){
          f.library.write(db=>db.prepare('INSERT INTO work_tags VALUES(?,?)').run(id,'new'));
          edited=true;
        }
        return result;
      };
    }
    assert.deepEqual(requests,[]);
    allow();
    await f.command('control-download',{action:'resume',ids:null});
    await f.downloads.run();
    const end=await f.result(accepted.id),item=end.items[0];
    assert.equal(end.pendingJobs,0);
    assert.deepEqual(requests,['cover']);
    assert.equal(fs.statSync(file('video'),{bigint:true}).ino,original);
    assert.deepEqual(fs.readFileSync(file('video')),video);
    assert.deepEqual(fs.readFileSync(file('cover')),image);
    assert.equal(job().instanceId,first);
    assert.equal(job().state,'complete');
    const history=(await f.query('check-history-page',{id:accepted.id})).items[0];
    assert.deepEqual(history.issues,before.issues);
    assert.deepEqual(history.followUp.issues,item.issues);
    assert.equal(history.followUp.registration,item.registration);
    assert.equal((await f.query('check-history-page',{id:report.id})).items[0].verified,before.verified);
    if(mode==='new-version'){
      assert.equal(edited,true);
      assert.equal(item.registration,'failed');
      assert.ok(item.issues.some(i=>i.scope==='archive'));
    }else{
      assert.equal(item.fileStatus,'complete');
      assert.equal(item.registration,'complete');
      assert.deepEqual(item.issues.map(i=>i.code),mode==='display'?['COVER_DISPLAY_FAILED']:[]);
      assert.equal((await f.query('check-page',{id:accepted.id,stage:'registration'})).count,0);
      assert.equal(JSON.parse(fs.readFileSync(file('metadata'))).assets.length,2);
    }
    if(mode==='display'){
      const identity=(await f.query('work-detail',{id})).mediaCover;
      const clear=identity=>f.command('cover-display',{workId:id,failed:false,identity});
      assert.equal((await f.query('check-current',{stage:'cover'})).count,1);
      await assert.rejects(clear({...identity,version:'stale'}),{code:'CHECK_CHANGED'});
      assert.equal((await f.query('check-current',{stage:'cover'})).count,1);
      await clear(identity);
      assert.equal((await f.query('check-current',{stage:'cover'})).count,0);
    }
  });
}

for(const state of ['unavailable','unknown']){
  test('scoped retry of a failed cover keeps a saved video and unresolved issues when source is '+state,async t=>{
    const {f,first,original,video,job,file,before,payload,requests,allow}=await failedCoverWithArchive(t,state);
    allow();
    const accepted=await f.command('retry-repair',payload);
    const result=(await f.result(accepted.id)).items[0];
    assert.equal(result.queued,false);
    assert.equal(result.sourceStatus,state);
    assert.ok(result.issues.some(i=>i.stage==='source'));
    assert.ok(result.issues.some(i=>i.key==='cover'));
    assert.equal(job().instanceId,first);
    assert.equal(job().state,'failed');
    assert.equal(fs.statSync(file('video'),{bigint:true}).ino,original);
    assert.deepEqual(fs.readFileSync(file('video')),video);
    assert.deepEqual(requests,[]);
    assert.deepEqual((await f.query('check-history-page',{id:accepted.id})).items[0].issues,before.issues);
  });
}

test('confirmed failed jobs retry their original instances once, keeping private proof off every view',async t=>{
  const {f,job,scan,sent}=await failedAlbum(t);
  const original=job('77');
  const report=await scan();
  const payload={selection:repairSelection(report,['77'],'download')};
  const op=randomUUID();
  const run=await f.command('retry-repair',payload,op);
  const queued=await f.result(run.id);
  assert.deepEqual(queued.items[0].jobs,[{id:'77',scope:'media',state:'queued'}]);
  assert.equal(job('77').instanceId,original.instanceId);
  assert.deepEqual(job('77').expected,original.expected);
  assert.deepEqual(sent,[]);
  const stored=f.library.read(db=>db.prepare('SELECT repair_scope FROM maintenance_items WHERE run=?').get(run.id).repair_scope);
  assert.ok(!stored.includes(original.instanceId)&&!stored.includes('https:')&&!stored.includes('sessionKey'));
  for(const view of [report,queued,await f.query('check-history-page',{id:report.id}),
    await f.query('work-diagnostic',{workId:'77'})]){
    const text=JSON.stringify(view);
    assert.doesNotMatch(text,/checkedJobs|checkedVersion|sessionKey|repair_scope/);
    assert.ok(!text.includes(original.instanceId));
  }
  await f.restart({reopenDownloads:true});
  assert.deepEqual(await f.command('retry-repair',payload,op),run);
  await f.command('control-download',{action:'resume',ids:null});
  await f.downloads.run();
  assert.deepEqual([...new Set(sent)],['/picture-77']);
  assert.equal(job('77').state,'complete');
  assert.equal((await f.result(run.id)).pendingJobs,0);
});

test('confirmed failed jobs bind each resource independently and preserve an unversioned replacement',async t=>{
  const {f,job,scan}=await failedAlbum(t,['77'],true);
  const before=job('77');
  const report=await scan();
  f.library.write(db=>db.prepare("UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='audio:77'").run(randomUUID()));
  const replaced=job('audio:77');
  const result=await f.result((await f.command('retry-repair',{selection:repairSelection(report,[],'download',true,1)})).id);
  assert.deepEqual(result.items[0].jobs,[{id:'77',scope:'media',state:'queued'}]);
  assert.equal(job('77').instanceId,before.instanceId);
  assert.deepEqual(job('audio:77'),replaced);
  assert.ok(result.items[0].issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
});

test('confirmed failed jobs reject a changed resource set on resume even under the same instance',async t=>{
  const {f,scan,job,sent}=await failedAlbum(t);
  const report=await scan();
  const send=f.service.command.bind(f.service);
  f.service.command=(who,grant,command,prepared)=>{
    const receipt=send(who,grant,command,prepared);
    if(command.kind==='retry-repair')send(who,grant,{kind:'control-check',operationId:randomUUID(),
      entityVersion:0,payload:{id:receipt.id,action:'stop'}});
    return receipt;
  };
  const run=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
  assert.equal((await f.result(run.id)).state,'paused');
  f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_set(body,'$.expected[0].identity','changed') WHERE id='77'"));
  const changed=job('77');
  await f.restart({reopenDownloads:true});
  await f.command('control-check',{id:run.id,action:'resume'});
  const result=await f.result(run.id);
  assert.equal(result.items[0].queued,false);
  assert.ok(result.items[0].issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
  assert.deepEqual(job('77'),changed);
  assert.deepEqual(sent,[]);
});

test('confirmed failed jobs never convert waiting, review or ambiguous manifests into ordinary retries',async t=>{
  const ids=['70','71','72','73','74','75','76'];
  const {f,job,scan,sent}=await failedAlbum(t,ids);
  f.library.write(db=>{
    for(const [i,state] of ['waiting-rate','waiting-auth','review'].entries()){
      db.prepare("UPDATE download_jobs SET state=? WHERE id=?").run(state,ids[i]);
      db.prepare("UPDATE download_manifests SET body=json_set(body,'$.state',?) WHERE id=?").run(state,ids[i]);
    }
    db.exec(`UPDATE download_manifests SET body=json_remove(body,'$.instanceId') WHERE id='73';
      UPDATE download_manifests SET body=json_set(body,'$.legacyTask',1) WHERE id='74';
      UPDATE download_manifests SET body=json_set(body,'$.manualHold',1) WHERE id='75';
      UPDATE download_manifests SET body=json_set(body,'$.workId','70') WHERE id='76';
      INSERT INTO media_limits VALUES('22',123456,1);`);
  });
  const prior=ids.map(job);
  const report=await scan();
  const run=await f.command('retry-repair',{selection:repairSelection(report,ids,'download')});
  const result=await f.result(run.id);
  assert.equal(result.processed,ids.length);
  assert.ok(result.items.every(item=>item.queued===false));
  assert.deepEqual(ids.map(job),prior);
  assert.deepEqual(sent,[]);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM media_limits').get().n),1);
});

test('confirmed failed jobs queue the original media and soundtrack without reviving a held peer',async t=>{
  const {f,job,scan,sent}=await failedAlbum(t,['77','78'],true);
  f.library.write(db=>db.exec(`
    UPDATE download_jobs SET state='paused' WHERE id='audio:78';
    UPDATE download_manifests SET body=json_set(body,'$.state','paused','$.manualHold',1) WHERE id='audio:78';
  `));
  const before=['77','78','audio:77','audio:78'].map(job);
  const report=await scan();
  const run=await f.command('retry-repair',{selection:repairSelection(report,['77','78'],'download')});
  const result=await f.result(run.id);
  assert.equal(result.pendingJobs,3);
  assert.deepEqual(result.items.flatMap(row=>row.jobs.map(task=>task.id)).sort(),['77','78','audio:77']);
  for(const prior of before.slice(0,3)){
    const current=job(prior.id);
    assert.equal(current.state,'queued');
    assert.equal(current.instanceId,prior.instanceId);
    assert.deepEqual(current.expected,prior.expected);
    assert.deepEqual(current.completedKeys,prior.completedKeys);
  }
  assert.deepEqual(job('audio:78'),before[3]);
  assert.deepEqual(sent,[]);
});

test('confirmed failed jobs cannot retry an earlier account or trust unbound historical reports',async t=>{
  const {f,job,scan,sent}=await failedAlbum(t);
  f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_set(body,'$.auth.uid','another-account') WHERE id='77'"));
  const before=job('77');
  const report=await scan();
  const selection=repairSelection(report,['77'],'download');
  const run=await f.command('retry-repair',{selection});
  const result=(await f.result(run.id)).items[0];
  assert.equal(result.queued,false);
  assert.ok(result.issues.some(i=>i.code==='REPAIR_FAILED'));
  assert.deepEqual(job('77'),before);
  f.library.write(db=>db.prepare("UPDATE maintenance_items SET result=json_remove(result,'$.checkedJobs') WHERE run=?").run(report.id));
  await assert.rejects(f.command('retry-repair',{selection}),{code:'CHECK_CHANGED'});
  assert.deepEqual(job('77'),before);
  assert.deepEqual(sent,[]);
});

for(const when of ['waiting','verifying']){
  test('limited repair observes the version inside the file lock when a change occurs while '+when,async t=>{
    let updated=false;
    const update=()=>{
      f.library.write(db=>db.exec("UPDATE works SET title='updated' WHERE id='11'"));
      updated=true;
    };
    const f=await fixture(t,{fileHook(step,asset){
      if(!updated && when==='verifying' && step==='beforeResourceVerify' && asset.work_id==='11')update();
    }});
    f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures(work_id) VALUES('11')"));
    let run;
    if(when==='waiting'){
      await withWorkFiles(f.downloads.layout,'11',async()=>{
        const before=workFileBarrier(f.downloads.layout,'11');
        run=await f.start('files',['11']);
        for(let i=0;i<100 && workFileBarrier(f.downloads.layout,'11')===before;i++)await delay(10);
        assert.notEqual(workFileBarrier(f.downloads.layout,'11'),before);
        update();
      });
    }else run=await f.start('files',['11']);
    const report=await f.result(run.id);
    assert.equal(updated,true);
    const action=f.command('retry-repair',{selection:repairSelection(report,['11'],'cover')});
    if(when==='verifying')await assert.rejects(action,{code:'CHECK_CHANGED'});
    else assert.equal((await f.result((await action).id)).items[0].queued,false);
    assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
  });
}

test('two linked scopes stopped by one verdict add a single source issue only to the follow-up',async t=>{
  const {f,scan,sent}=await failedAlbum(t,['77'],true);
  const report=await scan();
  const {id}=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
  const initial=await f.result(id);
  assert.equal(initial.pendingJobs,2);
  assert.ok(!initial.stageCounts.source);
  const before=await f.query('check-history-page',{id});
  await f.command('mark-source-unavailable',{workId:'77',revision:initial.revision});
  const end=await f.result(id);
  assert.equal(end.pendingJobs,0);
  assert.equal(end.stageCounts.source,1);
  assert.equal(end.items[0].sourceStatus,'unavailable');
  assert.deepEqual(end.items[0].jobs.map(j=>j.state),['unavailable','unavailable']);
  assert.equal(end.items[0].issues.filter(i=>i.code==='SOURCE_UNAVAILABLE').length,1);
  const history=await f.query('check-history-page',{id});
  assert.deepEqual(history.stageCounts,before.stageCounts);
  assert.equal(history.items[0].sourceStatus,'available');
  assert.deepEqual(history.items[0].issues,before.items[0].issues);
  assert.deepEqual(history.items[0].followUp,end.items[0]);
  assert.deepEqual(sent,[]);
});

test('an unavailable queue row cannot certify a replaced, unbound, legacy or recovered source',async t=>{
  const ids=['77','78','79','80'];
  const {f,scan,job}=await failedAlbum(t,ids);
  const report=await scan();
  const {id}=await f.command('retry-repair',{selection:repairSelection(report,ids,'download')});
  assert.equal((await f.result(id)).pendingJobs,4);
  const jobs=ids.map(job);
  f.library.write(db=>{
    db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id IN ('77','78','79')");
    db.prepare("UPDATE maintenance_items SET result=json_remove(result,'$.jobInstances') WHERE run=? AND work_id='78'").run(id);
    db.prepare("UPDATE maintenance_items SET result=json_remove(result,'$.atCheck') WHERE run=? AND work_id='79'").run(id);
    jobs[0].instanceId=randomUUID();
    for(const item of jobs)putJob(db,{...item,state:'unavailable'});
  });
  const end=await f.result(id);
  assert.equal(end.pendingJobs,0);
  assert.equal(end.items.find(item=>item.workId==='77').downloadState,'review');
  for(const item of end.items){
    assert.equal(item.sourceStatus,'available');
    assert.ok(!item.issues.some(i=>i.stage==='source'));
  }
});

for(const next of ['queued','complete']){
  test('limited repair detaches a replaced queue instance even when the new state is '+next,async t=>{
    const {f,scan,job}=await failedAlbum(t);
    const report=await scan();
    const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
    const first=await f.result(receipt.id);
    const old=job('77');
    assert.equal(first.pendingJobs,1);
    f.library.write(db=>putJob(db,{...old,instanceId:randomUUID(),state:next}));
    const latest=await f.result(receipt.id);
    assert.equal(latest.pendingJobs,0);
    assert.equal(latest.items[0].jobs[0].state,'review');
    assert.equal(latest.items[0].fileStatus,'failed');
    assert.ok(latest.items[0].issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    assert.equal(job('77').state,next);
    const history=await f.query('check-history-page',{id:receipt.id});
    assert.ok(history.items[0].issues.some(i=>i.code==='NAS_DOWNLOAD_FAILED'));
    assert.equal(history.items[0].followUp.jobs[0].state,'review');
    assert.doesNotMatch(JSON.stringify(history),/jobInstances|instanceId/);
  });
}

for(const next of ['queued','complete']){
  test('a replaced repair cannot confirm registration for an earlier soundtrack when '+next,async t=>{
    const {f,scan,job}=await failedAlbum(t,['77'],true);
    const report=await scan();
    const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
    assert.equal((await f.result(receipt.id)).pendingJobs,2);
    const old=job('77');
    const music=job('audio:77');
    const asset={id:'peer',identity:{dev:'1',ino:'2'},sha256:'test'};
    f.library.write(db=>{
      putJob(db,{...music,state:'awaiting-registration',registrationAssets:[asset],finalizationPending:true});
      putJob(db,{...old,state:next,instanceId:randomUUID()},next==='complete'?{
        registrationConfirmed:true,resources:new Map([[asset.id,asset]]),verified:1,bytes:42,issues:[]
      }:undefined);
    });
    assert.equal(job('audio:77').state,'finalization-pending');
    const current=await f.result(receipt.id);
    assert.equal(current.pendingJobs,0);
    assert.equal(current.items[0].fileStatus,'failed');
    assert.equal(current.items[0].jobs.find(j=>j.id==='77').state,'review');
    assert.equal(current.items[0].jobs.find(j=>j.id==='audio:77').state,'finalization-pending');
    assert.notEqual(current.items[0].bytes,42);
    assert.equal(job('77').state,next);
  });
}

async function cancelledStage(t,workId='77'){
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let requests=0,hook;
  const f=await fixture(t,{
    fileHook(name,info){hook?.(name,info);},
    fetchAsset:async()=>{
      requests++;
      entered.resolve();
      await release.promise;
      return new Response(null,{status:503});
    }
  });
  addAlbum(f,workId);
  await f.command('enqueue-download',{workIds:[workId],selection:'missing'});
  const running=f.downloads.run();
  await entered.promise;
  const stage=f.downloads.store.fileCommits(workId)[0];
  const foreign=path.join(f.downloads.layout.staging,'commits',stage.id,'external.txt');
  fs.writeFileSync(foreign,'keep');
  try{await f.command('control-download',{action:'cancel',ids:[workId]});}
  finally{release.resolve();}
  await running;
  const job=()=>f.library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(workId).body));
  assert.equal(job().state,'cancelled');
  assert.equal(job().cleanupPending,true);
  return {f,stage,foreign,job,requests:()=>requests,setHook:fn=>{hook=fn;}};
}

test('scoped cleanup preserves foreign files, works offline for a lost source and does not restart the transfer',async t=>{
  const {f,foreign,job,requests}=await cancelledStage(t);
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id='77'"));
  async function confirm(){
    const report=await f.result((await f.start('files',['77'])).id);
    const payload={selection:repairSelection(report,['77'],'cleanup')};
    const operation=randomUUID();
    const receipt=await f.command('retry-repair',payload,operation);
    const result=await f.result(receipt.id);
    assert.deepEqual(await f.command('retry-repair',payload,operation),receipt);
    assert.doesNotMatch(JSON.stringify([report,result]),/checkedCleanup|external\.txt|private-token|instanceId/);
    return result.items[0];
  }
  const first=await confirm();
  assert.ok(first.issues.some(i=>i.code==='NAS_CLEANUP_PENDING'));
  assert.equal(fs.readFileSync(foreign,'utf8'),'keep');
  assert.equal(job().cleanupPending,true);
  fs.renameSync(foreign,path.join(f.downloads.layout.media,'saved-by-owner.txt'));
  const second=await confirm();
  assert.equal(second.sourceStatus,'unavailable');
  assert.equal(second.queued,false);
  assert.ok(!second.issues.some(i=>i.stage==='cleanup'));
  assert.equal(job().state,'cancelled');
  assert.equal(job().cleanupPending,false);
  assert.equal(requests(),1);
});

for(const changed of ['manifest','directory','new-stage','during','disappeared']){
  test('scoped cleanup rejects changed '+changed+' before releasing the cancellation record',async t=>{
    const {f,stage,foreign,job,requests,setHook}=await cancelledStage(t);
    const scan=await f.result((await f.start('files',['77'])).id);
    fs.renameSync(foreign,path.join(f.downloads.layout.media,'saved-by-owner.txt'));
    const mutate=()=>f.library.write(db=>{
      if(changed==='manifest'||changed==='during')db.prepare("UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='77'").run(randomUUID());
      if(changed==='disappeared')db.prepare("DELETE FROM file_commits WHERE id=?").run(stage.id);
      if(changed==='directory')db.prepare("UPDATE file_commits SET body=json_set(body,'$.directory.ino','other') WHERE id=?").run(stage.id);
      if(changed==='new-stage')db.prepare("INSERT INTO file_commits SELECT ?,work_id,resource_id,stage,body,revision+1 FROM file_commits WHERE id=?").run(randomUUID(),stage.id);
    });
    if(['during','disappeared'].includes(changed))setHook(name=>{
      if(name==='beforeCleanupConfirm'){setHook(null);mutate();}
    });
    else mutate();
    const receipt=await f.command('retry-repair',{selection:repairSelection(scan,['77'],'cleanup')});
    const result=await f.result(receipt.id);
    assert.ok(result.items[0].issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    assert.equal(job().cleanupPending,true);
    assert.equal(f.downloads.store.fileCommit(stage.id,'77')?.stage,changed==='disappeared'?undefined:'cancel-cleanup');
    assert.equal(requests(),1);
  });
}

for(const change of ['none','file','task']){
  test('scoped cleanup checks a registered partial file at unlink: '+change,async t=>{
    const {f,foreign,job,stage,setHook,requests}=await cancelledStage(t);
    const part=path.join(path.dirname(foreign),'payload.bin.part');
    fs.writeFileSync(part,'owned fixture',{flag:'wx'});
    const data=fs.statSync(part,{bigint:true});
    f.library.write(db=>db.prepare(`UPDATE file_commits SET body=json_set(body,'$.files."payload.bin.part"',
      json_object('dev',?,'ino',?)) WHERE id=?`).run(String(data.dev),String(data.ino),stage.id));
    const scan=await f.result((await f.start('files',['77'])).id);
    if(change==='file'){
      fs.renameSync(part,part+'.held');
      fs.writeFileSync(part,'replacement');
    }
    if(change==='task')setHook(name=>{
      if(name!=='beforeFileCleanup')return;
      setHook(null);
      f.library.write(db=>db.prepare("UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='77'").run(randomUUID()));
    });
    const receipt=await f.command('retry-repair',{selection:repairSelection(scan,['77'],'cleanup')});
    const item=(await f.result(receipt.id)).items[0];
    assert.equal(job().cleanupPending,true);
    assert.equal(fs.readFileSync(foreign,'utf8'),'keep');
    if(change==='none')assert.equal(fs.existsSync(part),false);
    else assert.equal(fs.readFileSync(part,'utf8'),change==='file'?'replacement':'owned fixture');
    assert.ok(item.issues.some(i=>i.code===(change==='task'?'REPAIR_SCOPE_CHANGED':'NAS_CLEANUP_PENDING')));
    assert.equal(requests(),1);
  });
}

test('scoped cleanup resumes only the confirmed cancelled task after restarting',async t=>{
  const {f,foreign,job,requests}=await cancelledStage(t);
  const scan=await f.result((await f.start('files',['77'])).id);
  fs.renameSync(foreign,path.join(f.downloads.layout.media,'not-staging.txt'));
  const send=f.service.command.bind(f.service);
  f.service.command=(who,grant,command,prepared)=>{
    const receipt=send(who,grant,command,prepared);
    if(command.kind==='retry-repair')send(who,grant,{kind:'control-check',operationId:randomUUID(),
      entityVersion:0,payload:{id:receipt.id,action:'stop'}});
    return receipt;
  };
  const payload={selection:repairSelection(scan,['77'],'cleanup')};
  const op=randomUUID();
  const run=await f.command('retry-repair',payload,op);
  assert.equal((await f.result(run.id)).state,'paused');
  await f.restart({reopenDownloads:true});
  assert.deepEqual(await f.command('retry-repair',payload,op),run);
  assert.equal(job().cleanupPending,true);
  await f.command('control-check',{id:run.id,action:'resume'});
  const result=await f.result(run.id);
  assert.equal(result.items[0].queued,false);
  assert.equal(job().cleanupPending,false);
  assert.equal(job().state,'cancelled');
  assert.equal(requests(),1);
});

test('scoped cleanup never adopts an interrupted publication or discards the previous formal file',async t=>{
  const {f,stage,foreign,job,requests}=await cancelledStage(t);
  fs.renameSync(foreign,path.join(f.downloads.layout.media,'owner.txt'));
  f.library.write(db=>db.prepare("UPDATE file_commits SET stage='registered',body=json_set(body,'$.discardPrevious',1) WHERE id=?").run(stage.id));
  const before=f.downloads.store.fileCommit(stage.id,'77');
  const scan=await f.result((await f.start('files',['77'])).id);
  const run=await f.command('retry-repair',{selection:repairSelection(scan,['77'],'cleanup')});
  const item=(await f.result(run.id)).items[0];
  assert.equal(item.queued,false);
  assert.ok(item.issues.some(i=>i.code==='NAS_CLEANUP_PENDING'));
  assert.deepEqual(f.downloads.store.fileCommit(stage.id,'77'),before);
  assert.equal(job().cleanupPending,true);
  assert.equal(requests(),1);
});

async function archiveSelection(t){
  const sent=[];
  const f=await fixture(t,{fetchAsset:async url=>{
    sent.push(url);
    return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
  }});
  for(const id of ['77','78'])addAlbum(f,id);
  await f.command('enqueue-download',{workIds:['77','78'],selection:'missing'});
  await f.downloads.run();
  await f.command('control-download',{action:'pause',ids:null});
  sent.length=0;
  const file=(id,key)=>path.join(f.downloads.layout.media,f.downloads.store.resources(id).find(asset=>asset.key===key).relative_path);
  const state=id=>f.library.read(db=>db.prepare('SELECT revision,completed,error FROM archive_state WHERE work_id=?').get(id));
  f.library.write(db=>db.exec(`
    UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id IN ('77','78');
    INSERT INTO work_tags VALUES('77','kept'),('78','other');
    UPDATE archive_state SET error='fixture' WHERE work_id IN ('77','78');
    DELETE FROM download_auth;
  `));
  const scan=async()=>f.result((await f.start('files',['77'])).id);
  return {f,sent,file,state,scan};
}

for(const stage of ['registration','files']){
  test('scoped archive repairs only the selected unavailable work offline, stage='+stage,async t=>{
    const {f,sent,file,state,scan}=await archiveSelection(t);
    const other=state('78'),bytes=fs.readFileSync(file('78','metadata'));
    const inode=fs.statSync(file('77','image-0'),{bigint:true}).ino;
    if(stage==='files')fs.renameSync(file('77','metadata'),file('77','metadata')+'.gone');
    const report=await scan();
    const payload={selection:repairSelection(report,['77'],stage)};
    const op=randomUUID();
    const receipt=await f.command('retry-repair',payload,op);
    const result=(await f.result(receipt.id)).items[0];
    assert.deepEqual(await f.command('retry-repair',payload,op),receipt);
    assert.equal(result.sourceStatus,'unavailable');
    assert.equal(result.registration,'complete');
    assert.equal(result.fileStatus,'complete');
    assert.equal(result.queued,false);
    assert.equal(state('77').revision,state('77').completed);
    assert.equal(state('77').error,null);
    assert.deepEqual(state('78'),other);
    assert.deepEqual(fs.readFileSync(file('78','metadata')),bytes);
    assert.deepEqual(JSON.parse(fs.readFileSync(file('77','metadata'))).localTags,['kept']);
    assert.equal(fs.statSync(file('77','image-0'),{bigint:true}).ino,inode);
    assert.deepEqual(sent,[]);
    const history=await f.query('check-history-page',{id:receipt.id});
    assert.ok(history.items[0].issues.some(i=>i.stage==='registration'));
    assert.equal(history.items[0].followUp.registration,'complete');
    assert.doesNotMatch(JSON.stringify([report,history]),/checkedArchive|repair_scope/);
  });
}

for(const change of ['missing','foreign','new-revision','held']){
  test('scoped archive refuses unsafe local publication: '+change,async t=>{
    const {f,sent,file,state,scan}=await archiveSelection(t);
    if(change==='held')f.library.write(db=>db.exec("UPDATE download_jobs SET state='paused' WHERE id='77'"));
    const report=await scan();
    const metadata=file('77','metadata');
    const media=file('77','image-0');
    if(change==='missing')fs.renameSync(media,media+'.saved');
    if(change==='foreign'){
      fs.renameSync(metadata,metadata+'.saved');
      fs.writeFileSync(metadata,'other file');
    }
    if(change==='new-revision')f.library.write(db=>db.exec("UPDATE archive_state SET revision=revision+1 WHERE work_id='77'"));
    const bytes=fs.readFileSync(metadata);
    const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(receipt.id)).items[0];
    assert.notEqual(item.registration,'complete');
    assert.notEqual(state('77').revision,state('77').completed);
    assert.deepEqual(fs.readFileSync(metadata),bytes);
    assert.deepEqual(sent,[]);
  });
}

test('scoped archive does not adopt a new archive version while waiting for the file lock',async t=>{
  const {f,sent,file,state,scan}=await archiveSelection(t);
  const report=await scan();
  const metadata=file('77','metadata'),before=fs.readFileSync(metadata);
  const original=f.downloads.archive.reconcileArchive;
  f.downloads.archive.reconcileArchive=async options=>{
    f.library.write(db=>db.exec("INSERT INTO work_tags VALUES('77','later')"));
    return original(options);
  };
  const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
  const item=(await f.result(receipt.id)).items[0];
  assert.ok(item.issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
  assert.deepEqual(fs.readFileSync(metadata),before);
  assert.notEqual(state('77').revision,state('77').completed);
  assert.deepEqual(sent,[]);
});

test('scoped archive resumes with the original registration and no network after a restart',async t=>{
  const {f,scan,sent,state}=await archiveSelection(t);
  const report=await scan();
  const original=f.service.command.bind(f.service);
  f.service.command=(who,grant,command,prepared)=>{
    const receipt=original(who,grant,command,prepared);
    if(command.kind==='retry-repair')original(who,grant,{kind:'control-check',operationId:randomUUID(),
      entityVersion:0,payload:{id:receipt.id,action:'stop'}});
    return receipt;
  };
  const op=randomUUID(),payload={selection:repairSelection(report,[],'registration',true,1)};
  const receipt=await f.command('retry-repair',payload,op);
  assert.equal((await f.result(receipt.id)).state,'paused');
  await f.restart({reopenDownloads:true});
  assert.deepEqual(await f.command('retry-repair',payload,op),receipt);
  assert.equal((await f.result(receipt.id)).state,'paused');
  await f.command('control-check',{id:receipt.id,action:'resume'});
  const result=await f.result(receipt.id);
  assert.equal(result.items[0].registration,'complete');
  assert.equal(state('77').revision,state('77').completed);
  assert.notEqual(state('78').revision,state('78').completed);
  assert.deepEqual(sent,[]);
});

async function pendingRegistration(t,{lost=false,point='beforeFileWrite'}={}){
  let fail=true,requests=0,placed;
  const publications=[];
  const f=await fixture(t,{
    fileHook(name,info){
      if(!info.file?.endsWith('.json'))return;
      if(name==='afterFilePlacement'){
        publications.push(name);
        placed??=info;
      }
      if(name==='afterMetadataExchange')publications.push(name);
      if(fail && name===point)throw Object.assign(Error('fixture storage'),{code:'EIO'});
    },
    fetchAsset:async()=>{
      requests++;
      return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
    }
  });
  addAlbum(f);
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='77'"));
  if(point==='placed')f.downloads.store.db.exec(`
    CREATE TEMP TRIGGER fail_registration BEFORE INSERT ON media_files WHEN NEW.id='77:metadata'
    BEGIN SELECT RAISE(ABORT,'registration unavailable'); END;
  `);
  await f.command('enqueue-download',{workIds:['77'],selection:'missing'});
  await f.downloads.run();
  if(point==='placed')f.downloads.store.db.exec('DROP TRIGGER fail_registration');
  await f.command('control-download',{action:'pause',ids:null});
  const job=()=>f.library.read(db=>JSON.parse(db.prepare("SELECT body FROM download_manifests WHERE id='77'").get().body));
  assert.equal(job().state,'finalization-pending');
  assert.equal(job().filesComplete,true);
  const pending=f.downloads.store.pendingFileCommits('77');
  assert.deepEqual(pending.map(c=>[c.resourceId,c.stage]),point==='beforeFileWrite'?[]:
    [['77:metadata',point==='placed'?'placed':'verified']]);
  assert.deepEqual(publications,point==='beforeFileWrite'?[]:['afterFilePlacement']);
  assert.ok(!f.downloads.store.resources('77').some(i=>i.key==='metadata'));
  if(placed){
    const linked=point==='afterFilePlacement';
    assert.equal(fs.statSync(placed.file).nlink,linked?2:1);
    assert.equal(fs.existsSync(placed.staged),linked);
  }
  const file=key=>path.join(f.downloads.layout.media,f.downloads.store.resources('77').find(asset=>asset.key===key).relative_path);
  if(lost){
    const view=await f.query('list-works',{source:'all'});
    await f.command('mark-source-unavailable',{workId:'77',revision:view.revision});
    assert.equal(job().state,'unavailable');
  }
  fail=false;
  f.library.write(db=>db.exec('DELETE FROM download_auth'));
  const scan=async()=>f.result((await f.start('files',['77'])).id);
  return {f,job,scan,file,placed,publications,journal:pending[0],requests:()=>requests,storageFail:value=>{fail=value;}};
}

for(const point of ['beforeFileWrite','afterFilePlacement','afterStagingUnlink','placed'])for(const lost of [false,true]){
  test('scoped registration finishes only the original local job without download credentials, '+point+', unavailable='+lost,async t=>{
    const {f,job,scan,file,placed,publications,journal,requests}=await pendingRegistration(t,{lost,point});
    const prior=job(),asset=fs.statSync(file('image-0'),{bigint:true}).ino;
    const original=placed && fs.readFileSync(placed.file);
    const inode=placed && fs.statSync(placed.file,{bigint:true}).ino;
    const issues=await f.query('check-current',{stage:'registration'});
    assert.ok(issues.items.some(i=>i.workId==='77'));
    const report=await scan();
    assert.ok(report.items[0].issues.some(i=>i.jobId==='77'&&i.stage==='registration'));
    const payload={selection:repairSelection(report,['77'],'registration')},op=randomUUID();
    const receipt=await f.command('retry-repair',payload,op);
    const result=(await f.result(receipt.id)).items[0];
    assert.equal(result.registration,'complete');
    assert.equal(result.fileStatus,'complete');
    assert.equal(result.queued,false);
    assert.equal(result.sourceStatus,lost?'unavailable':'available');
    assert.equal(job().state,'complete');
    assert.equal(job().finalizationPending,false);
    assert.equal(job().instanceId,prior.instanceId);
    assert.equal(fs.statSync(file('image-0'),{bigint:true}).ino,asset);
    assert.deepEqual(fs.readFileSync(file('image-0')),image);
    const metadata=file('metadata'),bytes=fs.readFileSync(metadata);
    assert.equal(JSON.parse(bytes).workId,'77');
    assert.equal(JSON.parse(bytes).remoteState,result.sourceStatus);
    assert.equal(fs.statSync(metadata).nlink,1);
    assert.deepEqual(f.downloads.store.pendingFileCommits('77'),[]);
    if(placed){
      assert.equal(journal.body.jobInstanceId,prior.instanceId);
      assert.equal(f.downloads.store.fileCommit(journal.id,'77').stage,'registered');
      assert.equal(metadata,placed.file);
      assert.equal(fs.existsSync(placed.staged),false);
      if(!lost){
        assert.deepEqual(bytes,original);
        assert.equal(fs.statSync(metadata,{bigint:true}).ino,inode);
      }
    }
    assert.ok(!(await f.query('check-current',{stage:'registration'})).items.some(i=>i.workId==='77'));
    const history=await f.query('check-history-page',{id:receipt.id});
    assert.ok(history.items[0].issues.some(i=>i.stage==='registration'));
    assert.ok(!history.items[0].followUp.issues.some(i=>i.stage==='registration'));
    await f.restart({reopenDownloads:true});
    assert.deepEqual(await f.command('retry-repair',payload,op),receipt);
    assert.equal(job().state,'complete');
    assert.deepEqual(publications,placed && lost?['afterFilePlacement','afterMetadataExchange']:['afterFilePlacement']);
    const previous=await f.query('check-history-page',{id:report.id});
    assert.ok(previous.items[0].issues.some(i=>i.jobId==='77'&&i.stage==='registration'));
    assert.equal(requests(),1);
  });
}

for(const change of ['legacy','swapping','previous','discard','id','revision','owner','unrelated',
  'missing formal','same bytes','foreign stage']){
  test('scoped registration preserves the pending JSON and refuses '+change,async t=>{
    const {f,job,scan,placed,journal,publications,requests}=await pendingRegistration(t,{point:'afterFilePlacement'});
    const update=(sql,...args)=>f.library.write(db=>db.prepare(sql).run(...args,journal.id));
    // A legacy commit was never bound to this instance, even at inspection.
    if(change==='legacy')update("UPDATE file_commits SET body=json_remove(body,'$.jobInstanceId') WHERE id=?");
    if(change==='swapping')update("UPDATE file_commits SET stage='swapping' WHERE id=?");
    if(change==='previous')update("UPDATE file_commits SET body=json_set(body,'$.previous',json_object('missing',1)) WHERE id=?");
    if(change==='discard')update("UPDATE file_commits SET body=json_set(body,'$.discardPrevious',1) WHERE id=?");
    const report=await scan();
    let {file,staged}=placed;
    if(change==='id'){
      // Move the directory too, so the substituted commit is internally consistent.
      const id=randomUUID(),dir=path.join(path.dirname(staged),'..',id);
      fs.renameSync(path.dirname(staged),dir);
      staged=path.join(dir,path.basename(staged));
      update('UPDATE file_commits SET id=? WHERE id=?',id);
    }
    if(change==='revision')update('UPDATE file_commits SET revision=revision+1 WHERE id=?');
    if(change==='owner')update("UPDATE file_commits SET body=json_set(body,'$.jobInstanceId',?) WHERE id=?",randomUUID());
    if(change==='unrelated')update(`INSERT INTO file_commits
      SELECT ?,work_id,'77:audio','staged',json_object('jobId','audio:77','key','audio'),revision+1
      FROM file_commits WHERE id=?`,randomUUID());
    if(change==='foreign stage')fs.writeFileSync(staged+'.other','external');
    if(change==='missing formal')fs.unlinkSync(file);
    if(change==='same bytes'){
      fs.renameSync(file,file+'.saved');
      fs.copyFileSync(file+'.saved',file);
      assert.notEqual(fs.statSync(file,{bigint:true}).ino,fs.statSync(staged,{bigint:true}).ino);
    }
    const before=job(),pending=f.downloads.store.pendingFileCommits('77');
    const snapshot=name=>fs.existsSync(name)?[fs.statSync(name,{bigint:true}).ino,fs.readFileSync(name)]:null;
    const formal=snapshot(file),alias=snapshot(staged);
    const run=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(run.id)).items[0];
    assert.notEqual(item.registration,'complete');
    assert.notEqual(item.queued,true);
    assert.deepEqual(job(),before);
    assert.deepEqual(f.downloads.store.pendingFileCommits('77'),pending);
    assert.ok(!f.downloads.store.resources('77').some(i=>i.key==='metadata'));
    assert.deepEqual(snapshot(file),formal);
    assert.deepEqual(snapshot(staged),alias);
    if(change==='foreign stage')assert.equal(fs.readFileSync(staged+'.other','utf8'),'external');
    assert.deepEqual(publications,['afterFilePlacement']);
    assert.equal(requests(),1);
  });
}

for(const fault of ['lost final name','substituted alias','scope changed']){
  test('scoped registration protects both JSON names immediately before unlink: '+fault,async t=>{
    const {f,scan,job,placed,journal,requests}=await pendingRegistration(t,{point:'afterFilePlacement'});
    const report=await scan();
    const original=fs.readFileSync(placed.staged);
    const store=f.downloads.store;
    let hit=false;
    store.fileHook=(name,info)=>{
      if(name!=='beforeStagingUnlink' || info.file!==placed.file)return;
      hit=true;
      if(fault==='lost final name')fs.unlinkSync(placed.file);
      if(fault==='substituted alias'){
        fs.renameSync(placed.staged,placed.staged+'.held');
        fs.writeFileSync(placed.staged,'foreign');
      }
      if(fault==='scope changed')f.library.write(db=>db.prepare(
        'UPDATE file_commits SET revision=revision+1 WHERE id=?'
      ).run(journal.id));
    };
    const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(receipt.id)).items[0];
    assert.equal(hit,true);
    assert.notEqual(item.registration,'complete');
    assert.equal(job().state,'finalization-pending');
    assert.ok(!store.resources('77').some(r=>r.key==='metadata'));
    assert.equal(store.fileCommit(journal.id,'77').stage,'verified');
    if(fault==='substituted alias'){
      assert.equal(fs.readFileSync(placed.staged,'utf8'),'foreign');
      assert.deepEqual(fs.readFileSync(placed.staged+'.held'),original);
    }else assert.deepEqual(fs.readFileSync(placed.staged),original);
    assert.equal(fs.existsSync(placed.file),fault!=='lost final name');
    assert.equal(requests(),1);
  });
}

for (const fault of ['job replaced', 'journal advanced', 'extra link', 'storage']) {
  test('scoped registration rechecks linked JSON after removing its staging name: '+fault,async t=>{
    const lost=fault==='journal advanced';
    const {f,job,scan,placed,journal,requests,publications}=await pendingRegistration(t,{point:'afterFilePlacement',lost});
    const report=await scan();
    const original=fs.readFileSync(placed.file);
    await f.restart({reopenDownloads:true});
    const {store}=f.downloads;
    const prior=store.fileHook;
    let hits=0;
    store.fileHook=(name,info)=>{
      prior(name,info);
      if(name!=='afterStagingUnlink' || info.file!==placed.file)return;
      hits++;
      if(fault==='job replaced')f.library.write(db=>db.prepare(
        "UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='77'"
      ).run(randomUUID()));
      if(fault==='journal advanced')f.library.write(db=>db.prepare(
        'UPDATE file_commits SET revision=revision+1 WHERE id=?'
      ).run(journal.id));
      if(fault==='extra link')fs.linkSync(placed.file,placed.file+'.other');
    };
    if(fault==='storage')store.db.exec(`
      CREATE TEMP TRIGGER fail_recovery BEFORE INSERT ON media_files WHEN NEW.id='77:metadata'
      BEGIN SELECT RAISE(ABORT,'storage busy'); END;
    `);
    const run=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(run.id)).items[0];
    assert.equal(hits,1);
    assert.notEqual(item.registration,'complete');
    assert.equal(job().state,lost?'unavailable':'finalization-pending');
    if(lost){
      assert.equal(store.db.prepare("SELECT count(*) n FROM archive_failures WHERE work_id='77'").get().n,0);
      assert.equal(store.db.prepare("SELECT error FROM archive_state WHERE work_id='77'").get().error,null);
      assert.ok(item.issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    }
    assert.equal(store.fileCommit(journal.id,'77').stage,'verified');
    assert.equal(store.resources('77').some(row=>row.key==='metadata'),false);
    assert.equal(fs.existsSync(placed.staged),false);
    assert.deepEqual(fs.readFileSync(placed.file),original);
    if(fault==='extra link')assert.deepEqual(fs.readFileSync(placed.file+'.other'),original);
    if(fault==='storage'){
      store.db.exec('DROP TRIGGER fail_recovery');
      const fresh=await scan();
      const retry=await f.command('retry-repair',{selection:repairSelection(fresh,['77'],'registration')});
      assert.equal((await f.result(retry.id)).items[0].registration,'complete');
      assert.equal(job().state,'complete');
      assert.equal(store.fileCommit(journal.id,'77').stage,'registered');
    }
    assert.deepEqual(publications,['afterFilePlacement']);
    assert.equal(requests(),1);
  });
}

for(const change of ['missing','replaced','mismatch','hold','storage']){
  test('scoped registration keeps unresolved evidence on '+change,async t=>{
    const {f,job,scan,file,requests,storageFail}=await pendingRegistration(t);
    if(change==='mismatch')f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_set(body,'$.expected[0].identity','other') WHERE id='77'"));
    if(change==='hold')f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_set(body,'$.manualHold',1) WHERE id='77'"));
    const report=await scan();
    if(change==='missing')fs.renameSync(file('image-0'),file('image-0')+'.held');
    if(change==='storage')storageFail(true);
    if(change==='replaced')f.library.write(db=>db.prepare("UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='77'").run(randomUUID()));
    const before=job();
    const run=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(run.id)).items[0];
    assert.notEqual(item.registration,'complete');
    assert.deepEqual(job(),before);
    assert.equal(requests(),1);
    assert.ok(!f.downloads.store.resources('77').some(i=>i.key==='metadata'));
    if(change==='replaced')assert.ok(item.issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    if(change==='storage'){
      storageFail(false);
      const next=await scan();
      const retry=await f.command('retry-repair',{selection:repairSelection(next,['77'],'registration')});
      assert.equal((await f.result(retry.id)).items[0].registration,'complete');
      assert.equal(requests(),1);
    }
  });
}

function snapshot(file){
  const stat=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
  return stat && {identity:{dev:String(stat.dev),ino:String(stat.ino)},links:Number(stat.nlink),bytes:fs.readFileSync(file)};
}

function blockReplacement(f){
  f.downloads.store.db.exec(`
    CREATE TEMP TRIGGER fail_replacement BEFORE INSERT ON media_files WHEN NEW.id='77:metadata'
    BEGIN SELECT RAISE(ABORT,'registration unavailable'); END;
  `);
}

async function interruptedReplacement(t,{stage='swapping',lost=false}={}){
  let requests=0;
  const exchanges=[];
  const f=await fixture(t,{
    fileHook(name,info){
      if(name!=='afterMetadataExchange')return;
      exchanges.push(info);
      if(exchanges.length!==1)return;
      if(stage==='swapping')throw Object.assign(Error('fixture storage'),{code:'EIO'});
      blockReplacement(f);
    },
    fetchAsset:async()=>{
      requests++;
      return new Response(image,{headers:{'Content-Type':'image/png','Content-Length':String(image.length)}});
    }
  });
  addAlbum(f);
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='77'"));
  const job=()=>f.library.read(db=>JSON.parse(db.prepare("SELECT body FROM download_manifests WHERE id='77'").get().body));
  const asset=key=>f.downloads.store.resources('77').find(row=>row.key===key);
  const file=key=>path.join(f.downloads.layout.media,asset(key).relative_path);
  await f.command('enqueue-download',{workIds:['77'],selection:'missing'});
  await f.downloads.run();
  assert.equal(job().state,'complete');
  const metadata=file('metadata'),media=file('image-0'),old=snapshot(metadata),registered=asset('metadata');
  f.library.write(db=>db.exec("INSERT INTO work_tags VALUES('77','changed')"));
  await f.command('enqueue-download',{workIds:['77'],selection:'repair'});
  await f.downloads.run();
  await f.command('control-download',{action:'pause',ids:null});
  if(stage==='placed')f.downloads.store.db.exec('DROP TRIGGER fail_replacement');
  assert.equal(job().state,'finalization-pending');
  assert.equal(exchanges.length,1);
  const {displaced}=exchanges[0],pending=f.downloads.store.pendingFileCommits('77');
  assert.deepEqual(pending.map(c=>[c.resourceId,c.stage]),[['77:metadata',stage]]);
  const [journal]=pending;
  assert.ok(job().instanceId);
  assert.equal(journal.body.jobInstanceId,job().instanceId);
  assert.deepEqual(asset('metadata'),registered);
  assert.equal(journal.body.previous.revision,registered.revision);
  assert.deepEqual(journal.body.previous.identity,old.identity);
  assert.deepEqual(snapshot(displaced),old);
  assert.deepEqual(snapshot(metadata).identity,journal.body.identity);
  assert.deepEqual(JSON.parse(old.bytes).localTags,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(metadata)).localTags,['changed']);
  if(lost){
    const view=await f.query('list-works',{source:'all'});
    await f.command('mark-source-unavailable',{workId:'77',revision:view.revision});
    assert.equal(job().state,'unavailable');
  }
  f.library.write(db=>db.exec('DELETE FROM download_auth'));
  const scan=async()=>f.result((await f.start('files',['77'])).id);
  return {f,job,scan,metadata,displaced,media,journal,exchanges,requests:()=>requests};
}

for(const stage of ['swapping','placed'])for(const lost of [false,true]){
  test('replacement registration resumes '+stage+' offline, unavailable='+lost,async t=>{
    const {f,job,scan,metadata,displaced,media,journal,exchanges,requests}=await interruptedReplacement(t,{stage,lost});
    const original=snapshot(media),placed=snapshot(metadata),old=snapshot(displaced);
    const report=await scan();
    assert.ok(report.items[0].issues.some(i=>i.jobId==='77'&&i.stage==='registration'));
    const payload={selection:repairSelection(report,['77'],'registration')},op=randomUUID();
    await f.restart({reopenDownloads:true});
    assert.deepEqual(snapshot(displaced),old);
    assert.deepEqual(snapshot(metadata),placed);
    const receipt=await f.command('retry-repair',payload,op);
    const result=(await f.result(receipt.id)).items[0];
    assert.equal(result.registration,'complete');
    assert.equal(result.fileStatus,'complete');
    assert.equal(result.queued,false);
    assert.equal(result.sourceStatus,lost?'unavailable':'available');
    assert.equal(job().state,'complete');
    assert.equal(job().finalizationPending,false);
    assert.equal(job().instanceId,journal.body.jobInstanceId);
    assert.equal(f.downloads.store.fileCommit(journal.id,'77').stage,'registered');
    assert.deepEqual(f.downloads.store.cleanupFileCommits('77'),[]);
    assert.equal(fs.existsSync(displaced),false);
    const final=snapshot(metadata),info=JSON.parse(final.bytes);
    assert.equal(final.links,1);
    assert.equal(info.remoteState,result.sourceStatus);
    assert.deepEqual(info.localTags,['changed']);
    if(lost)assert.notDeepEqual(final.identity,placed.identity);
    else assert.deepEqual(final,placed);
    await f.restart({reopenDownloads:true});
    assert.deepEqual(await f.command('retry-repair',payload,op),receipt);
    assert.deepEqual(snapshot(metadata),final);
    assert.deepEqual(snapshot(media),original);
    assert.equal(exchanges.length,lost?2:1);
    assert.equal(requests(),1);
    const history=await f.query('check-history-page',{id:receipt.id});
    assert.ok(history.items[0].issues.some(i=>i.stage==='registration'));
    assert.equal(history.items[0].followUp.registration,'complete');
    const previous=await f.query('check-history-page',{id:report.id});
    assert.ok(previous.items[0].issues.some(i=>i.jobId==='77'&&i.stage==='registration'));
  });
}

for(const change of ['missing old','same bytes old','same bytes new','extra link old','extra link new',
  'journal revision','job instance','legacy journal','foreign stage','registration failure',
  'before exchange','other resource','old revision']){
  test('replacement registration preserves evidence on '+change,async t=>{
    const {f,job,scan,metadata,displaced,media,journal,exchanges,requests}=await interruptedReplacement(t);
    const {store}=f.downloads;
    const update=sql=>f.library.write(db=>db.prepare(sql).run(journal.id));
    if(change==='legacy journal')update("UPDATE file_commits SET body=json_remove(body,'$.jobInstanceId') WHERE id=?");
    if(change==='old revision')update("UPDATE file_commits SET body=json_set(body,'$.previous.revision',-1) WHERE id=?");
    if(change==='other resource')fs.writeFileSync(media,'unexpected');
    if(change==='before exchange'){
      fs.renameSync(metadata,metadata+'.new');
      fs.renameSync(displaced,metadata);
      fs.renameSync(metadata+'.new',path.join(path.dirname(displaced),'payload.json'));
    }
    const report=await scan();
    const target=change.endsWith('new')?metadata:displaced;
    const held=f.file+'.held',foreign=path.join(path.dirname(displaced),'foreign.json');
    if(change==='missing old')fs.renameSync(displaced,held);
    if(change.startsWith('same bytes')){
      fs.renameSync(target,held);
      fs.copyFileSync(held,target);
      assert.notDeepEqual(snapshot(target).identity,snapshot(held).identity);
    }
    if(change.startsWith('extra link'))fs.linkSync(target,held);
    if(change==='foreign stage')fs.writeFileSync(foreign,'external');
    if(change==='journal revision')update('UPDATE file_commits SET revision=revision+1 WHERE id=?');
    if(change==='job instance')f.library.write(db=>db.prepare(
      "UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='77'"
    ).run(randomUUID()));
    if(change==='registration failure')blockReplacement(f);
    const evidence=()=>[job(),store.fileCommits('77'),store.resources('77'),...[metadata,media,displaced,held,foreign,path.join(path.dirname(displaced),'payload.json')].map(snapshot)];
    const before=evidence();
    const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
    const item=(await f.result(receipt.id)).items[0];
    assert.notEqual(item.registration,'complete');
    assert.notEqual(item.queued,true);
    assert.deepEqual(evidence(),before);
    assert.equal(exchanges.length,1);
    assert.equal(requests(),1);
  });
}

for(const event of ['beforeDisplacedCleanup','afterDisplacedCleanup','new version','foreign','different old']){
  test('replacement registration rechecks the original pending disposal: '+event,async t=>{
    const {f,scan,job,metadata,displaced,journal,exchanges,requests}=await interruptedReplacement(t,{lost:true});
    const run=async()=>{
      const report=await scan();
      const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'registration')});
      return (await f.result(receipt.id)).items[0];
    };
    const store=f.downloads.store,old=snapshot(displaced),current=snapshot(metadata);
    const hook=store.fileHook;
    let hit=0;
    store.fileHook=(name,info)=>{
      hook(name,info);
      if(name!==(event==='afterDisplacedCleanup'?event:'beforeDisplacedCleanup'))return;
      hit++;
      if(event==='new version')f.library.write(db=>db.prepare(
        'UPDATE file_commits SET revision=revision+1 WHERE id=?').run(journal.id));
      else if(event==='foreign')fs.writeFileSync(displaced+'.other','unexpected');
      else if(event==='different old'){
        fs.renameSync(displaced,f.file+'.saved');
        fs.writeFileSync(displaced,'foreign');
      }else throw Object.assign(Error('storage busy'),{code:'EIO'});
    };
    const item=await run();
    assert.equal(hit,1);
    assert.notEqual(item.registration,'complete');
    assert.equal(job().state,'unavailable');
    assert.deepEqual(snapshot(metadata),current);
    assert.equal(store.fileCommit(journal.id,'77').body.discardPrevious,true);
    if(event==='afterDisplacedCleanup')assert.equal(snapshot(displaced),undefined);
    else if(event==='different old')assert.equal(fs.readFileSync(displaced,'utf8'),'foreign');
    else assert.deepEqual(snapshot(displaced),old);
    if(event==='new version'){
      assert.ok(item.issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    }else{
      await f.restart({reopenDownloads:true});
      const again=await run();
      if(event==='foreign'||event==='different old'){
        assert.notEqual(again.registration,'complete');
        assert.deepEqual(snapshot(metadata),current);
        if(event==='foreign')assert.equal(fs.readFileSync(displaced+'.other','utf8'),'unexpected');
        else assert.equal(fs.readFileSync(displaced,'utf8'),'foreign');
      }else{
        assert.equal(again.registration,'complete');
        assert.equal(job().state,'complete');
        assert.equal(fs.existsSync(displaced),false);
        assert.deepEqual(f.downloads.store.cleanupFileCommits('77'),[]);
        assert.equal(JSON.parse(fs.readFileSync(metadata)).remoteState,'unavailable');
        assert.equal(exchanges.length,2);
      }
    }
    assert.equal(requests(),1);
  });
}

test('maintenance view negotiation leaves legacy summaries intact and opening the live view has no side effects',async t=>{
  const f=await fixture(t);
  f.library.write(db=>db.exec("INSERT INTO maintenance_cover_failures(work_id) VALUES('11')"));
  const legacy=await f.query('check-history');
  assert.equal(legacy.problems.cover,1);
  assert.equal(legacy.maintenanceViews,undefined);
  const overview=await f.query('check-history',{views:1});
  assert.equal(overview.maintenanceViews,1);
  assert.equal(overview.problems,undefined);
  assert.equal(overview.items.length,0);
  const current=await f.query('check-current',{stage:'cover'});
  assert.equal(current.count,1);
  assert.equal(current.items[0].workId,'11');
  assert.deepEqual(await f.query('check-history'),legacy);
  assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM download_jobs').get().n),0);
});

test('work diagnostics separate first evidence from later results and report only safe retry conditions',async t=>{
  const f=await fixture(t);
  const secret='fixture-secret';
  const when='2026-12-14T07:08:09.000Z';
  f.library.write(db=>{
    db.prepare("UPDATE works SET body=json_set(body,'$.sourceStatus',json(?),'$.sourceAttempt',json(?)) WHERE id='11'")
      .run(JSON.stringify({state:'available',method:'platform',checkedAt:when,reason:secret}),
        JSON.stringify({state:'unknown',method:'platform',code:'SOURCE_AUTH',checkedAt:when,reason:secret}));
    const addRun=db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created,version) VALUES(?,?,'repair','complete',123,7)");
    const addItem=db.prepare("INSERT INTO maintenance_items(run,ordinal,work_id,target_version,result) VALUES(?,0,'11',?,?)");
    addRun.run('scoped','family');
    addRun.run('not-ours','other');
    addItem.run('not-ours',1,JSON.stringify({bytes:8675309}));
    addItem.run('scoped',1,JSON.stringify({
      workId:'11',observedAt:when,updatedAt:'2026-12-15T07:08:09.000Z',
      atCheck:{workId:'11',issues:[{stage:'files',code:'NAS_FILE_MISSING',key:'image-3',reason:secret}],
        verified:3,bytes:44,fileStatus:'pending',sourceStatus:'available',private:secret},
      fileStatus:'complete',sourceStatus:'available',verified:5,bytes:85,issues:[],
      jobs:[{id:'11',state:'complete',instanceId:secret},{id:'12',state:'failed'}],
      jobInstances:{11:secret},checkedJobs:[{id:'11',proof:secret}],checkedArchive:secret,
      checkedCleanup:[secret],raw:'https://host.invalid/file?token='+secret
    }));
    db.exec("INSERT INTO maintenance_file_state VALUES('11','partial')");
    db.prepare("INSERT INTO archive_state(work_id,revision,error) VALUES('11',4,?) ON CONFLICT(work_id) DO UPDATE SET revision=4,error=excluded.error").run(secret);
    db.prepare("INSERT INTO archive_failures(work_id,revision,stage,code,scope,tickets,occurrences,first_at,last_at) VALUES('11',4,'publication','ENOSPC','storage',?,3,100,400)").run(JSON.stringify([secret]));
    db.prepare("INSERT INTO archive_failures(work_id,revision,stage,code,scope,tickets,occurrences,last_at) VALUES('11',2,?,?,'unknown','[]',1,200)").run(secret,secret);
    db.exec("INSERT INTO download_jobs VALUES('audio:11','11','waiting-rate')");
  });
  const result=await f.query('work-diagnostic',{workId:'11'});
  assert.equal(result.format,1);
  assert.equal(result.checks.length,1);
  const entry=result.checks[0];
  assert.equal(entry.observedAt,when);
  assert.equal(entry.phase,'follow-up');
  assert.equal(entry.atCheck.issues[0].key,'image-3');
  assert.equal(entry.atCheck.fileStatus,'pending');
  assert.equal(entry.atCheck.bytes,44);
  assert.equal(entry.fileStatus,'complete');
  assert.equal(entry.bytes,85);
  assert.deepEqual(entry.jobs,[{id:'11',scope:'media',state:'complete'}]);
  assert.equal(result.sourceStatus,'available');
  assert.equal(result.sourceAttempt.code,'SOURCE_AUTH');
  assert.match(result.sourceAttempt.retryWhen,/账号|登录/);
  assert.equal(result.archive.state,'failed');
  assert.equal(result.archive.failures[0].code,'ENOSPC');
  assert.equal(result.archive.failures[0].lastAt,400);
  assert.equal(result.archive.failures[0].occurrences,3);
  assert.match(result.archive.failures[0].retryWhen,/空间/);
  assert.equal(result.archive.failures[1].code,'UNKNOWN');
  assert.match(result.stages.find(i=>i.stage==='download').retryWhen,/限流/);
  assert.ok(result.stages.some(i=>i.stage==='files'));
  assert.doesNotMatch(JSON.stringify(result),/fixture-secret|private-token|https?:|8675309|checkedJobs|jobInstances|instanceId|not-ours|scoped|host\.invalid/);
});

test('diagnostic legacy and malformed observations cannot smuggle credentials, timestamps or unrelated jobs',async t=>{
  const f=await fixture(t);
  const secret='do-not-export';
  f.library.write(db=>{
    const add=db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,'family',?,'complete',13)");
    const row=db.prepare("INSERT INTO maintenance_items(run,ordinal,work_id,target_version,result) VALUES(?,0,'11',0,?)");
    for(const [i,value] of [null,{atCheck:{issues:[{stage:secret,code:secret,reason:secret}],sourceStatus:secret},
      observedAt:secret,updatedAt:secret,jobs:[{id:'audio:12',state:'failed'},{id:'11',state:secret}],
      issues:[null,{stage:'files',code:[secret],key:['video'],reason:secret},{stage:'cleanup',code:'NAS_CLEANUP_PENDING',cleanupStep:secret}],
      registration:secret,sourceStatus:secret,fileStatus:secret,bytes:-100,verified:-2}].entries()){
      add.run(String(i),secret);row.run(String(i),JSON.stringify(value));
    }
  });
  const result=await f.query('work-diagnostic',{workId:'11'});
  assert.equal(result.checks.length,2);
  for(const item of result.checks){
    assert.equal(item.phase,'legacy');
    assert.equal(item.observedAt,null);
    assert.equal(item.retired,true);
    assert.equal(item.verified,undefined);
    assert.equal(item.bytes,undefined);
  }
  assert.doesNotMatch(JSON.stringify(result),/do-not-export|private-token|https?:|audio:12|\["video"\]/);
});

test('work diagnostics isolate foreign result and atCheck identities while keeping legacy evidence',async t=>{
  const f=await fixture(t);
  const when='2026-12-14T07:08:09.000Z';
  const source={state:'available',checkedAt:when,method:'platform'};
  const foreign={workId:'12',bytes:8675309,verified:99,fileStatus:'failed',sourceStatus:'unavailable',
    issues:[{stage:'source',code:'SOURCE_UNAVAILABLE'}],observedAt:when};
  f.library.write(db=>{
    db.prepare("UPDATE works SET body=json_set(body,'$.sourceStatus',json(?)) WHERE id='11'").run(JSON.stringify(source));
    const run=db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,'family','repair','complete',?)");
    const item=db.prepare("INSERT INTO maintenance_items(run,ordinal,work_id,target_version,result) VALUES(?,0,'11',1,?)");
    for(const [i,value] of [
      {bytes:3,verified:1,fileStatus:'complete'},
      {...foreign,workId:11},
      {...foreign,atCheck:{workId:'11',bytes:4}},
      {workId:'11',bytes:5,fileStatus:'complete',observedAt:when,atCheck:foreign,updatedAt:when}
    ].entries()){
      run.run(String(i),i);
      item.run(String(i),JSON.stringify(value));
    }
  });
  const report=await f.query('work-diagnostic',{workId:'11'});
  const [mixed,other,numeric,legacy]=report.checks;
  assert.deepEqual(report.sourceEvidence,source);
  assert.equal(mixed.bytes,5);
  assert.equal(mixed.fileStatus,'complete');
  for(const row of [mixed,other,numeric]){
    assert.equal(row.phase,'legacy');
    assert.equal(row.observedAt,null);
    assert.equal(row.atCheck,undefined);
    assert.equal(row.updatedAt,undefined);
    assert.deepEqual(row.issues,[]);
  }
  for(const row of [other,numeric]){
    assert.equal(row.bytes,undefined);
    assert.equal(row.verified,undefined);
    assert.equal(row.fileStatus,'unknown');
    assert.equal(row.sourceStatus,'unknown');
  }
  assert.equal(legacy.bytes,3);
  assert.equal(legacy.verified,1);
  assert.equal(legacy.fileStatus,'complete');
  assert.doesNotMatch(JSON.stringify(report),/8675309|SOURCE_UNAVAILABLE/);
});

test('work diagnostics bound old attempts and archive evidence and include only the current manifest cause',async t=>{
  const f=await fixture(t);
  f.library.write(db=>{
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<53)
      INSERT INTO maintenance_runs(id,account,kind,state,created) SELECT 'run-'||i,'family','files','complete',i FROM n;
      INSERT INTO maintenance_items(run,ordinal,work_id,result) SELECT id,0,'11','{}' FROM maintenance_runs;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<22)
      INSERT INTO archive_failures(work_id,revision,stage,code,scope,tickets,occurrences,last_at)
        SELECT '11',i,'registration','NAS_FILE_MISSING','work','[]',1,i FROM n;
      UPDATE archive_failures SET resolution='verified' WHERE revision=22;
      INSERT INTO download_jobs VALUES('11','11','failed');
      INSERT INTO download_manifests VALUES('11','11','{"id":"11","workId":"11","state":"failed","reason":{"code":"NAS_HASH_MISMATCH","message":"private-token"}}',0);`);
  });
  const get=()=>f.query('work-diagnostic',{workId:'11'});
  const d=await get();
  assert.equal(d.hasMoreChecks,true);
  assert.equal(d.checks.length,50);
  assert.equal(d.checks[0].time,53);
  assert.equal(d.checks.at(-1).time,4);
  assert.equal(d.archive.hasMore,true);
  assert.equal(d.archive.failures.length,20);
  assert.equal(d.archive.failures[0].revision,21);
  assert.equal(d.stages.find(i=>i.stage==='download').causeCode,'NAS_HASH_MISMATCH');
  assert.doesNotMatch(JSON.stringify(d),/private-token|run-53/);
  f.library.write(db=>db.exec("UPDATE download_manifests SET body=json_set(body,'$.workId','12') WHERE id='11'"));
  assert.equal((await get()).stages.find(i=>i.stage==='download').causeCode,undefined);
});

test('work diagnostics follow a real queued repair without rewriting the first observation or exposing its identity',async t=>{
  const {f,scan,job}=await failedAlbum(t);
  const report=await scan();
  const receipt=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
  await f.result(receipt.id);
  const read=async()=> (await f.query('work-diagnostic',{workId:'77'})).checks.find(c=>c.kind==='repair');
  const queued=await read();
  assert.equal(queued.phase,'follow-up');
  assert.ok(queued.atCheck.issues.some(i=>i.code==='NAS_DOWNLOAD_FAILED'));
  assert.equal(queued.jobs[0].state,'queued');
  await f.command('control-download',{action:'resume',ids:null});
  await f.downloads.run();
  const end=await read();
  assert.deepEqual(end.atCheck,queued.atCheck);
  assert.equal(end.observedAt,queued.observedAt);
  assert.ok(Date.parse(end.updatedAt)>=Date.parse(queued.updatedAt));
  assert.equal(end.jobs[0].state,'complete');
  assert.ok(!JSON.stringify(end).includes(job('77').instanceId));
  await f.restart({reopenDownloads:true});
  assert.deepEqual(await read(),end);
});

test('bounded mixed files and cleanup in the same synthetic report',{timeout:30000},async t=>{
  const requests=[],entered=Promise.withResolvers(),release=Promise.withResolvers();
  const video=fs.readFileSync(new URL('./fixtures/media-preview.mp4',import.meta.url));
  const f=await fixture(t,{fetchAsset:async url=>{
    const key=new URL(url).pathname.slice(1);
    requests.push(key);
    if(key==='cancel'){
      entered.resolve();
      await release.promise;
      return new Response(null,{status:503});
    }
    return new Response(key==='video'?video:image,{headers:{'Content-Type':key==='video'?'video/mp4':'image/png'}});
  }});
  const photos=(id,n)=>({id,name:id,type:'images',remoteState:'available',
    images:Array.from({length:n},(_,index)=>({index,urls:['https://p3.douyinpic.com/'+(id==='79'?'cancel':'img-'+index)]}))});
  const clip={id:'78',name:'78',type:'video',remoteState:'available',
    videoUrls:['https://v3.douyinvod.com/video'],coverUrls:['https://p3.douyinpic.com/cover']};
  f.library.write(db=>{
    const put=db.prepare('INSERT INTO works VALUES(?,?,?)');
    for(const w of [photos('77',8),clip,photos('79',1)])put.run(w.id,w.name,JSON.stringify(w));
  });
  const file=(id,key)=>path.join(f.downloads.layout.media,f.downloads.store.resources(id).find(r=>r.key===key).relative_path);
  const job=id=>f.library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body));
  const enqueue=ids=>f.command('enqueue-download',{workIds:ids,selection:'missing'});
  await enqueue(['77','78']);
  await f.downloads.run();
  for(const id of ['77','78'])assert.equal(job(id).state,'complete');
  await enqueue(['79']);
  const running=f.downloads.run();
  await entered.promise;
  const stage=f.downloads.store.fileCommits('79')[0];
  const foreign=path.join(f.downloads.layout.staging,'commits',stage.id,'user-file');
  fs.writeFileSync(foreign,'foreign');
  try{await f.command('control-download',{action:'cancel',ids:['79']});}finally{release.resolve();}
  await running;
  await f.command('control-download',{action:'pause',ids:null});
  assert.equal(job('79').cleanupPending,true);
  const saved=[];
  const original=(id,key,gap)=>{
    const target=file(id,key);
    if(gap)fs.renameSync(target,target+'.held');
    else saved.push([target,fs.statSync(target,{bigint:true}).ino,fs.readFileSync(target)]);
  };
  for(let i=0;i<8;i++)original('77','image-'+i,[1,4,7].includes(i));
  original('78','video',false);
  original('78','cover',true);
  f.library.write(db=>db.exec("INSERT INTO work_tags VALUES('77','updated'),('78','updated')"));
  requests.length=0;
  const scan=async ids=>f.result((await f.start('files',ids)).id);
  const report=await scan(['77','78','79']);
  assert.ok(report.items.find(i=>i.workId==='79').issues.some(i=>i.code==='NAS_CLEANUP_PENDING'));
  assert.deepEqual(report.items.find(i=>i.workId==='77').issues.filter(i=>i.stage==='files').map(i=>i.key),
    ['image-1','image-4','image-7']);
  const selected={selection:repairSelection(report,['77','78'],'files')};
  const op=randomUUID();
  const receipt=await f.command('retry-repair',selected,op);
  const planned=await f.result(receipt.id);
  assert.equal(planned.items.length,2);
  assert.deepEqual(requests,[]);
  await f.restart({reopenDownloads:true});
  assert.deepEqual(await f.command('retry-repair',selected,op),receipt);
  await f.command('control-download',{action:'resume',ids:null});
  await f.downloads.run();
  const done=await f.result(receipt.id);
  assert.equal(done.pendingJobs,0);
  assert.equal(done.items.length,2);
  assert.deepEqual(requests.toSorted(),['cover','img-1','img-4','img-7']);
  assert.ok(done.items.every(r=>r.fileStatus==='complete' && r.registration==='complete'));
  for(const [filename,ino,data] of saved){
    assert.equal(fs.statSync(filename,{bigint:true}).ino,ino);
    assert.deepEqual(fs.readFileSync(filename),data);
  }
  for(const id of ['77','78'])assert.deepEqual(JSON.parse(fs.readFileSync(file(id,'metadata'))).localTags,['updated']);
  assert.equal(job('79').cleanupPending,true);
  const clean=async()=>{const fresh=await scan(['79']);return f.result((await f.command('retry-repair',{selection:repairSelection(fresh,['79'],'cleanup')})).id);};
  await clean();
  assert.equal(fs.readFileSync(foreign,'utf8'),'foreign');
  assert.equal(job('79').cleanupPending,true);
  fs.renameSync(foreign,path.join(f.downloads.layout.media,'outside.txt'));
  await clean();
  assert.equal(job('79').cleanupPending,false);
  assert.equal(job('79').state,'cancelled');
  assert.equal(requests.length,4);
  assert.equal(saved.length,6);
  assert.equal(fs.readFileSync(path.join(f.downloads.layout.media,'outside.txt'),'utf8'),'foreign');
  const history=await f.query('check-history-page',{id:report.id});
  assert.deepEqual(history.items.map(i=>i.issues.map(issue=>issue.code)),
    report.items.map(i=>i.issues.map(issue=>issue.code)));
});

test('work diagnostic flags require a corresponding manifest and actual pending status',async t=>{
  const f=await fixture(t);
  const base={id:'11',workId:'11',state:'unavailable',cleanupPending:true,finalizationPending:true};
  f.library.write(db=>{
    db.exec("UPDATE works SET body=json_set(body,'$.sourceStatus',json('{\"state\":\"available\",\"method\":\"platform\"}')) WHERE id='11'");
    db.exec("INSERT INTO download_jobs VALUES('11','11','unavailable')");
  });
  for(const [work,fields,expected] of [
    ['11',{},['cleanup','registration']],
    ['11',{cleanupPending:1,finalizationPending:1},['cleanup','registration']],
    ['12',{},['download']],
    ['11',{workId:'12'},['download']],
    ['11',{workId:11},['download']],
    ['11',{id:11},['download']],
    ['11',{id:'audio:11'},['download']],
    ['11',{state:'queued'},['download']],
    ['11',{cleanupPending:'false',finalizationPending:'false'},['download']]
  ]){
    const body=JSON.stringify({...base,...fields});
    f.library.write(db=>db.prepare("INSERT OR REPLACE INTO download_manifests VALUES('11',?,?,0)").run(work,body));
    const report=await f.query('work-diagnostic',{workId:'11'});
    assert.deepEqual(report.stages.filter(i=>i.jobId==='11').map(i=>i.stage).sort(),expected);
    assert.equal(f.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE id='11'").get().body),body);
  }
});

test('whole rollback of a repair enqueue leaves no linked job or second savepoint rollback',async t=>{
  const {f,job,scan,sent}=await failedAlbum(t);
  const before=job('77');
  const report=await scan();
  const exec=DatabaseSync.prototype.exec;
  let started=0,staleRollback=0;
  const trap=t.mock.method(DatabaseSync.prototype,'exec',function(sql,...args){
    if(sql==='SAVEPOINT maintenance_enqueue'&&started++===0){
      exec.call(this,"CREATE TEMP TRIGGER stop_link BEFORE INSERT ON maintenance_queue_links BEGIN SELECT RAISE(ROLLBACK,'repair interrupted'); END");
    }
    if(sql.startsWith('ROLLBACK TO maintenance_enqueue')&&!this.isTransaction)staleRollback++;
    return exec.call(this,sql,...args);
  });
  try{
    const run=await f.command('retry-repair',{selection:repairSelection(report,['77'],'download')});
    const outcome=await f.result(run.id);
    assert.equal(started,1);
    assert.equal(outcome.state,'failed');
    assert.deepEqual(job('77'),before);
    assert.equal(f.library.read(db=>db.prepare('SELECT count(*) n FROM maintenance_queue_links WHERE run=?').get(run.id).n),0);
    assert.equal(staleRollback,0);
  }finally{trap.mock.restore();}
  const second=await scan();
  const retry=await f.command('retry-repair',{selection:repairSelection(second,['77'],'download')});
  assert.equal((await f.result(retry.id)).pendingJobs,1);
  assert.equal(job('77').instanceId,before.instanceId);
  assert.deepEqual(sent,[]);
});
