// Offline only. Run from the repository root with the pinned Git object available.
// No mount, account or approval arguments are accepted.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {registerHooks,createRequire} from 'node:module';
import * as product from '../../server/library.mjs';
import {createSessionService} from '../../server/session.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import * as productUpgrade from '../../server/upgrade.mjs';

const large=process.argv.includes('--large'),paired=process.argv.includes('--paired');
const baselines={
  17:['699d010a61dd477dc28e98284a75dc1c035a2c10','0.4.13','0.4.12'],
  21:['610c949e5686c53b093952629c2f44a7741b1c18','0.4.48','0.4.80'],
  26:['cd5b734aa2d9185dfd43369bad35f56491b2c66f','0.4.57','0.4.120'],
  27:['253ab9b8a9962a15474ebe01f457f1bfc8787894','0.4.57','0.4.124'],
  28:['bc1b7e8c79c34883a99746032afeaee1b8935a18','0.4.82','0.4.215']
};
// Device kits supply their own prior runtime. Local runs use the same pinned revisions.
const versions=process.argv.slice(2).filter(arg=>/^--v[0-9]+$/.test(arg));
assert.ok(versions.length<=1);
const from=versions.length?Number(versions[0].slice(3)):paired?26:17;
assert.ok(Object.hasOwn(baselines,from)&&(!paired||from===17||from===26||from===27));
const recent=process.argv.includes('--prior-255');
if(recent)assert.ok(from===28&&!paired&&!process.argv.includes('--index-trial'));
const [baseline,desktopVersion,serverVersion]=recent
  ?['32f4f16126da0052c521025ff814d35fdce9914f','0.4.84','0.4.255']
  :baselines[from];
// Only the archived v29 experiment requires explicit substitution.
// For a v28 input, use the staged production files by default.
const experimental=process.argv.includes('--index-trial');
const native=process.argv.includes('--native-index')||(from===28&&!experimental&&product.CURRENT_SCHEMA===34);
assert.ok(!(native&&experimental));
const trial=native||experimental;
assert.equal(trial,from===28);
if(trial)assert.ok(!paired&&!process.argv.includes('--timing')&&product.CURRENT_SCHEMA===34);
const transferWorker=process.argv.includes('--transfer-worker');
const faults=process.argv.includes('--fault-matrix');
if(transferWorker||faults)assert.ok(trial&&!large&&!(transferWorker&&faults));
const matrix=transferWorker||faults?await import('./upgrade-fault-matrix.mjs'):null;
const trialModule=experimental?await import('./projection-upgrade-trial.mjs'):null;
let candidate,current;
const [saved,held,removed,gone]=[1,2,3,4].map(n=>String(9223372036854775807n+BigInt(n)));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const replacement=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
// This decoder-tolerated fixture has an invalid IDAT checksum and must not publish.
const invalid=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==','base64');
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const data=root=>path.join(root,'cangxia-server');
const dbFile=root=>path.join(data(root),'library.sqlite');
const who={accountId:'fixture',deviceId:'pc'};
const grant=session=>session.acquire(who,{deviceId:who.deviceId,instanceId:randomUUID(),operationId:randomUUID()});
const epoch=trial?randomUUID():'fixture';
const source={account:()=>({uid:'42',authEpoch:epoch})};
const command={operationId:randomUUID(),kind:'enqueue-download',entityVersion:0,
  payload:{workIds:[saved,held],selection:'missing'}};

