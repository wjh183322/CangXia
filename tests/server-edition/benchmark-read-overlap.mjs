// node tests/server-edition/benchmark-read-overlap.mjs
// --cycle adds unchanged and new quick reads, stop/resume with a duplicate,
// an edited tag and a 100-item sample to a single overlapping run.
// Synthetic, local-only measurements. Each pass starts with a new library.
// Use the same actual file and database paths for both algorithms within
// their respective isolated temporary libraries, with no HTTP transport.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openLibrary} from '../../server/library.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import {createSessionService} from '../../server/session.mjs';
import {parseSourcePage} from '../../server/source-parser.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const ids=Array.from({length:121},(_,i)=>String(10000+i));
const saved=[ids[0],ids[30],ids[60],ids[90]];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const interval=1100;
const cycle=process.argv.includes('--cycle');

async function sample(overlap) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cx-overlap-'));
  let library,downloads,session;
  try {
    library=openLibrary({root,mode:'init'});
    library.write(db=>{
      db.exec("INSERT INTO source_account VALUES(1,'42','fixture','profile'); INSERT INTO download_auth VALUES(1,'fixture')");
      const add=db.prepare('INSERT INTO works VALUES(?,?,?)');
      for(const id of saved)add.run(id,id,JSON.stringify({
        id,name:id,type:'images',author:{nickname:'fixture'},images:[{index:0,urls:['https://p3.douyinpic.com/img']}]
      }));
    });
    let lastResponse=0, exchanges=0, hashes=0, requests=0;
    let pageIds=ids,simulatedDay=1,stopOnce=false,tagged=false,activeJob;
    let anchorReads=0,sourceMs=0,swapMs=0,swapAt;
    const committed=[],cursors=[],pageCommits=[],pendingAt=new Map(),observedMs=[];
    const measuredLibrary={...library,write(fn){
      const start=performance.now();
      const result=library.write(cycle?db=>{
        const prepare=db.prepare;
        db.prepare=function(sql,...args){
          const stmt=prepare.call(this,sql,...args);
          if(sql==='SELECT position FROM read_anchors WHERE run_id=? AND work_id=?'){
            const get=stmt.get;
            stmt.get=function(...params){anchorReads++;return get.apply(this,params);};
          }
          return stmt;
        };
        try{return fn(db);}finally{db.prepare=prepare;}
      }:fn);
      if(result && Object.hasOwn(result,'received') && Object.hasOwn(result,'checked') && Object.hasOwn(result,'cursor')){
        const finished=performance.now();
        pageCommits.push({received:result.received,ms:+(finished-start).toFixed(2)});
        for(const key of result.archiveIds??[])pendingAt.set(key,finished);
      }
      return result;
    }};
    const who={accountId:'fixture',deviceId:'pc'};
    const authEpoch=randomUUID();
    const source={
      account:()=>({uid:'42',authEpoch}),
      async readSourcePage({source,cursor}) {
        const pos=Number(cursor), end=pos+30;
        cursors.push(pos);
        committed.push(library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='complete'").get().n));
        if(stopOnce&&pos===30){
          stopOnce=false;
          command('control-read',{jobId:activeJob,action:'stop'});
          throw Error('intentional stop at the committed cursor');
        }
        const opened=performance.now();
        const page=parseSourcePage({source,inputCursor:cursor,status:200,observedAt:'2026-12-0'+simulatedDay+'T12:00:00.000Z',
          text:JSON.stringify({aweme_list:pageIds.slice(pos,end).map(id=>({
            aweme_id:id,desc:'description '+id+(tagged&&id===saved[2]?' #新标记':''),item_title:id})),
            has_more:Number(end<pageIds.length),cursor:String(end)})});
        lastResponse=performance.now();
        sourceMs+=lastResponse-opened;
        return page;
      }
    };
    downloads=createDownloads({root,library,source,
      fetchAsset:async()=>{requests++;return new Response(png,{headers:{'Content-Type':'image/png'}});},
      fileHook(name,asset) {
        if(name==='beforeMetadataExchange'){exchanges++;swapAt=performance.now();}
        if(name==='afterMetadataExchange')swapMs+=performance.now()-swapAt;
        if(name==='beforeResourceVerify' && asset.key==='image-0')hashes++;
      }
    });
    if(!overlap)downloads.archive.pageWriter=undefined;
    session=createSessionService({library:measuredLibrary,source,downloads,readDelay:interval});
    const completed=downloads.store.db.prepare("SELECT work_id FROM read_finalizers WHERE status='complete'");
    const grant=session.acquire(who,{...who,instanceId:randomUUID(),operationId:randomUUID()});
    const command=(kind,payload)=>session.command(who,grant,{kind,payload,operationId:randomUUID(),entityVersion:0});
    command('enqueue-download',{workIds:saved,selection:'missing'});
    await downloads.run();
    const initial=requests;
    assert.ok(initial>=saved.length);
    hashes=exchanges=0;
    const start=performance.now();
    const {jobId}=command('start-read',{source:{kind:'total',id:'__all__'},mode:'full'});
    for(;;) {
      const job=session.query(who,grant,{kind:'read-job',payload:{jobId}});
      // Sample after the normal progress read. This bounds the wait from
      // above and includes the polling delay; it is not a transaction timer.
      if(pendingAt.size)for(const {work_id} of completed.all()){
        if(!pendingAt.has(work_id))continue;
        observedMs.push(+(performance.now()-pendingAt.get(work_id)).toFixed(1));
        pendingAt.delete(work_id);
      }
      if(!job.running && !job.organizing) {
        assert.equal(job.status,'complete',job.message);
        assert.equal(job.steps[0].checked,ids.length);
        break;
      }
      assert.ok(performance.now()-start<30000,'read timed out');
      await delay(25);
    }
    const finish=performance.now();
    assert.equal(requests,initial);
    assert.deepEqual(cursors,[0,30,60,90,120]);
    assert.deepEqual(pageCommits.map(p=>p.received),[30,60,90,120,121]);
    assert.equal(observedMs.length,saved.length);
    assert.equal(pendingAt.size,0);
    const order=library.read(db=>db.prepare('SELECT work_id FROM read_anchors ORDER BY position').all().map(r=>r.work_id));
    assert.deepEqual(order,ids);
    assert.equal(library.read(db=>db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='complete'").get().n),saved.length);
    const files=saved.map(id=>downloads.store.resources(id).map(row=>{
      const file=fs.readFileSync(path.join(downloads.layout.media,row.relative_path));
      assert.equal(hash(file),row.sha256);
      if(row.key==='image-0')assert.deepEqual(file,png);
      if(row.key==='metadata')assert.equal(JSON.parse(file).description,'description '+id);
      return [row.key,row.sha256];
    }).sort());
    assert.equal(exchanges,saved.length);
    assert.ok(hashes>=saved.length);
    console.log(JSON.stringify({overlap,interval,...(cycle&&{anchorReads,sourceMs,swapMs}),totalMs:Math.round(finish-start),
      afterLastPageMs:Math.round(finish-lastResponse),committed,exchanges,hashes,
      pageCommits,observedMs,maxObservedMs:Math.max(...observedMs)}));
    if(cycle){
      assert.equal(anchorReads,0,'the first read has no prior anchor');
      const anchorOrder=run=>library.read(db=>db.prepare(
        'SELECT work_id FROM read_anchors WHERE run_id=? ORDER BY position'
      ).all(run).map(r=>r.work_id));
      async function settle(id){
        for(let tries=0;tries<1200;tries++){
          const job=session.query(who,grant,{kind:'read-job',payload:{jobId:id}});
          if(!job.running&&!job.organizing)return job;
          await delay(25);
        }
        assert.fail('cycle stalled');
      }
      const fresh=['20101','20102',...ids];
      for(const phase of ['unchanged','prefix','resume','sample']){
        session.renew(who,grant);
        simulatedDay++;
        const resume=phase==='resume',test=phase==='sample';
        const mode=test?'sample':resume?'full':'quick';
        pageIds=phase==='unchanged'?ids:resume?[...fresh.slice(0,30),fresh[29],...fresh.slice(30)]:fresh;
        stopOnce=resume;
        if(resume)tagged=true;
        sourceMs=swapMs=anchorReads=hashes=exchanges=0;
        pageCommits.length=cursors.length=0;
        const begin=performance.now();
        activeJob=command('start-read',{source:{kind:'total',id:'__all__'},mode}).jobId;
        let job=await settle(activeJob);
        if(resume){
          assert.equal(job.status,'paused');
          assert.equal(job.steps[0].checked,30);
          assert.deepEqual(cursors,[0,30]);
          command('control-read',{jobId:activeJob,action:'resume'});
          job=await settle(activeJob);
        }
        const finished=performance.now(),step=job.steps[0];
        assert.equal(job.status,'complete',job.message);
        const expected=test?100:resume?fresh.length:phase==='prefix'?90:60;
        assert.equal(step.checked,expected);
        assert.equal(anchorReads,expected,'only first occurrences in an anchored run are looked up');
        assert.equal(step.outcome,test?'sample-limit':resume?'end':'matched');
        assert.deepEqual(cursors,test?[0,30,60,90]:resume?[0,30,30,60,90,120]:
          phase==='prefix'?[0,30,60]:[0,30]);
        assert.equal(step.added,phase==='prefix'?2:0);
        assert.equal(exchanges,Number(resume));
        assert.equal(requests,initial);
        if(!test)assert.deepEqual(anchorOrder(step.token),phase==='unchanged'?ids:fresh);
        const evidence=library.read(db=>db.prepare(
          "SELECT count(*) n FROM read_finalizers WHERE run_id=? AND status='pending'").get(step.token).n);
        assert.equal(evidence,0);
        for(const id of saved){
          for(const row of downloads.store.resources(id)){
            const bytes=fs.readFileSync(path.join(downloads.layout.media,row.relative_path));
            assert.equal(hash(bytes),row.sha256);
            if(row.key==='image-0')assert.deepEqual(bytes,png);
            if(row.key==='metadata'&&id===saved[2]&&tagged)
              assert.ok(JSON.parse(bytes).tags.includes('新标记'));
          }
        }
        console.log(JSON.stringify({phase,mode,requests:cursors.length,commits:pageCommits.length,
          checked:step.checked,added:step.added,anchorReads,hashes,exchanges,
          totalMs:+(finished-begin).toFixed(1),sourceMs:+sourceMs.toFixed(2),
          commitMs:+pageCommits.reduce((n,p)=>n+p.ms,0).toFixed(2),
          exchangeMs:+swapMs.toFixed(2),afterLastPageMs:+(finished-lastResponse).toFixed(1)}));
      }
    }
    return files;
  } finally {
    await session?.close();
    await downloads?.close();
    library?.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
  }
}

if(cycle)await sample(true);
else{
  const first=await sample(false);
  for(const overlap of [true,true,false])assert.deepEqual(await sample(overlap),first);
}
