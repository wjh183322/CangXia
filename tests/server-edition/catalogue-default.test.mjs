// The release entry points must work without a loader or a substituted schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {library as prior} from './library-28.mjs';
import {runService} from '../../server/start.mjs';
import {CURRENT_SCHEMA,openLibrary,inspectLayout,writeDurably} from '../../server/library.mjs';
import {INDEX_SCHEMA} from '../../server/catalogue-ledger.mjs';
import * as controller from '../../server/catalogue-service.mjs';
import {seedCatalogue} from './catalogue-session-fixture.mjs';
import {id,launch} from './native-index-support.mjs';

test('new releases initialize and inspect schema 34 without synthetic DDL',async t=>{
  const dir=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-default-'));
  t.after(()=>dir.remove());
  const root=dir.path;
  const inspect=()=>runService(['inspect','--root',root]);
  assert.equal((await inspect()).to,34);
  assert.equal(CURRENT_SCHEMA,INDEX_SCHEMA);
  const init=await runService(['init','--root',root]);
  const {libraryId}=inspectLayout(root);
  assert.equal(init.libraryId,libraryId);
  assert.deepEqual(await inspect(),{state:'ready',from:34,to:34,spaceRequired:0,libraryId});
  const lib=openLibrary({root,expectedId:libraryId});
  try{
    assert.equal(lib.from,34);
    lib.read(db=>{
      const state=db.prepare('SELECT * FROM catalogue_index_state').all();
      assert.equal(state.length,1);
      assert.equal(state[0].holder,null);
      assert.equal(state[0].ack,null);
      assert.equal(state[0].flight,null);
      assert.equal(state[0].schema_id,db.prepare('PRAGMA schema_version').get().schema_version);
    });
  }finally{lib.close();}
});

function isolatedVolumes(t){
  const dir=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-default-growth-'));
  t.after(()=>dir.remove());
  const volumes={};
  for(const key of ['library','config','approved','rehearsal']){
    volumes[key]=path.join(dir.path,key);
    fs.mkdirSync(volumes[key],{mode:0o700});
  }
  if(process.platform==='linux'){
    const read=fs.readFileSync;
    const mounts=Object.values(volumes).map((p,i)=>(i+1)+' 0 0:2 /'+i+' '+p.replaceAll(' ','\\040')+' rw - ext4 disk rw').join('\n');
    t.mock.method(fs,'readFileSync',(f,...args)=>f==='/proc/self/mountinfo'?mounts:read(f,...args));
  }
  return volumes;
}

test('the product controller serves 9999 works directly and activates the index at 10000',async t=>{
  const volumes=isolatedVolumes(t);
  const root=volumes.library;
  const seed=seedCatalogue(root,openLibrary,{count:9999,authorCount:120,partnerBase:9000,profiles:true});
  assert.equal(seed.schema,34);
  const {libraryId}=inspectLayout(root);
  const identity=path.join(volumes.config,'identity');
  fs.mkdirSync(identity,{mode:0o700});
  writeDurably(path.join(identity,'library-id'),libraryId);
  const lib=openLibrary({root,expectedId:libraryId});
  const f={root,volumes,api:{controller}};
  let app;
  try{
    app=launch(f,lib);
    assert.equal((await app.settled()).state,'small');
    assert.equal((await app.list('旅行')).total,9999);
    assert.deepEqual(fs.readdirSync(volumes.config),['identity']);
    lib.write(db=>{
      db.prepare("INSERT INTO works VALUES(?, '新增影片', ?)").run(id(10000),JSON.stringify({author:{uid:'80200',nickname:'新作者甲'}}));
      db.prepare("INSERT INTO source_members VALUES('total',?,10000,1)").run(id(10000));
    });
    assert.equal((await app.list()).total,10000);
    // Crossing the threshold wakes the small-library controller on demand.
    assert.deepEqual((await app.list('影片')).ids,[id(10000)]);
    const ready=await app.settled();
    assert.equal(ready.state,'ready',ready.reason);
    assert.equal(ready.works,10000);
    assert.deepEqual((await app.list('新增影片')).ids,[id(10000)]);
    assert.deepEqual((await app.authors('新作者甲')).items,[['uid:80200','新作者甲']]);
    assert.equal(app.status().searches,ready.searches+1);
    assert.equal(app.status().authors,ready.authors+1);
    await app.service.close();
    app=launch(f,lib);
    const reopened=await app.settled();
    assert.equal(reopened.state,'ready',reopened.reason);
    assert.equal(reopened.works,0);
    assert.deepEqual((await app.list('新增影片')).ids,[id(10000)]);
  }finally{await app?.service.close();lib.close();}
});