async function loadBaseline(tree){
  if(paired){
    assert.equal(json(new URL('../../prior/server/package.json',import.meta.url)).version,serverVersion);
    const [library,downloads,session]=await Promise.all(['library','downloads','session']
      .map(name=>import(new URL('../../prior/server/'+name+'.mjs',import.meta.url))));
    assert.equal(library.CURRENT_SCHEMA,from);
    return {library,downloads,session};
  }
  const git=(args,options={})=>execFileSync('git',args,{maxBuffer:16*1024*1024,...options,windowsHide:true});
  const list=git(['show',baseline+':server/Dockerfile.dockerignore'],{encoding:'utf8'})
    .split(/\r?\n/).filter(line=>line.startsWith('!')).map(line=>line.slice(1))
    .filter(p=>/^(?:package\.json|(?:server|shared|electron)\/[a-zA-Z0-9_\/-]+\.(?:json|sql|mjs))$/.test(p));
  const bytes=git(['cat-file','--batch'],{input:list.map(p=>baseline+':'+p+'\n').join('')});
  fs.mkdirSync(tree);
  let cursor=0;
  for(const name of list){
    const end=bytes.indexOf(10,cursor);
    const match=/^[a-f0-9]+ blob (\d+)$/.exec(bytes.toString('ascii',cursor,end));
    assert.ok(match,name);
    const size=Number(match[1]),file=path.join(tree,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,bytes.subarray(end+1,end+1+size),{flag:'wx'});
    cursor=end+size+2;
  }
  assert.equal(cursor,bytes.length);
  assert.equal(json(path.join(tree,'package.json')).version,desktopVersion);
  assert.equal(json(path.join(tree,'server/package.json')).version,serverVersion);
  // Permit only preinstalled dependencies with exactly the previous lock identity.
  const server=createRequire(new URL('../../server/package.json',import.meta.url));
  const lock=json(path.join(tree,'server/package-lock.json')).packages;
  const prefix=pathToFileURL(tree+path.sep).href;
  const hooks=registerHooks({resolve(name,context,next){
    if(context.parentURL?.startsWith(prefix)&&Object.hasOwn(lock[''].dependencies,name)){
      const key='node_modules/'+name;
      const prior=lock[key],local=server('./package-lock.json').packages[key];
      assert.equal(prior.integrity,local.integrity);
      assert.equal(prior.version,server('./'+key+'/package.json').version);
      return {url:pathToFileURL(server.resolve(name)).href,shortCircuit:true};
    }
    return next(name,context);
  }});
  try{
    const [library,downloads,session]=await Promise.all(['library','downloads','session']
      .map(name=>import(prefix+'server/'+name+'.mjs')));
    assert.equal(library.CURRENT_SCHEMA,from);
    const client=faults?await import(prefix+'electron/server-client.mjs'):null;
    const recovery=native&&faults?await import(prefix+'server/recovery.mjs'):null;
    return {library,downloads,session,recovery,Client:client?.ServerClient};
  }finally{hooks.deregister();}
}

function seed(db){
  db.exec("INSERT INTO source_account VALUES(1,'42','样本','profile'); INSERT INTO download_auth VALUES(1,'fixture-key')");
  const insert=db.prepare('INSERT INTO works VALUES(?,?,?)');
  for(const id of [saved,held,removed,gone]){
    const work={id,name:'样本'+id,type:'images',author:{nickname:'测试',...(trial&&{uid:'1234'})},
      remoteState:id===gone?'unavailable':'available',
      images:Array.from({length:id===held?2:1},(_,index)=>({index,urls:['https://p3.douyinpic.com/'+id+'-'+index]}))};
    insert.run(id,work.name,JSON.stringify(work));
  }
  db.exec("INSERT INTO read_sources VALUES('folder:75','42','样本夹','{}',1,0)");
  const member=db.prepare('INSERT INTO source_members VALUES(?,?,?,?)');
  [saved,held,removed,gone].forEach((id,i)=>member.run('total',id,i,1));
  [held,saved].forEach((id,i)=>member.run('folder:75',id,i,3));
  db.prepare("INSERT INTO membership_removals VALUES('folder:75',?,1,1)").run(removed);
  if(native){
    // The completed work shares a single archive across two named folders.
    // The in-flight work has already been removed from just the second one.
    db.exec("INSERT INTO read_sources VALUES('folder:78','42','共同归属','{}',1,0)");
    member.run('folder:78',saved,0,1);
    db.prepare("INSERT INTO membership_removals(source_id,work_id,revision,version) VALUES('folder:78',?,2,1)").run(held);
  }
  db.prepare("INSERT INTO work_tags VALUES(?,'保留')").run(saved);
  if(large){
    db.exec("INSERT INTO read_sources VALUES('folder:76','42','large','{}',1,0)");
    for(let i=4;i<41817;i++){
      const id=String(BigInt(saved)+BigInt(i));
      insert.run(id,'fixture',JSON.stringify({id,name:'fixture',type:'images',images:[]}));
      member.run('folder:76',id,i-4,1);
    }
  }
}
const historyTables=['read_batches','read_steps','read_anchors','read_finalizers','source_read_runs',
  'source_read_items','source_page_operations','read_differences','membership_restorations'];

