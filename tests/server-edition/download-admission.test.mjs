import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID,X509Certificate} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openLibrary} from '../../server/library.mjs';
import {dispatchBatches} from '../../server/download-batches.mjs';
import {getJob} from '../../server/download-records.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import {createSourceBrowser} from '../../server/source-browser.mjs';
import {createSessionService} from '../../server/session.mjs';
import {preserveBeforeRollback,restoreApproved} from '../../server/recovery.mjs';

const uid='42', fingerprint='synthetic-original-session-fingerprint-937551';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const address=(id,sig)=>'https://p3.douyinpic.com/batch/'+id+'?x-signature='+sig;
function fixture(t,count=65){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cx-admission-auth-')),root=path.join(dir,'live');
  fs.mkdirSync(root);const first=openLibrary({root,mode:'init'});
  first.write(db=>{
    for(let i=0;i<count;i++){
      const id=String(1000+i),work={id,type:'images',name:id,images:[{index:0,urls:[address(id,'old')]}]};
      db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,id,JSON.stringify(work));
      db.prepare("INSERT INTO source_members VALUES('total',?,?,0)").run(id,i);
    }
  });const libraryId=first.libraryId;first.close();
  const provider={uid,key:fingerprint,urls:[]},details=[];
  async function openProvider(saved){
    return {async self(){return {uid:provider.uid,nickname:'fixture'};},async sessionKey(){return provider.key;},
      async storage(){return {cookies:[],origins:[],fixture:'persisted'};},endLogin(){},async close(){},
      async readWorkPage(id,kind){
        assert.equal(saved?.fixture,'persisted');
        assert.equal(kind,'note');details.push(id);
        return {status:200,text:JSON.stringify({status_code:0,aweme_detail:{aweme_id:id,desc:id,author:{uid},
          images:[{url_list:[address(id,'current')]}]}})};
      }};
  }
  const active=new Set();
  function open(rootDir=root,accountId='owner'){
    const library=openLibrary({root:rootDir,expectedId:libraryId});
    const source=createSourceBrowser({library,root:rootDir,openProvider});
    const downloads=createDownloads({library,root:rootDir,source,fetchAsset:async url=>{
      provider.urls.push(url);
      if(url===address('1000','old'))return new Response(null,{status:403});
      return new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
    }});
    const sessions=createSessionService({library,source,downloads}),who={deviceId:'desktop',accountId};
    let grant,heartbeat;
    const api={library,source,downloads,sessions,acquire(){grant=sessions.acquire(who,{deviceId:who.deviceId,instanceId:randomUUID(),operationId:randomUUID()});
      heartbeat=setInterval(()=>{grant=sessions.renew(who,grant);},3000);heartbeat.unref();},
      verify:()=>source.verifyAccount(sessions.sourceSession(who,grant)),release:()=>{clearInterval(heartbeat);return sessions.release(who,grant,randomUUID());},
      query:(kind,payload)=>sessions.query(who,grant,{kind,payload}),
      interactive:(kind,payload)=>sessions.interactiveQuery(who,grant,{kind,payload}),
      interactiveCommand:(kind,payload,operationId=randomUUID())=>sessions.interactiveCommand(who,grant,{kind,payload,operationId,entityVersion:0}),
      command:(kind,payload,operationId=randomUUID())=>sessions.command(who,grant,{kind,payload,entityVersion:0,operationId}),
      admit(){const v=api.query('list-works',{source:'total'});
        return api.command('catalogue-action',{action:'download-missing',selection:{source:'total',all:true,ids:[],confirmedCount:65,revision:v.revision,scope:v.scope}});},
      state:id=>library.read(db=>({...db.prepare('SELECT state,auth FROM download_batches WHERE id=?').get(id),
        queued:db.prepare("SELECT count(*) n FROM download_batch_items WHERE batch=? AND state='queued'").get(id).n,
        changed:db.prepare("SELECT count(*) n FROM download_batch_items WHERE batch=? AND state='changed'").get(id).n})),
      async close(){if(!active.delete(api))return;clearInterval(heartbeat);await sessions.close();await downloads.close();await source.close();library.close();}
    };
    active.add(api);return api;
  }
  t.after(async()=>{for(const service of active)await service.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});});
  return {dir,root,open,provider,details,libraryId};
}
for(const cold of [false,true])test('approved 65-item NAS batch survives '+(cold?'cold start':'controller release')+' using its persisted verified source',async t=>{
  const f=fixture(t);let service=f.open();service.acquire();await service.verify();
  const {batchId}=service.admit();service.release();
  assert.throws(()=>service.query('download-batch',{id:batchId}));assert.equal(service.source.account(),null);
  if(cold){await service.close();service=f.open();}
  await service.downloads.run();
  const result=service.state(batchId);assert.equal(result.queued,65);assert.equal(result.changed,0);
  assert.deepEqual(f.details,['1000']);
  const picture=service.downloads.store.resources('1000').find(r=>r.key==='image-0');
  assert.deepEqual(fs.readFileSync(path.join(service.downloads.layout.media,picture.relative_path)),png);
});
test('independent snapshot scrubs batch bindings and retained pending items require explicit reauthorization after restore',async t=>{
  const f=fixture(t),live=f.open();live.acquire();await live.verify();
  live.command('enqueue-download',{workIds:['1000'],selection:'missing'});await live.downloads.run();
  live.command('control-download',{action:'pause',ids:null});
  const {batchId}=live.admit();
  live.library.write(db=>db.prepare("UPDATE works SET title='new title' WHERE id='1064'").run());
  const saved=await preserveBeforeRollback({root:f.root,uid,libraryId:f.libraryId,confirmed:true,imageDigest:'sha256:'+'b'.repeat(64)});
  assert.ok(saved.verified);
  const snapshotFile=path.join(saved.snapshot,'library.sqlite'),db=new DatabaseSync(snapshotFile,{readOnly:true});
  try{
    assert.equal(JSON.parse(db.prepare('SELECT auth FROM download_batches WHERE id=?').get(batchId).auth).sessionKey,undefined);
    assert.equal(db.prepare('SELECT count(*) n FROM download_auth').get().n,0);
  }finally{db.close();}
  assert.equal(fs.readFileSync(snapshotFile).includes(fingerprint),false);
  assert.equal(JSON.parse(live.state(batchId).auth).sessionKey,fingerprint);
  const restored=await restoreApproved({...saved,target:path.join(f.dir,'detached'),uid,libraryId:f.libraryId,confirmed:true});
  const next=f.open(restored.target,'independent-owner');next.acquire();
  next.command('control-download',{action:'resume',ids:null});await next.downloads.run();
  assert.equal(next.state(batchId).state,'restore-auth');assert.equal(next.state(batchId).queued,0);
  assert.throws(()=>next.command('authorize-download-batch',{id:batchId}));
  f.provider.uid='99';await assert.rejects(next.verify(),{code:'ACCOUNT_MISMATCH'});
  assert.throws(()=>next.command('authorize-download-batch',{id:batchId}));
  f.provider.uid=uid;f.provider.key='second-verified-fingerprint';await next.verify();
  await next.downloads.run();assert.equal(next.state(batchId).queued,0);
  next.command('authorize-download-batch',{id:batchId});await next.downloads.run();
  const result=next.query('download-batch',{id:batchId});
  assert.deepEqual([result.queued,result.changed,result.skipped],[63,1,1]);
  assert.equal(result.items[0].workId,'1064');
  assert.equal(JSON.parse(next.state(batchId).auth).sessionKey,f.provider.key);
  assert.equal(live.state(batchId).queued,0);assert.equal(JSON.parse(live.state(batchId).auth).sessionKey,fingerprint);
});

