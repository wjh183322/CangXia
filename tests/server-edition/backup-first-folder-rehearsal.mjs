// T02. Explicit offline exercise. Accept size and optional --hints or
// 65, 500 or 1000 --tail=19500 [--trace] [--registered], never a path,
// endpoint or account. Both PNGs and Douyin-shaped pages are generated here.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {albums,picture} from './album-budget-fixture.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import {createBackupService} from '../../server/backup-service.mjs';
import {createSessionService} from '../../server/session.mjs';
import {parseSourcePage} from '../../server/source-parser.mjs';

const size=Number(process.argv[2]??65);
const hints=process.argv.length===4&&process.argv[3]==='--hints';
const prior=process.argv[3]?.match(/^--tail=(0|5000|10000|15000|19500)$/);
const trace=process.argv[4]==='--trace';
const registered=process.argv[4+Number(trace)]==='--registered';
const tail=prior?(await import('./backup-tail.mjs')).tailProbe(Number(prior[1]),trace,registered):null;
assert.ok((process.argv.length<=3||hints||tail&&[65,500,1000].includes(size)&&process.argv.length===4+Number(trace)+Number(registered))&&[65,500,1000,2000,20000].includes(size));
const trial=hints?await (await import('./catalogue-hint-backup.mjs')).backupHints():null;
const spare=()=>{const s=fs.statfsSync(os.tmpdir());return s.bavail*s.bsize;};
assert.ok(spare()>1024**3+size*128*1024,'insufficient temporary space');
const uid='42',desktop={uid,authEpoch:randomUUID()},held=Promise.withResolvers();
const started=performance.now(),elapsed=()=>Math.round(performance.now()-started);
let now=Date.parse('2026-12-01T02:59Z'),round=1,active,alarm,ready,service,session,interrupted;
const cursors=[[],[]];
const source={
  account:()=>active??desktop,
  async recoverForRead(session){
    assert.equal(session.uid,uid);
    const account=active={uid,authEpoch:randomUUID()};
    session.signal.addEventListener('abort',()=>{if(active===account)active=undefined;},{once:true});
    return account;
  },
  async readSourcePage({source,cursor,count,signal}){
    assert.equal(source.id,'77');
    const start=Number(cursor),end=Math.min(size,start+count);
    cursors[round-1].push(start);
    if(!interrupted && start>0){
      interrupted=signal;
      await held.promise; // Return the old page late, after ownership changes.
    }
    return parseSourcePage({source,inputCursor:cursor,status:200,observedAt:new Date(now).toISOString(),
      text:JSON.stringify({aweme_list:f.works.slice(start,end).map(w=>({aweme_id:w.id,item_title:w.name,
        author:{uid:'55',nickname:'fixture'},images:w.images.map(i=>({url_list:i.urls}))})),
        cursor:end<size?String(end):'0',has_more:end<size})});
  }
};
const readers=new WeakSet();
let readCalls=0,opened=0,readMs=0;
function instrument(dbLibrary){
  return {...dbLibrary,
  ...(tail&&{write:fn=>tail.timed('libraryWrite',()=>dbLibrary.write(fn)),
    commitWrite:(db,fn)=>tail.timed('workerCommit',()=>dbLibrary.commitWrite(db,fn)),
    ...(dbLibrary.writeBackupResult&&{writeBackupResult:(store,fn)=>
      tail.timed('resultWrite',()=>dbLibrary.writeBackupResult(store,fn))})}),
  read(fn,owner){
    const start=performance.now();
    try{
      const measured=db=>{
        readCalls++;
        if(!readers.has(db)){readers.add(db);opened++;}
        return fn(db);
      };
      return tail?tail.read(dbLibrary,measured,owner):dbLibrary.read(measured,owner);
    }finally{readMs+=performance.now()-start;}
  }};
}
const f=albums({sizes:Array(size).fill(1),capacity:6,
  openVolume:trial?.open,fetch:trial?()=>trial.transfer(f):undefined,
  factory:options=>(trial?.create??createDownloads)({...options,library:instrument(options.library),source})});
let library=instrument(f.library),seeded=0;
const ids=f.works.map(row=>row.id);
const count=table=>f.d.store.db.prepare('SELECT count(*) n FROM '+table).get().n;
const firstReceipt=()=>f.d.store.db.prepare('SELECT receipt FROM backup_blocks WHERE ordinal=0 ORDER BY rowid LIMIT 1').get()?.receipt;
const stats=()=>({size,ms:elapsed(),round,phase:service?.status().state,pages:cursors[round-1].length,
  admitted:count('backup_items'),requests:f.calls.length,completed:count("download_jobs WHERE state='complete'")-seeded,
  recorded:count('backup_latest'),registration:count("backup_items WHERE state='register'"),
  verified:count("backup_items WHERE state='verified'"),rssMiB:Math.ceil(process.memoryUsage.rss()/1048576)});