async function createHistory(old,library){
  const {parseSourcePage}=await import('../../server/source-parser.mjs');
  const folder={kind:'collection',id:'77'};
  library.write(db=>db.exec("INSERT INTO read_sources VALUES('folder:77','42','past','{}',1,0)"));
  const items=Array.from({length:120},(_,i)=>String(8200000000000000000n+BigInt(i)));
  const service=old.session.createSessionService({library,readDelay:0,source:{...source,
    async readSourcePage({source:ref,cursor,signal}){
      signal.throwIfAborted();
      assert.equal(ref.id,folder.id);
      const begin=Number(cursor),end=begin+30;
      return parseSourcePage({source:ref,inputCursor:cursor,status:200,observedAt:'2026-12-01T03:00:00Z',
        text:JSON.stringify({aweme_list:items.slice(begin,end).map(aweme_id=>({aweme_id,item_title:'旧库'+aweme_id})),
          has_more:end<items.length,cursor:end<items.length?String(end):'0'})});
    }
  }});
  try{
    const token=grant(service);
    for(const mode of ['full','quick']){
      if(mode==='quick')items.unshift('901','902');
      const {jobId}=service.command(who,token,{kind:'start-read',operationId:randomUUID(),entityVersion:0,
        payload:{source:folder,mode}});
      const deadline=performance.now()+30000;
      const read=()=>service.query(who,token,{kind:'read-job',payload:{jobId}});
      while(read().running){
        assert.ok(performance.now()<deadline,'incomplete old read');
        await delay(10);
      }
      const job=read(),step=job.steps[0];
      assert.equal(job.status,'complete',job.message);
      assert.equal(step.outcome,mode==='quick'?'matched':'end');
      assert.equal(step.checked,mode==='quick'?90:120);
    }
    service.release(who,token,randomUUID());
  }finally{await service.close();}
}