test('missing source profile keeps accepted work pending and another account cannot reauthorize it',async t=>{
  const f=fixture(t),live=f.open();live.acquire();await live.verify();
  const {batchId}=live.admit();live.release();
  const profile=live.library.read(db=>db.prepare('SELECT profile_id FROM source_account').get().profile_id);
  fs.renameSync(path.join(f.root,'cangxia-server','source-session',profile+'.json'),path.join(f.dir,'held-profile.json'));
  await live.downloads.run();
  assert.equal(live.state(batchId).state,'waiting-auth');assert.equal(live.state(batchId).changed,0);
  await live.close();
  const other=f.open(f.root,'other');other.acquire();await other.verify();
  assert.throws(()=>other.command('authorize-download-batch',{id:batchId}));other.release();await other.close();
  const original=f.open();original.acquire();await original.verify();
  original.command('authorize-download-batch',{id:batchId});await original.downloads.run();
  assert.equal(original.state(batchId).queued,65);
});

test('preview confirms only its frozen work order and returns the same receipt on retry',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  s.command('enqueue-download',{workIds:['1002'],selection:'unsaved'});
  const view=s.query('list-works',{source:'total'});
  const selection={source:'total',scope:view.scope,revision:view.revision,all:false,ids:['1004','1002','1001']};
  const preview=await s.interactive('download-selection',{...selection,admissionPreview:true});
  assert.ok(preview.previewId);
  assert.deepEqual(preview.actions.unsaved,{pending:2,remove:0,existing:1,skipped:0});
  const payload={action:'download',selection:{...selection,confirmedCount:3,previewId:preview.previewId}};
  const op=randomUUID(),receipt=s.command('catalogue-action',payload,op);
  assert.deepEqual(s.command('catalogue-action',payload,op),receipt);
  const order=s.library.read(db=>db.prepare('SELECT work_id FROM download_batch_items WHERE batch=? ORDER BY rowid').all(op).map(r=>r.work_id));
  assert.deepEqual(order,['1001','1004']);
  assert.equal(s.query('download-batch',{id:op}).existing,1);
  s.release();s.acquire();
  assert.throws(()=>s.command('catalogue-action',payload),{code:'STALE_SELECTION'});
});

test('dispatch classifies each slice once and matches decisions by work ID despite missing and reordered results', async t => {
  const f = fixture(t, 35);
  const service = f.open();
  const store = service.downloads.store;
  const ids = Array.from({length:35}, (_,i) => String(1000+i));
  store.withWrite(db => {
    db.exec(`INSERT INTO download_batches VALUES('batch','owner','missing','{"admission":{}}','{}',35,'pending',1)`);
    const put = db.prepare(`INSERT INTO download_batch_items(batch,work_id,version)
      SELECT 'batch',work_id,revision FROM download_work_versions WHERE work_id=?`);
    for (const id of ids) put.run(id);
  });
  const sizes = [], queued = [];
  await dispatchBatches(store, {
    authorized: () => ({}), closed: () => false, wake: () => {},
    classify(db, keys) {
      sizes.push(keys.length);
      return keys.filter(id => id !== ids[5]).reverse().map(id => ({
        id, missing: id === ids[17] ? 'existing' : 'pending'
      }));
    },
    enqueue(db, [id]) {
      queued.push(id);
      return {queued:1};
    }
  });
  assert.deepEqual(sizes, [16,16,3]);
  assert.deepEqual(queued, ids.filter(id => id !== ids[5] && id !== ids[17]));
  assert.equal(service.state('batch').state,'finished');
});