// Exercise the offline command against a v28 database before any listener starts.
test('ordinary start never upgrades a v28 library and a matching approval is idempotent',async t=>{
  const dir=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-default-upgrade-'));
  t.after(()=>dir.remove());
  const root=dir.path;
  const old=prior.openLibrary({root,mode:'init'});
  const {libraryId}=old;
  try{
    assert.equal(old.from,28);
    old.write(db=>db.exec(`
      INSERT INTO works VALUES('100','初始','{}');
      INSERT INTO source_members VALUES('total','100',42,1);
      INSERT INTO work_tags VALUES('100','测试');
      UPDATE download_options SET paused=1;`));
  }finally{old.close();}
  const {file,dir:owner}=inspectLayout(root,libraryId);
  const snapshots=()=>fs.readdirSync(path.join(owner,'snapshots'));
  const digest=()=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const before=digest(),args=['--root',root,'--library-id',libraryId];
  const preview=await runService(['inspect',...args]);
  assert.deepEqual([preview.state,preview.from,preview.to],['migration-required',28,34]);
  assert.match(preview.impact,/配置卷.*索引/);
  assert.ok(preview.spaceRequired>0);
  assert.deepEqual(await runService(['start',...args]),preview);
  const approval={libraryId,from:28,to:34,confirmed:true,imageDigest:'sha256:'+'b'.repeat(64),operationId:randomUUID()};
  const upgrade=(overrides={})=>runService(['upgrade',...args,'--from','28','--to','34',
    '--image-digest',approval.imageDigest,'--approval',JSON.stringify({...approval,...overrides})]);
  for(const patch of [{confirmed:false},{from:27},{to:29},{imageDigest:'sha256:'+'c'.repeat(64)},{libraryId:randomUUID()}]){
    await assert.rejects(upgrade(patch),/approval/);
    assert.equal(digest(),before);
  }
  assert.deepEqual(snapshots(),[]);
  const receipt=await upgrade();
  assert.deepEqual(await upgrade(),receipt);
  await assert.rejects(upgrade({operationId:randomUUID()}),/No matching completed upgrade/);
  assert.equal(snapshots().length,1);
  const archive=new DatabaseSync(path.join(owner,receipt.snapshot,'library.sqlite'),{readOnly:true});
  const state=db=>[db.prepare("SELECT work_id,position,order_generation FROM source_members WHERE source_id='total'").get(),
    db.prepare('SELECT tag FROM work_tags').get().tag,db.prepare('SELECT paused FROM download_options').get().paused];
  let priorState;
  try{
    assert.equal(prior.verifyIdentity(archive,libraryId),28);
    priorState=state(archive);
  }finally{archive.close();}
  assert.equal((await runService(['inspect',...args])).state,'ready');
  const library=openLibrary({root,expectedId:libraryId});
  try{
    assert.equal(library.from,34);
    assert.deepEqual(library.read(state),priorState);
    assert.equal(library.read(db=>db.prepare('SELECT count(*) n FROM catalogue_index_state').get().n),1);
  }finally{library.close();}
});

test('the Compose index exercise checks a single change and a restart on disposable directories',async t=>{
  const {verifyMountedIndex}=await import('./mounted-index.mjs');
  const {library:root,config,approved,rehearsal}=isolatedVolumes(t);
  const library=openLibrary({root,mode:'init'});
  const {libraryId}=library;
  library.close();
  fs.mkdirSync(path.join(config,'identity'),{mode:0o700});
  writeDurably(path.join(config,'identity','library-id'),libraryId);
  await verifyMountedIndex(root,config,approved,rehearsal);
});