function evidence(db){
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const ordered=db.prepare('SELECT work_id FROM source_members WHERE source_id=? ORDER BY order_generation DESC,position,work_id');
  const ids=id=>ordered.all(id).map(row=>row.work_id);
  assert.deepEqual(ids('total'),[saved,held,removed,gone]);
  assert.deepEqual(ids('folder:75'),[held,saved]);
  if(native){
    assert.deepEqual(ids('folder:78'),[saved]);
    assert.equal(db.prepare("SELECT work_id FROM membership_removals WHERE source_id='folder:78'").get().work_id,held);
  }
  assert.equal(db.prepare("SELECT work_id FROM membership_removals WHERE source_id='folder:75'").get().work_id,removed);
  assert.equal(JSON.parse(db.prepare('SELECT body FROM works WHERE id=?').get(gone).body).remoteState,'unavailable');
  const tables=['works','work_tags','source_members','membership_removals','read_sources','command_receipts',
    'download_jobs','download_options','download_manifests','file_commits','media_files','archive_assets','archive_homes'];
  if(trial){
    tables.push(...historyTables);
    assert.equal(ids('folder:77').length,122);
    assert.equal(db.prepare("SELECT count(*) n FROM source_read_items WHERE observed IS NOT NULL").get().n,210);
  }
  const state=Object.fromEntries(tables.map(table=>[table,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
  if(matrix)state.plans=matrix.backupState(db);
  return state;
}
function verifyFiles(root,rows){
  for(const row of rows){
    const media=path.join(data(root),'media');
    const file=path.resolve(media,row.relative_path);
    assert.ok(file.startsWith(media+path.sep));
    assert.equal(fs.statSync(file).size,row.size);
    assert.equal(sha(file),row.sha256);
  }
}
function prefix(root){
  const dir=path.join(data(root),'media');
  const files=fs.readdirSync(dir,{recursive:true}).filter(name=>name.endsWith('.part'));
  assert.equal(files.length,1);
  const file=path.join(dir,files[0]),stat=fs.statSync(file,{bigint:true});
  assert.deepEqual(fs.readFileSync(file),png.subarray(0,20));
  return {name:files[0],ino:stat.ino,dev:stat.dev,mtime:stat.mtimeNs};
}
const reply=(body=png,status=200,extra={})=>new Response(body,{status,headers:{
  'Content-Type':'image/png','Content-Length':String(body.length),etag:'"fixture"',...extra
}});
const job=(library,id)=>library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body));
const control=(library,downloads,action,ids=null)=>library.write(db=>downloads.control(db,{action,ids}));

async function prepare(root,old){
  fs.mkdirSync(root,{mode:0o700});
  const library=old.library.openLibrary({root,mode:'init'});
  const expectedId=json(path.join(data(root),'identity.json')).libraryId;
  let downloads,session;
  const fetched=[];
  try{
    library.write(seed);
    if(trial)await createHistory(old,library);
    if(transferWorker)matrix.assignPlan(library);
    downloads=old.downloads.createDownloads({root,library,source,checkpointBytes:12,fetchAsset:async(url,{signal})=>{
      const key=new URL(url).pathname.slice(1);
      fetched.push(key);
      if(key!==held+'-1')return reply();
      return new Response(new ReadableStream({start(controller){
        controller.enqueue(png.subarray(0,20));
        signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
      }}),{headers:{'Content-Type':'image/png','Content-Length':String(png.length),etag:'"fixture"'}});
    }});
    library.write(db=>downloads.control(db,{action:'concurrency',value:1}));
    session=old.session.createSessionService({library,source,downloads});
    const token=grant(session);
    const receipt=session.command(who,token,command);
    const deadline=performance.now()+15000;
    while(!downloads.store.fileCommits(held).some(c=>c.body.checkpoint?.offset===20)){
      assert.ok(performance.now()<deadline,'expected durable old-format partial download');
      await delay(15);
    }
    if(transferWorker){
      assert.deepEqual(fetched,[saved+'-0',held+'-0',held+'-1']);
      assert.equal(job(library,saved).state,'complete');
      assert.equal(job(library,held).state,'running');
      assert.deepEqual(job(library,held).completedKeys,['image-0']);
      const state=library.read(evidence);
      verifyFiles(root,state.media_files);
      matrix.interruptTransfer({root,expectedId,state,receipt,partial:prefix(root),operationId:command.operationId});
      assert.fail('active transfer was not interrupted');
    }
    assert.equal(control(library,downloads,'hold',[held]).changed,1);
    await downloads.run();
    control(library,downloads,'pause');
    await downloads.run();
    session.release(who,token,randomUUID());
    assert.deepEqual(fetched,[saved+'-0',held+'-0',held+'-1']);
    assert.equal(job(library,saved).state,'complete');
    assert.equal(job(library,held).manualHold,true);
    assert.deepEqual(job(library,held).completedKeys,['image-0']);
    const state=library.read(evidence);
    verifyFiles(root,state.media_files);
    assert.equal(state.media_files.filter(f=>f.work_id===saved).length,2);
    assert.equal(state.download_options[0].paused,1);
    assert.equal(state.media_files.filter(f=>f.work_id===held).length,1);
    assert.equal(state.command_receipts.filter(row=>row.operation_id===command.operationId).length,1);
    return {expectedId,receipt,state,partial:prefix(root)};
  }finally{session?.close();await downloads?.close();library.close();}
}

async function upgrade(root,prior,scenario,old){
  const {applyUpgrade,inspectUpgrade}=candidate?.upgrade??productUpgrade;
  const {expectedId,state}=prior;
  const probe=inspectUpgrade(root,expectedId);
  assert.equal(probe.from,from);
  assert.equal(probe.state,'migration-required');
  const imageDigest='sha256:'+'c'.repeat(64);
  const version={from,to:current.CURRENT_SCHEMA,imageDigest};
  const authorization={confirmed:true,operationId:randomUUID(),libraryId:expectedId,...version};
  const request={root,expectedId,...version,approval:authorization};
  const before=sha(dbFile(root));
  await assert.rejects(applyUpgrade({...request,approval:{...authorization,libraryId:randomUUID()}}),/approval/);
  assert.equal(sha(dbFile(root)),before);
  let snapshots;
  if(faults){
    await assert.rejects(applyUpgrade({...request,approval:{...authorization,confirmed:false}}),/approval/);
    await assert.rejects(applyUpgrade({...request,expectedId:randomUUID()}),/approval/);
    // Matching approval for a different library must reach the mount check.
    const wrongId=randomUUID();
    await assert.rejects(applyUpgrade({...request,expectedId:wrongId,
      approval:{...authorization,libraryId:wrongId}}),/formal library/);
    assert.equal(sha(dbFile(root)),before);
    assert.deepEqual(fs.readdirSync(path.join(data(root),'snapshots')),[]);
    snapshots=await matrix.exerciseFault(scenario,request,candidate.tree);
    prior.migrationWal=snapshots.wal;
    if(scenario!=='committed'){
      assert.equal(inspectUpgrade(root,expectedId).from,28);
      const original=old.library.openLibrary({root,expectedId});
      try{
        assert.deepEqual(original.read(evidence),state);
        verifyFiles(root,state.media_files);
        assert.deepEqual(prefix(root),prior.partial);
        assert.equal(original.read(db=>db.prepare('SELECT count(*) n FROM upgrade_receipts WHERE operation_id=?').get(authorization.operationId).n),0);
      }finally{original.close();}
    }else assert.equal(inspectUpgrade(root,expectedId).state,'ready');
  }
  if(scenario==='interrupted'){
    if(native){
      const {exerciseFault}=await import('./upgrade-fault-matrix.mjs');
      snapshots=await exerciseFault(scenario,request,candidate.tree);
    }else{
      const crash=await trialModule.projectionUpgrade(true);
      await assert.rejects(crash.upgrade.applyUpgrade(request),/interrupted ledger transition/);
    }
    assert.equal(inspectUpgrade(root,expectedId).from,28);
    const reopened=old.library.openLibrary({root,expectedId});
    try{
      assert.deepEqual(reopened.read(evidence),state);
      verifyFiles(root,state.media_files);
      assert.deepEqual(prefix(root),prior.partial);
    }finally{reopened.close();}
    request.approval={...authorization,operationId:randomUUID()};
  }
  const result=await applyUpgrade(request);
  assert.deepEqual(await applyUpgrade(request),result);
  if(snapshots){
    const after=fs.readdirSync(path.join(data(root),'snapshots'));
    snapshots.verifySnapshots();
    assert.equal(after.length,snapshots.names.length+Number(scenario!=='committed'));
    assert.ok(snapshots.names.every(file=>after.includes(file)));
    assert.equal(snapshots.names.includes(path.basename(result.snapshot)),scenario==='committed');
  }
  const dir=path.join(data(root),result.snapshot);
  const manifest=path.join(dir,'manifest.json');
  const snapshot=path.join(dir,'library.sqlite');
  assert.equal(sha(manifest),result.manifestSha256);
  assert.equal(sha(snapshot),json(manifest).databaseSha256);
  assert.equal(json(manifest).media.length,state.media_files.length);
  assert.equal(inspectUpgrade(root,expectedId).state,'ready');
  assert.deepEqual(prefix(root),prior.partial);
  const library=current.openLibrary({root,expectedId});
  try{
    assert.deepEqual(library.read(evidence),state);
    verifyFiles(root,state.media_files);
    library.read(db=>{
      if(faults)return assert.deepEqual(matrix.backupState(db),state.plans);
      const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'backup_*'").all();
      assert.equal(tables.length,26);
      assert.ok(tables.some(row=>row.name==='backup_source_windows'));
      assert.ok(tables.some(row=>row.name==='backup_read_waits'));
      for(const {name} of tables){
        assert.match(name,/^backup_[a-z_]+$/);
        assert.equal(db.prepare('SELECT count(*) n FROM '+name).get().n,0,name);
      }
    });
  }
  finally{library.close();}
  return snapshot;
}

function rollback(root,snapshot){
  // Only restore this disposable, closed database. A snapshot does not back up
  // media. Keep the physical volume intact and retain the upgraded DB separately.
  const file=dbFile(root),dir=data(root);
  const retained=path.join(temp.path,'post-upgrade');
  assert.equal(path.dirname(root),temp.path);
  assert.equal(path.dirname(file),dir);
  assert.ok(fs.lstatSync(file).isFile()&&!fs.existsSync(retained));
  fs.mkdirSync(retained);
  // SQLite can leave side files after the last read-only connection closes.
  // Preserve the upgraded set separately so its WAL never mixes with the snapshot.
  assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(temp.path));
  assert.equal(fs.realpathSync(dir),path.join(fs.realpathSync(root),'cangxia-server'));
  assert.equal(fs.realpathSync(retained),path.join(fs.realpathSync(temp.path),'post-upgrade'));
  for(const name of fs.readdirSync(dir).filter(name=>name.startsWith('library.sqlite'))){
    assert.ok(['library.sqlite','library.sqlite-wal','library.sqlite-shm'].includes(name));
    assert.ok(fs.lstatSync(path.join(dir,name)).isFile());
    fs.renameSync(path.join(dir,name),path.join(retained,name));
  }
  fs.copyFileSync(snapshot,file,fs.constants.COPYFILE_EXCL);
  assert.equal(sha(file),sha(snapshot));
}