test('100 selected keep only five ordered work items, across a cold restart',async t=>{
  const f=fixture(t,100);let s=f.open();s.acquire();await s.verify();
  const ids=Array.from({length:100},(_,i)=>String(1000+i));
  for(let start=0;start<90;start+=45)s.command('enqueue-download',{workIds:ids.slice(start,start+45),selection:'unsaved'});
  await s.downloads.run();
  s.command('control-download',{action:'pause',ids:null});
  s.command('enqueue-download',{workIds:ids.slice(90,95),selection:'unsaved'});
  const workIds=[...ids].reverse(),read=()=>s.interactive('preview-download',{workIds,admissionPreview:true});
  const preview=await read(),counts={pending:5,remove:0,skipped:90,existing:5};
  assert.deepEqual(preview.actions.unsaved,counts);assert.deepEqual(preview.actions.missing,counts);
  const payload={workIds,selection:'missing',revision:preview.revision,previewId:preview.previewId};
  const id=randomUUID(),receipt=s.command('enqueue-download',payload,id);
  assert.equal(receipt.batchId,id);assert.deepEqual(s.command('enqueue-download',payload,id),receipt);
  const items=()=>s.library.read(db=>db.prepare('SELECT work_id FROM download_batch_items WHERE batch=? ORDER BY rowid').all(id).map(r=>r.work_id));
  assert.deepEqual(items(),workIds.slice(0,5));
  const skipped=await s.interactive('preview-download',{workIds:ids.slice(0,4),admissionPreview:true});
  const noBatch=s.command('enqueue-download',{workIds:ids.slice(0,4),selection:'unsaved',revision:skipped.revision,previewId:skipped.previewId});
  assert.equal(noBatch.skipped,4);assert.equal(noBatch.batchId,undefined);
  await s.close();s=f.open();s.acquire();await s.verify();
  assert.deepEqual(items(),workIds.slice(0,5));
  s.command('control-download',{action:'resume',ids:null});await s.downloads.run();
  const status=s.query('download-batch',{id});assert.deepEqual([status.queued,status.skipped,status.existing],[5,90,5]);
});

test('scope shrink, new matches, enlarged action and cleanup-only consent',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  const write=fn=>s.library.write(fn);
  const remote=(id,state)=>write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.remoteState',?) WHERE id=?").run(state,id));
  remote('1000','unavailable');
  const v=s.query('list-works',{source:'total'}),selection={source:'total',all:true,ids:[],revision:v.revision,scope:v.scope};
  const preview=await s.interactive('download-selection',{...selection,admissionPreview:true});
  remote('1000','unchecked');remote('1001','unavailable');
  write(db=>{db.prepare("DELETE FROM source_members WHERE work_id='1002'").run();
    db.prepare("INSERT INTO works SELECT '9999','extra',json_set(body,'$.id','9999') FROM works WHERE id='1000'").run();
    db.prepare("INSERT INTO source_members VALUES('total','9999',99,0)").run();});
  const payload={action:'download',selection:{...selection,confirmedCount:65,previewId:preview.previewId}};
  assert.throws(()=>s.command('catalogue-action',{...payload,selection:{...payload.selection,ids:['1001']}}),{code:'STALE_SELECTION'});
  const batch=s.command('catalogue-action',payload),status=s.query('download-batch',{id:batch.batchId});
  assert.deepEqual([status.total,status.skipped,status.changed,status.pending],[65,2,1,62]);
  assert.equal(status.items[0].workId,'1000');
  s.command('control-download',{action:'cancel',ids:['batch:'+batch.batchId]});
  s.command('enqueue-download',{workIds:['1003'],selection:'unsaved'});remote('1003','unavailable');
  // A failed old ordinary job remains dormant while the admitted cleanup dispatches.
  write(db=>db.exec("UPDATE download_jobs SET state='failed' WHERE id='1003'; UPDATE download_manifests SET body=json_set(body,'$.state','failed') WHERE id='1003'"));
  const workIds=['1003'],cleanup=await s.interactive('preview-download',{workIds,admissionPreview:true});
  assert.equal(cleanup.actions.unsaved.remove,1);assert.equal(cleanup.actions.missing.skipped,1);
  const next=s.command('enqueue-download',{workIds,selection:'unsaved',revision:cleanup.revision,previewId:cleanup.previewId});
  assert.equal(s.query('download-batch',{id:next.batchId}).pendingRemoval,1);
  s.command('control-download',{action:'resume',ids:null});await s.downloads.run();
  assert.equal(s.query('download-batch',{id:next.batchId}).removed,1);
});

test('natural completions narrow consent before confirmation and between confirmation and dispatch',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  const preview=id=>s.interactive('preview-download',{workIds:[id],admissionPreview:true});
  const confirm=(id,p)=>s.command('enqueue-download',{workIds:[id],selection:'unsaved',revision:p.revision,previewId:p.previewId});
  const before=await preview('1000'),between=await preview('1001'),leaseBound=await preview('1002');
  const batch=confirm('1001',between);
  s.command('control-download',{action:'pause',ids:['batch:'+batch.batchId]});
  s.command('enqueue-download',{workIds:['1000','1001'],selection:'unsaved'});await s.downloads.run();
  assert.equal(confirm('1000',before).skipped,1);
  s.command('control-download',{action:'resume',ids:['batch:'+batch.batchId]});await s.downloads.run();
  const ended=s.query('download-batch',{id:batch.batchId});assert.deepEqual([ended.queued,ended.skipped,ended.changed],[0,1,0]);
  s.release();s.acquire();await s.verify();
  assert.throws(()=>confirm('1002',leaseBound),{code:'STALE_SELECTION'});
});

test('mass title-only drift yields during confirmation and media expansion alone requires review',async t=>{
  const f=fixture(t,513),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  const view=s.query('list-works',{source:'total'}),selection={source:'total',all:true,ids:[],scope:view.scope,revision:view.revision};
  const p=await s.interactive('download-selection',{...selection,admissionPreview:true});
  s.library.write(db=>{
    db.exec("UPDATE works SET title='edited'; UPDATE works SET body=json_set(body,'$.images[1]',json_object('index',1)) WHERE id='1010'");
  });
  let ticks=0;const timer=setInterval(()=>ticks++,0);
  try{
    const {batchId}=await s.interactiveCommand('catalogue-action',{action:'download-missing',selection:{...selection,confirmedCount:513,previewId:p.previewId}});
    const result=s.query('download-batch',{id:batchId});
    assert.ok(ticks>0);assert.equal(result.pending,512);assert.equal(result.changed,1);assert.equal(result.items[0].workId,'1010');
  }finally{clearInterval(timer);}
});