let checkedAt=0,lastMovement=0,lastSignature='';
function checkpoint(force=false){
  if(!force && elapsed()-checkedAt<30000)return;
  const row=stats();
  const signature=[row.round,row.pages,row.admitted,row.requests,row.completed,row.recorded,row.registration,row.verified].join(',');
  checkedAt=row.ms;
  if(signature!==lastSignature){lastMovement=row.ms;lastSignature=signature;}
  console.log(JSON.stringify(row));
  assert.ok(row.ms-lastMovement<600000,'no progress for ten minutes');
  assert.ok(spare()>512*1024**2,'temporary volume running low');
}
function schedule(fn,ms){
  assert.equal(alarm,undefined);
  const item=alarm={fn,ms};
  ready?.resolve();
  return ()=>{if(alarm===item)alarm=undefined;};
}
async function restart(reopenDownloads=false){
  await service?.close();
  if(reopenDownloads){
    if(trial){
      await trial.reopen(f);
      library=instrument(f.library);
    }else await f.reopen();
  }
  service=createBackupService({library,source,downloads:f.d,now:()=>now,readDelay:0,schedule,
    ownsWorker:()=>f.d.store.ownsWorker()});
  await service.start();
}
async function tick(){
  assert.ok(alarm,'missing service alarm');
  const {fn,ms}=alarm;
  alarm=undefined;ready=Promise.withResolvers();now+=ms;
  fn();
  const timer=setTimeout(()=>ready.reject(Error('alarm did not settle')),120000);
  try{await ready.promise;}finally{clearTimeout(timer);ready=undefined;}
}
async function untilState(wanted){
  while(service.status().state!==wanted){
    const {state}=service.status();
    assert.ok(!['complete','closed','login','review','stopped','failed','verification','limited','paused'].includes(state),
      'unexpected state '+state+' waiting for '+wanted);
    checkpoint();
    if(state==='reading'||state==='idle')await delay(40);
    await tick();
  }
  checkpoint(true);
}
function verifyRound(){
  const db=f.d.store.db;
  assert.equal(count('download_jobs'),size+(tail?.count??0));
  assert.equal(count('backup_items'),size);
  assert.equal(count('backup_latest'),size);
  assert.equal(count("backup_items WHERE state='verified' AND owns_transfer=0"),size);
  assert.equal(count('backup_pending_refs'),0);
  assert.equal(count('backup_blocks WHERE receipt IS NOT NULL'),Math.ceil(size/64));
  assert.equal(count("download_jobs WHERE state='complete'"),size+(tail?.count??0));
  assert.equal(count("read_finalizers WHERE status='pending'"),0);
  assert.equal(count('media_files'),2*(size+(registered?seeded:0)));
  if(registered){
    assert.equal(count('archive_assets'),2*(size+seeded));
    assert.equal(count(`media_files m JOIN backup_work_ids b USING(work_id) JOIN backup_items i USING(identity)
      WHERE b.live=1 AND i.state='verified'`),2*size);
  }
  assert.equal(count(`backup_items i JOIN backup_work_ids w USING(identity)
    JOIN download_manifests m ON m.id=w.work_id
    WHERE i.instance_id=json_extract(m.body,'$.instanceId') AND w.live=1`),size);
  assert.equal(f.calls.length,size);
  assert.equal(new Set(f.calls).size,size);
  assert.ok(f.peak<=6);
  const order=db.prepare("SELECT work_id FROM source_members WHERE source_id='folder:77' ORDER BY order_generation DESC,position,work_id");
  assert.deepEqual(order.all().map(r=>r.work_id),ids);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
}
async function verifyFiles(){
  const media=fs.realpathSync(f.d.layout.media);
  const seen=new Set(f.calls);
  for(const [i,id] of ids.entries()){
    assert.ok(seen.has(id+'-0'));
    const resources=f.d.store.resources(id);
    assert.equal(resources.length,2);
    for(const key of ['image-0','metadata']){
      const asset=resources.find(row=>row.key===key);
      assert.ok(asset);
      const file=fs.realpathSync(path.join(media,asset.relative_path));
      assert.ok(file.startsWith(media+path.sep));
      const bytes=fs.readFileSync(file);
      assert.equal(bytes.length,asset.size);
      assert.equal(createHash('sha256').update(bytes).digest('hex'),asset.sha256);
      if(key==='metadata'){
        const data=JSON.parse(bytes),image=resources.find(row=>row.key==='image-0');
        assert.equal(data.workId,id);
        assert.deepEqual(data.assets.map(a=>[a.key,a.file,a.size,a.sha256]),
          [['image-0',path.posix.basename(image.relative_path),image.size,image.sha256]]);
      }else assert.deepEqual(bytes,picture(id+'-0'));
    }
    if(i%128===127)await delay(0);
  }
}
try{
  // Keep the generated page data outside the freshly initialized library.
  library.write(db=>db.exec("DELETE FROM works; INSERT INTO read_sources VALUES('folder:77','42','fixture','{}',1,0)"));
  assert.equal(count('works'),0);
  trial?.init(library);
  session=createSessionService({library,source,now:()=>0,backupWallTime:()=>now,onBackupControl:()=>{}});
  const who={accountId:'fixture',deviceId:'pc'};
  const grant=session.acquire(who,{deviceId:who.deviceId,instanceId:randomUUID(),operationId:randomUUID()});
  const preview=session.query(who,grant,{kind:'preview-backup-plan',payload:{planId:null,revision:0,
    authorization:0,scope:'folders',sourceIds:[],automatic:true,timeZone:'UTC',time:'03:00'}});
  assert.deepEqual(preview.firstFolders,['folder:77']);
  const plan=await session.interactiveCommand(who,grant,{kind:'save-backup-plan',operationId:randomUUID(),
    entityVersion:0,payload:{previewId:preview.previewId,confirmed:true,confirmFirstFolders:true}});
  session.release(who,grant,randomUUID());
  await session.close();session=undefined;
  now=plan.next.at;
  await restart();
  while(!interrupted && elapsed()<30000)await delay(15);
  assert.ok(interrupted);
  assert.deepEqual(cursors[0],[0,30]);
  assert.equal(count('works'),30);
  trial?.interrupted(library);
  assert.equal(count('backup_releases'),0);
  assert.equal(count('download_jobs'),0);
  assert.equal(f.calls.length,0);
  await restart();
  assert.equal(interrupted.aborted,true);
  held.resolve();
  await untilState('frozen');
  const pages=Array.from({length:Math.ceil(size/30)},(_,i)=>i*30);
  assert.deepEqual(cursors[0],[0,30,...pages.slice(1)]);
  assert.equal(count('works'),size);
  assert.equal(count('backup_releases'),1);
  assert.equal(count('backup_observations'),size);
  assert.equal(count('download_jobs'),0);
  assert.equal(f.d.store.db.prepare('SELECT items FROM backup_scope_sets').get().items,size);
  if(trial)await trial.check(library,ids,false);
  tail?.seed(library);
  seeded=tail?.count??0;
  await restart(true);
  await untilState('staged');
  assert.equal(count('backup_items'),64);
  const original=firstReceipt();
  assert.ok(original);
  tail?.begin(f.d);
  await restart();
  await untilState('complete');
  tail?.end();
  assert.equal(count('backup_runs'),1);
  if(trial)await trial.check(library,ids,true);
  assert.equal(firstReceipt(),original);
  verifyRound();
  await verifyFiles();
  const firstMs=elapsed();
  round=2;now=plan.next.at+86400000;
  await restart(true);
  await untilState('complete');
  assert.equal(count('backup_runs'),2);
  if(trial)await trial.check(library,ids,true);
  assert.equal(count('backup_scope_sets WHERE items=0'),1);
  assert.equal(firstReceipt(),original);
  assert.ok(cursors[1].length>0 && cursors[1].length<=pages.length);
  assert.deepEqual(cursors[1],pages.slice(0,cursors[1].length));
  verifyRound();
  await verifyFiles();
  console.log(JSON.stringify({size,index:trial?.stats,firstMs,totalMs:elapsed(),firstPages:cursors[0].length,
    secondPages:cursors[1].length,peak:f.peak,verifiedFiles:2*size,duplicateTransfers:0,
    readCalls,opened,readMs:Math.round(readMs),peakRssMiB:Math.ceil(process.resourceUsage().maxRSS/1024)}));
}finally{
  tail?.close();
  held.resolve();
  await service?.close();
  await session?.close();
  await f.close();
}