// Four synthetic Docker bind roots. Only the Linux mount table is simulated.
async function nativeLookup(root,library,runtime){
  const base=fs.mkdtempSync(path.join(path.dirname(root),'mounts-'));
  const volumes={library:root};
  for(const name of ['approved','rehearsal','config']){
    volumes[name]=path.join(base,name);
    fs.mkdirSync(volumes[name],{mode:0o700});
  }
  const identity=path.join(volumes.config,'identity');
  fs.mkdirSync(identity,{mode:0o700});
  runtime.library.writeDurably(path.join(identity,'library-id'),library.libraryId);
  let listener;
  if(process.platform==='linux'){
    const {mock}=await import('node:test');
    const read=fs.readFileSync;
    const mounts=Object.entries(volumes).map(([role,file],i)=>
      (i+2)+' 1 0:2 /'+role+' '+file.replaceAll(' ','\\040')+(role==='approved'?' ro':' rw')+' - ext4 disk rw');
    const table=['1 0 0:1 / / ro - overlay root rw',...mounts].join('\n');
    listener=mock.method(fs,'readFileSync',(file,...args)=>file==='/proc/self/mountinfo'?table:read(file,...args));
  }
  try{return await runtime.index.openCatalogueIndex({root,library,volumes});}
  finally{listener?.mock.restore();}
}