test('a multi-slice preview freezes IDs before yielding and isolates disappearance, recreation and new matches',async t=>{
  const f=fixture(t,420),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  const v=s.query('list-works',{source:'total'}),selection={source:'total',all:true,ids:[],scope:v.scope,revision:v.revision};
  const scan=s.downloads.admissionRows;
  let first=true;
  s.downloads.admissionRows=(db,ids)=>{
    if(first){first=false;setImmediate(()=>s.library.write(conn=>{
      conn.exec("DELETE FROM source_members WHERE work_id IN ('1300','1301'); DELETE FROM works WHERE id IN ('1300','1301')");
      for(const id of ['1301','9000']){
        conn.prepare("INSERT INTO works SELECT ?,?,json_set(body,'$.id',?) FROM works WHERE id='1000'").run(id,id,id);
        conn.prepare("INSERT INTO source_members VALUES('total',?,450,0)").run(id);
      }
      conn.exec("UPDATE works SET title='unrelated earlier edit' WHERE id='1000'");
    }));}
    return scan(db,ids);
  };
  const p=await s.interactive('download-selection',{...selection,admissionPreview:true});
  assert.equal(p.selected,420);assert.equal(p.absent,1);assert.equal(p.actions.unsaved.changed,1);
  const receipt=await s.interactiveCommand('catalogue-action',{action:'download',selection:{...selection,confirmedCount:420,previewId:p.previewId}});
  const status=s.query('download-batch',{id:receipt.batchId});
  assert.deepEqual([status.pending,status.skipped,status.changed],[418,1,1]);assert.equal(status.items[0].workId,'1301');
  assert.equal(s.library.read(db=>db.prepare("SELECT count(*) n FROM download_batch_items WHERE work_id='9000'").get().n),0);
});

test('removal authorization follows the specific ordinary task through title edits and rejects a replacement',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();s.command('control-download',{action:'pause',ids:null});
  const workIds=['1001','1002'];s.command('enqueue-download',{workIds,selection:'missing'});
  s.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id IN ('1001','1002'); UPDATE download_jobs SET state='failed'; UPDATE download_manifests SET body=json_set(body,'$.state','failed')"));
  const p=await s.interactive('preview-download',{workIds,admissionPreview:true});
  s.library.write(db=>db.exec("UPDATE works SET title='renamed' WHERE id IN ('1001','1002'); UPDATE download_manifests SET body=json_set(body,'$.instanceId','replacement') WHERE id='1002'"));
  const {batchId}=s.command('enqueue-download',{workIds,selection:'unsaved',revision:p.revision,previewId:p.previewId});
  const before=s.query('download-batch',{id:batchId});assert.deepEqual([before.pendingRemoval,before.changed],[1,1]);
  s.library.write(db=>db.exec("UPDATE works SET title='renamed again' WHERE id='1001'"));
  s.command('control-download',{action:'resume',ids:null});await s.downloads.run();
  assert.equal(s.query('download-batch',{id:batchId}).removed,1);
});

test('two title edits retain consent while recreation of the identical work loses it',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();s.command('control-download',{action:'pause',ids:null});
  const workIds=['1001','1002'],p=await s.interactive('preview-download',{workIds,admissionPreview:true});
  s.library.write(db=>{
    const work=db.prepare("SELECT * FROM works WHERE id='1002'").get();
    db.exec("UPDATE works SET title='first edit' WHERE id='1001'; UPDATE works SET title='second edit' WHERE id='1001'; DELETE FROM source_members WHERE work_id='1002'; DELETE FROM works WHERE id='1002'");
    db.prepare("INSERT INTO works VALUES(?,?,?)").run(work.id,work.title,work.body);
  });
  const {batchId}=s.command('enqueue-download',{workIds,selection:'unsaved',revision:p.revision,previewId:p.previewId});
  const status=s.query('download-batch',{id:batchId});
  assert.deepEqual([status.pending,status.changed],[1,1]);assert.equal(status.items[0].workId,'1002');
});

test('pre-upgrade ordinary task can still be removed after the work title changes twice',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();s.command('control-download',{action:'pause',ids:null});
  const workIds=['1001','1002'];s.command('enqueue-download',{workIds,selection:'missing'});
  s.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id IN ('1001','1002'); UPDATE download_jobs SET state='failed'; UPDATE download_manifests SET body=json_remove(json_set(body,'$.state','failed'),'$.instanceId')"));
  const p=await s.interactive('preview-download',{workIds,admissionPreview:true});
  s.library.write(db=>db.exec("UPDATE works SET title='first edit' WHERE id IN ('1001','1002'); UPDATE works SET title='second edit' WHERE id IN ('1001','1002'); UPDATE download_manifests SET body=json_set(body,'$.instanceId','replacement') WHERE id='1002'"));
  const {batchId}=s.command('enqueue-download',{workIds,selection:'unsaved',revision:p.revision,previewId:p.previewId});
  const status=s.query('download-batch',{id:batchId});
  assert.deepEqual([status.pendingRemoval,status.changed],[1,1]);assert.equal(status.items[0].workId,'1002');
  s.command('control-download',{action:'resume',ids:null});await s.downloads.run();
  assert.equal(s.query('download-batch',{id:batchId}).removed,1);
});