async function resume(root,prior,runtime,scenario){
  const changed=scenario==='replacement'||scenario==='invalid';
  let corrupt=scenario==='invalid';
  const {expectedId,state,receipt}=prior;
  const library=runtime.library.openLibrary({root,expectedId});
  const calls=[];
  let downloads,session,lookup,paths,wire;
  try{
    assert.deepEqual(library.read(evidence),state);
    assert.deepEqual(prefix(root),prior.partial);
    downloads=runtime.downloads.createDownloads({root,library,source,fetchAsset:async(url,{headers})=>{
      const range=new Headers(headers).get('range');
      calls.push([new URL(url).pathname.slice(1),range,new Headers(headers).get('if-range')]);
      const body=corrupt?invalid:changed?replacement:png,etag=changed?'"v2"':'"fixture"';
      if(!range)return reply(body,200,{etag});
      return reply(body.subarray(20),206,{etag,'Content-Range':'bytes 20-'+(body.length-1)+'/'+body.length});
    }});
    if(native&&scenario!=='restore'){
      lookup=await nativeLookup(root,library,runtime);
      assert.ok(lookup.current(),lookup.reason);
      assert.ok((await lookup.drain()).published,lookup.reason);
      assert.equal((await lookup.compact()).pending,0);
      assert.ok(lookup.current().available());
      paths={text:false,authors:false};
      lookup.onText=()=>{paths.text=true;};
      lookup.onAuthors=()=>{paths.authors=true;};
      session=runtime.session.createSessionService({library,source,downloads,catalogueIndex:lookup});
    }else if(experimental&&scenario!=='restore'){
      const {projectedLookup}=await import('./projection-session.mjs');
      lookup=await projectedLookup(root,library);
      assert.ok((await lookup.view.drain()).published);
      await lookup.view.compact();
      ({service:session,paths}=lookup.create(library,downloads,{source}));
    }else session=runtime.session.createSessionService({library,source,downloads});
    const expected=[[held+'-1','bytes=20-','"fixture"']];
    if(changed)expected.push([held+'-1',null,null]);
    // Exercise the startup dispatch before any client can wake the queue.
    // The other faults still exercise a client replay before the first run.
    const bootResume=faults&&['uncommitted','committed'].includes(scenario);
    if(bootResume){
      assert.equal(job(library,held).state,'running');
      assert.deepEqual(calls,[]);
      await downloads.run();
      assert.deepEqual(calls,expected);
      assert.equal(job(library,held).state,'complete');
    }
    if(faults){
      assert.equal(typeof runtime.Client,'function');
      const {loopback}=await import('./projection-overlap-https.mjs');
      wire=await loopback(session,who,null,null,runtime.Client);
    }
    const token=wire?.client.grant??grant(session);
    if(trial){
      const check=async(kind,input)=>wire?wire.client.query(kind,{source:'total',...input}):
        session.interactiveQuery(who,token,{kind,payload:{source:'total',...input}});
      assert.deepEqual((await check('list-works',{filter:{query:'保留'}})).ids,[saved]);
      assert.deepEqual((await check('catalogue-choices',{kind:'authors'})).items,[['uid:1234','测试']]);
      if(lookup)assert.ok(paths.text&&paths.authors);
      if(!bootResume)assert.deepEqual(prefix(root),prior.partial);
      assert.deepEqual(calls,bootResume?expected:[]);
    }
    if(wire){
      await wire.client.renew();
      assert.deepEqual(await wire.client.command(command),receipt);
    }else assert.deepEqual(session.command(who,token,command),receipt);
    assert.throws(()=>session.command(who,token,{...command,payload:{...command.payload,workIds:[held]}}),
      e=>e.code==='OPERATION_CONFLICT');
    await downloads.run();
    if(!faults){
      assert.equal(library.read(downloads.state).paused,true);
      control(library,downloads,'resume');
      await downloads.run();
      assert.deepEqual(calls,[]);
      assert.equal(job(library,held).manualHold,true);
      assert.equal(control(library,downloads,'release-hold',[held]).changed,1);
      await downloads.run();
    }else assert.equal(library.read(downloads.state).paused,false);
    assert.deepEqual(calls,expected);
    if(corrupt){
      const failed=job(library,held);
      assert.equal(failed.state,'failed');
      assert.equal(failed.reason.code,'NAS_MEDIA_FORMAT');
      assert.deepEqual(failed.completedKeys,['image-0']);
      const remaining=library.read(evidence).media_files;
      assert.deepEqual(remaining,state.media_files);
      verifyFiles(root,remaining);
      corrupt=false;
      library.write(db=>downloads.control(db,{action:'retry',jobId:held}));
      await downloads.run();
      assert.deepEqual(calls,[...expected,[held+'-1',null,null]]);
    }
    const completed=job(library,held);
    assert.equal(completed.state,'complete',completed.reason?.code);
    assert.equal(job(library,saved).state,'complete');
    const after=library.read(evidence);
    assert.deepEqual(after.command_receipts.filter(row=>row.operation_id===command.operationId),
      state.command_receipts.filter(row=>row.operation_id===command.operationId));
    if(trial)for(const table of historyTables)assert.deepEqual(after[table],state[table],table);
    if(faults)assert.deepEqual(after.plans,state.plans);
    assert.equal(after.download_jobs.length,2);
    assert.equal(after.media_files.length,5);
    verifyFiles(root,after.media_files);
    const images=state.media_files.filter(row=>row.id.endsWith(':image-0'));
    assert.equal(images.length,2);
    for(const previous of images)
      assert.deepEqual(after.media_files.find(row=>row.id===previous.id),previous);
    assert.deepEqual(after.work_tags,state.work_tags);
    assert.deepEqual(after.source_members,state.source_members);
    assert.deepEqual(after.membership_removals,state.membership_removals);
    const media=path.join(data(root),'media');
    assert.equal(fs.readdirSync(media,{recursive:true}).filter(p=>p.endsWith('.part')).length,0);
    for(const row of after.media_files){
      const file=path.join(media,row.relative_path);
      if(row.id.endsWith(':metadata')){
        const meta=json(file);
        assert.equal(meta.workId,row.work_id);
        assert.equal(meta.collectionId,'75');
        assert.deepEqual(meta.localTags,row.work_id===saved?['保留']:[]);
        assert.deepEqual(meta.assets.map(a=>a.key),row.work_id===saved?['image-0']:['image-0','image-1']);
      }else assert.deepEqual(fs.readFileSync(file),changed&&row.id===held+':image-1'?replacement:png);
    }
    if(wire){
      assert.deepEqual((await wire.client.query('list-works',{source:'total'})).ids,[saved,held,removed,gone]);
      if(native){
        assert.deepEqual((await wire.client.query('list-works',{source:'folder:75'})).ids,[held,saved]);
        assert.deepEqual((await wire.client.query('list-works',{source:'folder:78'})).ids,[saved]);
      }
      await wire.client.release();
      assert.equal(wire.client.state().owned,false);
    }
    return {assets:after.media_files.length,requests:calls.length,offset:20,
      ...(trial&&{indexed:!!lookup}),...(wire&&{desktop:desktopVersion})};
  }finally{
    try{await wire?.close();}finally{
      try{await session?.close();}finally{lookup?.close();await downloads?.close();library.close();}
    }
  }
}

// Pair cold opens and same-connection checks on two empty-plan volumes.
// No real queue, clocks or provider access. Measure full transaction costs
// as well as catalog-only checks to distinguish parsing from business SQL.
function compareIdle(old,temp){
  const stores=[];
  try{
    for(const runtime of [old.library,current]){
      const root=fs.mkdtempSync(path.join(temp.path,'idle-'));
      const lib=runtime.openLibrary({root,mode:'init'});
      stores.push({runtime,lib});
      lib.write(seed);
    }
    const measurements={};
    const read=db=>db.prepare("SELECT count(*) n FROM source_members WHERE source_id='total'").get().n;
    const write=db=>db.prepare('UPDATE download_options SET revision=revision+1').run().changes;
    function time(name,sample){
      const values=[[],[]];
      for(let i=0;i<55;i++){
        for(const index of (i%2?[1,0]:[0,1])){
          const start=performance.now();
          sample(stores[index]);
          if(i>=5)values[index].push(performance.now()-start);
        }
      }
      measurements[name]=values.map(row=>{
        row.sort((a,b)=>a-b);
        return {medianMs:Number(row[24].toFixed(3)),p95Ms:Number(row[47].toFixed(3))};
      });
    }
    time('read',({lib})=>assert.equal(lib.read(read),4));
    const owner=Symbol('one request');
    try{
      time('readSeries',({lib})=>assert.equal(lib.read(read,owner),4));
    }finally{for(const {lib} of stores)lib.releaseReader?.(owner);}
    time('write',({lib})=>assert.equal(lib.write(write),1));
    stores[0].lib.read(a=>stores[1].lib.read(b=>{
      stores[0].db=a;stores[1].db=b;
      time('catalog',({runtime,lib,db})=>assert.equal(runtime.verifyIdentity(db,lib.libraryId),runtime.CURRENT_SCHEMA));
    }));
    console.log(JSON.stringify({from,to:current.CURRENT_SCHEMA,samples:50,measurements}));
  }finally{for(const {lib} of stores)lib.close();}
}