test('an external write gap with a reused work ID cannot inherit its original media consent',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();s.command('control-download',{action:'pause',ids:null});
  const workIds=['1002'],p=await s.interactive('preview-download',{workIds,admissionPreview:true});
  const external=openLibrary({root:f.root,expectedId:f.libraryId});
  try{
    external.write(db=>{
      const work=db.prepare("SELECT * FROM works WHERE id='1002'").get();
      db.exec("DELETE FROM source_members WHERE work_id='1002'; DELETE FROM works WHERE id='1002'");
      db.prepare("INSERT INTO works VALUES(?,?,?)").run(work.id,work.title,work.body);
    });
  }finally{external.close();}
  const {batchId}=s.command('enqueue-download',{workIds,selection:'unsaved',revision:p.revision,previewId:p.previewId});
  assert.equal(s.query('download-batch',{id:batchId}).changed,1);
});

test('replacing a legacy job after cleanup confirmation cannot cancel the replacement',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();s.command('control-download',{action:'pause',ids:null});
  const workIds=['1001'];s.command('enqueue-download',{workIds,selection:'missing'});
  s.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','unavailable') WHERE id='1001'; UPDATE download_jobs SET state='failed'; UPDATE download_manifests SET body=json_remove(json_set(body,'$.state','failed'),'$.instanceId')"));
  const prior=s.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE id='1001'").get().body);
  const p=await s.interactive('preview-download',{workIds,admissionPreview:true});
  assert.equal(s.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE id='1001'").get().body),prior);
  const {batchId}=s.command('enqueue-download',{workIds,selection:'unsaved',revision:p.revision,previewId:p.previewId});
  s.library.write(db=>db.prepare("UPDATE download_manifests SET body=? WHERE id='1001'").run(prior));
  s.command('control-download',{action:'resume',ids:null});await s.downloads.run();
  const status=s.query('download-batch',{id:batchId});assert.deepEqual([status.changed,status.removed],[1,0]);
  assert.equal(s.library.read(db=>db.prepare("SELECT state FROM download_jobs WHERE id='1001'").get().state),'failed');
});

test('large pending selection confirms during excluded media changes and observes a late membership removal',async t=>{
  const f=fixture(t,1000),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  s.library.write(db=>db.prepare("INSERT INTO media_files VALUES('unrelated','1000','outside.png',1,?)").run('1'.repeat(64)));
  const view=s.query('list-works',{source:'total'}),selection={source:'total',all:true,ids:['1000'],revision:view.revision,scope:view.scope};
  const p=await s.interactive('download-selection',{...selection,admissionPreview:true});
  const bump=()=>s.library.write(db=>db.exec("UPDATE media_files SET size=size+1 WHERE id='unrelated'"));
  bump();
  const timer=setInterval(bump,1);
  try{
    const accepted=s.interactiveCommand('catalogue-action',{action:'download',selection:{...selection,confirmedCount:p.selected,previewId:p.previewId}});
    await new Promise(resolve=>setImmediate(resolve));
    s.library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='total' AND work_id='1001'"));
    const {batchId}=await accepted,status=s.query('download-batch',{id:batchId});
    assert.deepEqual([status.total,status.pending,status.skipped],[999,998,1]);
    assert.equal(s.library.read(db=>db.prepare("SELECT 1 FROM download_batch_items WHERE batch=? AND work_id='1001'").get(batchId)),undefined);
  }finally{clearInterval(timer);}
});

for(const change of ['epoch','dirty','churn'])test('large '+change+' membership refresh uses read slices and preserves clean members',async t=>{
  const f=fixture(t,650),s=f.open();s.acquire();await s.verify();
  s.command('control-download',{action:'pause',ids:null});
  const view=s.query('list-works',{source:'total'}),selection={source:'total',all:true,ids:[],revision:view.revision,scope:view.scope};
  const p=await s.interactive('download-selection',{...selection,admissionPreview:true});
  s.library.write(db=>db.exec("UPDATE works SET title='initial edit' WHERE id='1000'"));
  const refreshes=[],command=s.sessions.command.bind(s.sessions);
  s.sessions.command=(...args)=>{
    try{return command(...args);}catch(error){
      if(error.membership){
        refreshes.push(error.ids.length);
        if(change==='churn')s.library.write(db=>db.exec("UPDATE works SET title=title||'x' WHERE id='1000'"));
        else if(refreshes.length===1)s.library.write(db=>db.exec(change==='epoch'
          ?"DELETE FROM source_members WHERE source_id='total' AND work_id='1001'"
          :`INSERT INTO media_files SELECT 'asset-'||id,id,id||'.png',1,'${"1".repeat(64)}' FROM works WHERE id<'1250'`));
      }
      throw error;
    }
  };
  const confirmation= s.interactiveCommand('catalogue-action',{action:'download',selection:{...selection,confirmedCount:p.selected,previewId:p.previewId}});
  if(change==='churn'){
    await assert.rejects(confirmation,{code:'STALE_SELECTION'});
    assert.equal(refreshes.length,5);
    assert.equal(s.library.read(db=>db.prepare('SELECT count(*) n FROM download_batches').get().n),0);
    return;
  }
  const {batchId}=await confirmation;
  assert.deepEqual(refreshes,[650,change==='epoch'?650:250]);
  const status=s.query('download-batch',{id:batchId});
  assert.equal(status.pending,change==='epoch'?649:400);
});