// Leave room for SQLite's journal suffix even under a nested COPY trial.
const temp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-up-'));
const disposers=[];
try{
  const old=await loadBaseline(path.join(temp.path,'prior'));
  if(transferWorker){
    await prepare(path.join(temp.path,'transfer'),old);
    assert.fail('worker returned before interruption');
  }
  if(native){
    const {nativeCandidate}=await import('./native-index-fixture.mjs');
    candidate=await nativeCandidate({after:fn=>disposers.push(fn)});
    current=candidate.library;
  }else{
    candidate=trialModule?await trialModule.projectionUpgrade():null;
    current=candidate?.api??product;
  }
  const latest=native?{...candidate,Client:old.Client}:{library:current,Client:old.Client,downloads:{createDownloads:candidate?.api.createDownloads??createDownloads},
    session:{createSessionService:candidate?.api.make??createSessionService}};
  const timing=process.argv.includes('--timing');
  if(timing)compareIdle(old,temp);
  for(const scenario of faults?matrix.cases:timing?[]:large?['upgrade','restore']:['upgrade','replacement','invalid','restore',...(trial?['interrupted']:[])]){
    const restore=scenario==='restore';
    const start=performance.now();
    const stopped=faults?matrix.interruptedVolume(temp.path,old,evidence,prefix,native,recent):null;
    const root=stopped?.root??path.join(temp.path,scenario);
    const prior=stopped?.prior??await prepare(root,old);
    if(stopped)command.operationId=prior.operationId;
    const ready=performance.now();
    const snapshot=await upgrade(root,prior,scenario,old),digest=sha(snapshot);
    const upgraded=performance.now();
    assert.throws(()=>old.library.openLibrary({root,expectedId:prior.expectedId}),/formal library/);
    if(restore)rollback(root,snapshot);
    if(faults)await matrix.rejectPartial(root,snapshot,prior,native?candidate.recovery:undefined);
    const restored=performance.now();
    const results=await resume(root,prior,restore?old:latest,scenario);
    if(faults)results.detached=await matrix.verifyDetached(root,prior,candidate,historyTables,old.recovery);
    assert.equal(sha(snapshot),digest);
    console.log(JSON.stringify({from,to:current.CURRENT_SCHEMA,works:prior.state.works.length,scenario,
      ...(trial&&{history:prior.state.read_steps.length,observed:210}),
      ...(faults&&{inflight:true,plans:prior.state.plans.backup_runs.length,
        transferWal:prior.transferWal,migrationWal:prior.migrationWal}),prepareMs:Math.round(ready-start),
      upgradeMs:Math.round(upgraded-ready),rollbackMs:Math.round(restored-upgraded),
      resumeMs:Math.round(performance.now()-restored),...results}));
  }
}finally{
  try{for(const dispose of disposers)dispose();}finally{temp.remove();}
}