test('pinned HTTPS admission preview and both confirmations survive eight seconds and renew the lease',async t=>{
  const {createHttpsService}=await import('../../server/http.mjs');
  const {ServerClient}=await import('../../electron/server-client.mjs');
  const {default:selfsigned}=await import('selfsigned');
  const tls=await selfsigned.generate([{name:'commonName',value:'localhost'}],{keySize:2048,algorithm:'sha256'});
  const s=fixture(t).open(),token='a'.repeat(48),credentials={desktop:{accountId:'owner',token}};
  const server=createHttpsService({sessions:s.sessions,credentials,key:tls.private,cert:tls.cert});
  let renewals=0;
  server.on('request',req=>{if(req.url==='/v1/renew')renewals++;});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const client=new ServerClient();
  t.after(()=>{client.lock();server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  await client.connect({url:'https://127.0.0.1:'+server.address().port,deviceId:'desktop',token,
    fingerprint:new X509Certificate(tls.cert).fingerprint256});
  await client.acquire();
  await s.source.verifyAccount(s.sessions.sourceSession({deviceId:'desktop',accountId:'owner'},client.grant));
  const command=(kind,payload)=>({kind,payload,operationId:randomUUID(),entityVersion:0});
  await client.command(command('control-download',{action:'pause',ids:null}));
  const view=await client.query('list-works',{source:'total'});
  const selection={source:'total',all:true,ids:['1000'],revision:view.revision,scope:view.scope};
  const subset=await client.query('download-selection',{...selection,admissionPreview:true});
  const originalQuery=s.sessions.interactiveQuery.bind(s.sessions),originalCommand=s.sessions.interactiveCommand.bind(s.sessions);
  const delay=()=>new Promise(resolve=>setTimeout(resolve,8200));
  s.sessions.interactiveQuery=async(...args)=>{if(args[2].kind==='preview-download')await delay();return originalQuery(...args);};
  const workIds=['1000'],preview=await client.query('preview-download',{admissionPreview:true,workIds});
  const previous=renewals;
  assert.ok(previous>0);
  s.sessions.interactiveCommand=async(...args)=>{await delay();return originalCommand(...args);};
  const commands=[command('enqueue-download',{workIds,selection:'unsaved',revision:preview.revision,previewId:preview.previewId}),
    command('catalogue-action',{action:'download',selection:{...selection,previewId:subset.previewId,confirmedCount:subset.selected}})];
  const receipts=await Promise.all(commands.map(value=>client.command(value)));
  assert.deepEqual(receipts.map(value=>value.accepted),[1,64]);
  assert.ok(renewals>previous);
  assert.ok(client.state().owned);
  s.sessions.interactiveCommand=originalCommand;
  assert.deepEqual(await client.command(commands[0]),receipts[0]);
});

test('dispatch merges both pending states by insertion order and resumes without skipping substitutions',async t=>{
  const service=fixture(t,50).open();
  const {store}=service.downloads;
  // Neither sorting by ID nor concatenating the two state groups is correct.
  const order=Array.from({length:47},(_,i)=>String(1000+(i*17)%47));
  const pending=id=>Number(id)%3===0?'pending-removal':'pending';
  const blocks=[],admitted=[];
  store.withWrite(db=>{
    db.exec(`INSERT INTO download_batches VALUES('mixed','owner','missing','{"admission":{}}','{}',47,'pending',1);
      INSERT INTO download_batches VALUES('other','owner','missing','{}','{}',1,'paused',2)`);
    const put=db.prepare(`INSERT INTO download_batch_items(batch,work_id,version,state)
      SELECT ?,work_id,revision,? FROM download_work_versions WHERE work_id=?`);
    for(const id of order)put.run('mixed',pending(id),id);
    put.run('other','pending',order[0]);
  });
  const run=closed=>dispatchBatches(store,{
    authorized:()=>({}),closed,wake:()=>{},
    classify(db,ids){
      blocks.push(ids);
      return ids.map(id=>({id,missing:pending(id)==='pending'?'pending':'remove'}));
    },
    enqueue(db,[id]){
      admitted.push(id);
      return pending(id)==='pending'?{queued:1}:{removed:1};
    }
  });
  await run(()=>blocks.length===1);
  assert.deepEqual(blocks,[order.slice(0,16)]);
  store.withWrite(db=>{
    db.prepare("UPDATE download_batch_items SET state='cancelled' WHERE batch='mixed' AND work_id=?").run(order[17]);
    db.prepare('UPDATE download_work_versions SET revision=revision+1 WHERE work_id=?').run(order[18]);
  });
  await run(()=>false);
  assert.deepEqual(blocks.flat(),order.filter(id=>id!==order[17]));
  assert.deepEqual(blocks.map(rows=>rows.length),[16,16,14]);
  assert.deepEqual(admitted,order.filter(id=>id!==order[17]&&id!==order[18]));
  assert.equal(service.state('mixed').state,'finished');
  const state=store.db.prepare('SELECT state FROM download_batch_items WHERE batch=? AND work_id=?');
  assert.equal(state.get('mixed',order[17]).state,'cancelled');
  assert.equal(state.get('mixed',order[18]).state,'changed');
  assert.equal(state.get('other',order[0]).state,'pending');
});

async function pausedBatch(t){
  const f=fixture(t);
  const s=f.open();s.acquire();await s.verify();
  // Exercise never-started items without racing a live staging file.
  s.library.write(db=>db.exec("INSERT INTO media_limits VALUES('42',0,1)"));
  const {batchId}=s.admit();
  const until=Date.now()+15000;
  while(s.state(batchId).state!=='finished'){
    assert.ok(Date.now()<until,'dispatch timeout');
    await new Promise(resolve=>setTimeout(resolve,15));
  }
  s.command('control-download',{action:'pause',ids:null});
  await s.downloads.run();
  assert.equal(s.state(batchId).queued,65);
  assert.deepEqual(f.provider.urls,[]);
  assert.equal(s.library.read(db=>db.prepare('SELECT count(*) n FROM download_queued_plans').get().n),65);
  return {f,s};
}

test('pending plans keep frozen URLs, per-job hold and ordering across pause, restart and first execution',async t=>{
  const {f,s}=await pausedBatch(t);
  const id='1064';
  const raw=s.library.read(db=>db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body);
  assert.ok(JSON.parse(raw).queuedPlan.digest);
  assert.ok(!raw.includes(address(id,'old')));
  const job=s.library.read(db=>getJob(db,id));
  assert.equal(job.state,'paused');
  assert.deepEqual(job.candidates['image-0'],[address(id,'old')]);
  const list=s.query('download-page',{tab:'active',page:2}).jobs;
  assert.match(list.find(row=>row.id===id).message,/0\/1/);
  s.command('control-download',{action:'hold',ids:['1063']});
  await s.close();
  const next=f.open();next.acquire();await next.verify();
  assert.deepEqual(next.library.read(db=>getJob(db,id)),job);
  next.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.images[0].urls[0]',?) WHERE id=?")
    .run(address(id,'new'),id));
  next.command('control-download',{action:'resume',ids:null});
  await next.downloads.run();
  assert.ok(f.provider.urls.includes(address(id,'old')));
  assert.ok(!f.provider.urls.includes(address(id,'new')));
  next.library.read(db=>{
    assert.equal(getJob(db,'1063').manualHold,true);
    const done=getJob(db,id);
    assert.equal(done.state,'complete');
    assert.equal(done.instanceId,job.instanceId);
    assert.equal(db.prepare('SELECT count(*) n FROM download_queued_plans').get().n,0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  });
});

test('missing or swapped pending plans block only the affected jobs, never a substitute URL',async t=>{
  const {f,s}=await pausedBatch(t);
  s.library.write(db=>{
    db.exec(`UPDATE download_queued_plans SET body=(SELECT body FROM download_queued_plans WHERE job='1063') WHERE job='1061';
      DELETE FROM download_queued_plans WHERE job='1062'`);
    for(const id of ['1061','1062'])assert.throws(()=>getJob(db,id),{code:'NAS_QUEUE_PLAN_INVALID'});
  });
  s.command('control-download',{action:'resume',ids:null});
  await s.downloads.run();
  s.library.read(db=>{
    for(const id of ['1061','1062']){
      assert.equal(db.prepare('SELECT state FROM download_jobs WHERE id=?').get(id).state,'review');
      assert.ok(!f.provider.urls.includes(address(id,'old')));
    }
    assert.equal(getJob(db,'1064').state,'complete');
    const left=db.prepare(`SELECT j.id,j.state,json_extract(m.body,'$.reason.code') reason
      FROM download_jobs j JOIN download_manifests m USING(id) WHERE j.state<>'complete' ORDER BY j.id`).all();
    assert.deepEqual(left.map(r=>r.id),['1061','1062'],JSON.stringify(left));
  });
  s.command('control-download',{action:'cancel',ids:['1061'],state:'waiting'});
  assert.equal(s.library.read(db=>db.prepare("SELECT state FROM download_jobs WHERE id='1061'").get().state),'review');
  s.command('control-download',{action:'cancel',ids:null,state:'failed'});
  await s.downloads.run();
  assert.equal(s.library.read(db=>db.prepare("SELECT count(*) n FROM download_jobs WHERE state='cancelled'").get().n),2);
  s.library.write(db=>{
    assert.equal(s.downloads.enqueue(db,['1061','1062'],'missing').queued,2);
    assert.deepEqual(getJob(db,'1061').candidates['image-0'],[address('1061','old')]);
  });
});

test('an independent snapshot preserves queued resource proofs without restoring a serving credential',async t=>{
  const {s,f}=await pausedBatch(t);
  const read=db=>getJob(db,'1064');
  const original=s.library.read(read);
  const saved=await preserveBeforeRollback({root:f.root,uid,libraryId:f.libraryId,confirmed:true,
    imageDigest:'sha256:'+'d'.repeat(64)});
  assert.equal(saved.verified,true);
  const restored=await restoreApproved({...saved,target:path.join(f.dir,'independent'),uid,
    libraryId:f.libraryId,confirmed:true});
  const copy=openLibrary({root:restored.target,expectedId:f.libraryId});
  try{
    copy.read(db=>{
      const job=read(db);
      assert.equal(job.instanceId,original.instanceId);
      assert.equal(job.state,'paused');
      assert.equal(job.auth.sessionKey,undefined);
      assert.deepEqual(job.candidates,original.candidates);
      assert.deepEqual(job.expected,original.expected);
      assert.equal(db.prepare('SELECT count(*) n FROM download_auth').get().n,0);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    });
  }finally{copy.close();}
  assert.deepEqual(s.library.read(read),original);
});

test('a queued plan follows rollback and cannot be inherited by a replacement after cancellation',async t=>{
  const {s}=await pausedBatch(t);
  const before=s.library.read(db=>getJob(db,'1064'));
  s.library.write(db=>{
    db.exec('SAVEPOINT pending_case');
    try{
      const active=db.prepare('SELECT id FROM download_jobs WHERE state=?').all('paused');
      assert.equal(active.length,65);
      db.prepare("DELETE FROM download_manifests WHERE id='1064'").run();
      assert.equal(db.prepare("SELECT count(*) n FROM download_queued_plans WHERE job='1064'").get().n,0);
    }finally{db.exec('ROLLBACK TO pending_case; RELEASE pending_case');}
  });
  assert.deepEqual(s.library.read(db=>getJob(db,'1064')),before);
  s.command('control-download',{action:'cancel',ids:null});
  await s.downloads.run();
  assert.equal(s.library.read(db=>getJob(db,'1064').state),'cancelled');
  s.library.write(db=>{
    const result=s.downloads.enqueue(db,['1064'],'missing');
    assert.equal(result.queued,1);
    assert.notEqual(getJob(db,'1064').instanceId,before.instanceId);
    assert.equal(db.prepare("SELECT count(*) n FROM download_queued_plans WHERE job='1064'").get().n,0);
  });
});

test('a failed pending plan insert rolls back the manifest, work version and batch position',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  s.library.write(db=>db.exec("INSERT INTO media_limits VALUES('42',0,1)"));
  const {db}=s.downloads.store;
  const versions=()=>db.prepare('SELECT work_id,revision FROM download_work_versions ORDER BY work_id').all();
  const before=versions();
  db.exec(`CREATE TEMP TRIGGER fail_plan BEFORE INSERT ON main.download_queued_plans WHEN NEW.job='1005'
    BEGIN SELECT RAISE(ABORT,'fixture storage interruption'); END`);
  const {batchId}=s.admit();
  await assert.rejects(s.downloads.run(),/fixture storage interruption/);
  assert.equal(s.state(batchId).queued,0);
  assert.deepEqual(versions(),before);
  for(const table of ['download_jobs','download_manifests','download_queued_plans'])
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0);
  db.exec('DROP TRIGGER temp.fail_plan');
  await s.downloads.run();
  assert.equal(s.state(batchId).queued,65);
  assert.equal(db.prepare('SELECT count(*) n FROM download_queued_plans').get().n,65);
  assert.deepEqual(db.prepare('SELECT id FROM download_manifests ORDER BY rowid').all().map(row=>row.id),
    Array.from({length:65},(_,i)=>String(i+1000)));
  assert.deepEqual(f.provider.urls,[]);
});

test('batch dispatch reuses write statements only within each 16-item transaction',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  s.library.write(db=>db.exec("INSERT INTO media_limits VALUES('42',0,1)"));
  const {db}=s.downloads.store;
  const prepare=db.prepare;
  const writes=new Map();
  db.prepare=function(sql){
    const stmt=prepare.call(this,sql);
    const table=/^INSERT INTO (download_jobs|download_manifests|download_queued_plans)\b/.exec(sql)?.[1];
    if(table){
      const counts=writes.get(table)??[];
      writes.set(table,counts);
      const i=counts.push(0)-1,run=stmt.run;
      stmt.run=function(...args){counts[i]++;return run.apply(this,args);};
    }
    return stmt;
  };
  try{
    const {batchId}=s.admit();
    await s.downloads.run();
    assert.equal(s.state(batchId).queued,65);
  }finally{db.prepare=prepare;}
  for(const table of ['download_jobs','download_manifests','download_queued_plans']){
    assert.deepEqual(writes.get(table),[16,16,16,16,1],table);
  }
  for(let i=0;i<65;i++){
    const id=String(1000+i),job=getJob(db,id);
    assert.equal(job.workId,id);
    assert.deepEqual(job.candidates['image-0'],[address(id,'old')]);
  }
});

test('dispatch checks each work after a new removal lock and continues past the rejected item',async t=>{
  const f=fixture(t),s=f.open();s.acquire();await s.verify();
  s.library.write(db=>db.exec("INSERT INTO media_limits VALUES('42',0,1)"));
  const {db}=s.downloads.store;
  // Install a lock after the first insert, inside the same slice. The
  // second item must see it even though the statement was already used.
  db.exec(`CREATE TEMP TRIGGER test_new_lock AFTER INSERT ON main.download_queued_plans
    WHEN NEW.job='1000' BEGIN
      INSERT INTO removal_batches(token,account,scope,revision,state,created,body)
        VALUES('testing','owner','files',1,'paused',1,'{}');
      INSERT INTO removal_items(token,ordinal,work_id,state,body)
        VALUES('testing',0,'1001','ready','{}');
    END`);
  const {batchId}=s.admit();
  await s.downloads.run();
  assert.equal(s.state(batchId).queued,64);
  const failed=db.prepare("SELECT work_id FROM download_batch_items WHERE batch=? AND state='failed'").all(batchId);
  assert.deepEqual(failed.map(row=>row.work_id),['1001']);
  assert.equal(getJob(db,'1001'),null);
  assert.equal(getJob(db,'1002').id,'1002');
  assert.equal(getJob(db,'1064').id,'1064');
  assert.deepEqual(f.provider.urls,[]);
});

test('whole rollback during dispatch leaves the entire slice pending for exactly one retry',async t=>{
  const {downloads:{store}}=fixture(t,2).open();
  const {db}=store;
  store.withWrite(conn=>conn.exec(`
    INSERT INTO download_batches VALUES('batch','owner','missing','{}','{}',2,'pending',1);
    INSERT INTO download_batch_items(batch,work_id,version,state)
      SELECT 'batch',work_id,revision,'pending' FROM download_work_versions ORDER BY work_id;
    CREATE TEMP TRIGGER stop_second BEFORE INSERT ON download_jobs WHEN NEW.id='1001'
      BEGIN SELECT RAISE(ROLLBACK,'dispatch interrupted'); END;`));
  const states=()=>db.prepare("SELECT state FROM download_batch_items WHERE batch='batch' ORDER BY work_id").all().map(r=>r.state);
  let wakes=0;
  const run=()=>dispatchBatches(store,{
    authorized:()=>({}),closed:()=>false,wake:()=>wakes++,
    enqueue(conn,[id]){
      conn.prepare("INSERT INTO download_jobs VALUES(?,?,'queued')").run(id,id);
      return {queued:1};
    }
  });
  await assert.rejects(run(),/dispatch interrupted/);
  assert.equal(db.isTransaction,false);
  assert.equal(wakes,0);
  assert.deepEqual(states(),['pending','pending']);
  assert.equal(db.prepare('SELECT count(*) n FROM download_jobs').get().n,0);
  db.exec('DROP TRIGGER temp.stop_second');
  await run();
  await run();
  assert.equal(wakes,1);
  assert.deepEqual(states(),['queued','queued']);
  assert.deepEqual(db.prepare('SELECT id FROM download_jobs ORDER BY id').all().map(r=>r.id),['1000','1001']);
});
