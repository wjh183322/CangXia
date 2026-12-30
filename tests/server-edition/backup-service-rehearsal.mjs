// The actual service is driven by one synthetic clock and disposable queue.
// Each wake is explicit; the fake scheduler does not use a timer or network.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as turn,setTimeout as delay} from 'node:timers/promises';
import {albums} from './album-budget-fixture.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import {createBackupTimer} from '../../server/backup-timer.mjs';
import {createSessionService} from '../../server/session.mjs';
import {createBackupService} from '../../server/backup-service.mjs';
import {prepareBackupControls} from '../../server/backup-controls.mjs';
import {parseSourcePage} from '../../server/source-parser.mjs';

let now=Date.parse('2026-12-01T02:59:00Z'),active,reads=0,opens=0;
const checkLogin=process.argv.includes('--login');
let blocked=checkLogin;
const source={
  account:()=>active,
  async recoverForRead(session){
    assert.equal(session.uid,'42');
    assert.equal(session.read(db=>db.prepare('SELECT uid FROM source_account').get().uid),'42');
    opens++;
    if(blocked)return null;
    const current=active={uid:'42',authEpoch:randomUUID()};
    session.signal.addEventListener('abort',()=>{if(active===current)active=null;},{once:true});
    return current;
  },
  async readSourcePage({source,cursor}){
    reads++;
    return parseSourcePage({source,inputCursor:cursor,status:200,observedAt:'2026-12-01T03:00:00Z',
      text:JSON.stringify({aweme_list:[{aweme_id:'700',item_title:'fixture',
        images:[{url_list:['https://p3.douyinpic.com/700-0']}]}],cursor:'0',has_more:false})});
  }
};
const f=albums({sizes:[1],factory:options=>createDownloads({...options,source})});
const {library}=f;
const scope={planId:randomUUID(),uid:'42',libraryId:library.libraryId,revision:1,authorization:1};
const count=table=>library.read(db=>db.prepare('SELECT count(*) n FROM '+table).get().n);
let task,closed=false,service;
const schedule=(fn,ms)=>{
  assert.equal(task,undefined,'only one pending wake');
  const item=task={fn,ms};
  return ()=>{if(task===item)task=undefined;};
};
const next=async()=>{
  assert.ok(task,'expected pending wake');
  const pending=task;
  task=undefined;
  now+=pending.ms;
  pending.fn();
  for(let i=0;i<500&&!task;i++)await delay(10);
  assert.ok(task,'service failed to rearm');
  return service.status().state;
};
const wait=async state=>{
  for(let i=0;i<300;i++){
    const result=await next();
    if(result===state)return;
    if(result==='reading'||result==='idle')await delay(20);
    if(['review','closed','login'].includes(result))throw Error('unexpected service state '+result);
  }
  assert.fail('did not reach '+state);
};
try{
  service=createBackupService({library,source,downloads:f.d,now:()=>now,readDelay:0,schedule,
    ownsWorker:()=>!closed&&f.d.store.ownsWorker()});
  assert.equal((await service.start()).state,'idle');
  assert.equal(service.progress(),null);
  service.wake({action:'identity'});
  assert.equal(task,undefined);
  assert.equal(task,undefined);
  assert.equal(opens,0);
  await prepareBackupControls({library,scope,guard:()=>true,signal:new AbortController().signal});
  library.write(db=>{
    db.exec("INSERT INTO read_sources VALUES('folder:77','42','new','{}',1,0)");
    db.prepare("INSERT INTO backup_plans VALUES(?,?,'42',1,1,1,1,0,0,'folders','UTC','03:00',NULL,NULL)")
      .run(scope.planId,scope.libraryId);
    db.prepare("INSERT INTO backup_sources VALUES(?,'folder:77',1,1,NULL)").run(scope.planId);
  });
  const configure=createBackupTimer({library,now:()=>now,bootId:randomUUID(),authorized:()=>true,exclusive:()=>true});
  scope.revision=configure.configure({...scope,zone:'UTC',time:'03:00'}).revision;
  service.wake();
  const immediate=task;
  for(let i=0;i<100;i++)service.wake();
  assert.equal(task,immediate);
  assert.equal(await next(),'early');
  const expired=task.fn;
  service.wake();
  const scheduled=task;
  assert.equal(scheduled.ms,0);
  expired();
  assert.equal(task,scheduled);
  assert.equal(await next(),'early');
  const scheduledProgress=service.progress();
  assert.equal(scheduledProgress.phase,'idle');
  scheduledProgress.phase='tampered';
  assert.equal(service.progress().phase,'idle');
  assert.equal(task.ms,60000);
  assert.equal(opens,0);
  if(checkLogin){
    for(let i=0;i<3;i++)assert.equal(await next(),'login');
    assert.equal(service.progress().phase,'waiting');
    assert.equal(service.progress().reason,'login');
    assert.equal(opens,1);
    service.wake({action:'identity'});
    assert.equal(task.ms,0);
    assert.equal(await next(),'login');
    assert.equal(opens,1);
    assert.equal(reads,0);
    blocked=false;
    library.write(db=>db.exec("UPDATE source_account SET profile_id='reverified'"));
    service.wake({action:'identity'});
    assert.equal(task.ms,0);
  }
  await wait('complete');
  const completed=service.progress();
  assert.equal(completed.phase,'complete');
  assert.ok(completed.revision>scheduledProgress.revision);
  assert.equal(completed.sources,1);
  assert.equal(completed.finished,1);
  assert.equal(completed.observed,1);
  assert.equal(completed.firstFolder,1);
  assert.equal(completed.queued,0);
  assert.doesNotMatch(JSON.stringify(completed),/profile|uid|planId|runId|http|token|identity/);
  assert.equal(count('backup_timer_claims'),1);
  assert.equal(count("backup_items WHERE state='verified'"),1);
  assert.equal(count('interactive_lease WHERE holder IS NOT NULL'),0);
  assert.equal(reads,1);
  assert.deepEqual(f.calls,['700-0']);
  const sessions=createSessionService({library,source,backupProgress:service.progress});
  const who={accountId:'fixture',deviceId:'desktop'};
  const grant=sessions.acquire(who,{deviceId:who.deviceId,instanceId:randomUUID(),operationId:randomUUID()});
  try{
    const state=payload=>sessions.query(who,grant,{kind:'state',payload});
    assert.equal(state({}).backupProgress,undefined);
    assert.deepEqual(state({backupProgress:1}).backupProgress,completed);
  }finally{
    sessions.release(who,grant,randomUUID());
    await sessions.close();
  }
  f.verify('700');
  now=Date.parse('2026-12-05T04:00:00Z');
  await wait('complete');
  assert.equal(count('backup_timer_claims'),2);
  assert.equal(service.progress().firstFolder,0);
  assert.equal(service.progress().observed,1);
  assert.ok(service.progress().revision>completed.revision);
  assert.equal(count('backup_timer_claims WHERE coalesced=3'),1);
  assert.equal(count('backup_latest'),1);
  assert.deepEqual(f.calls,['700-0']);
  assert.equal(reads,2);
  const late=task.fn;
  await service.close();
  closed=true;
  assert.equal(service.progress(),null);
  late();
  await turn();
  assert.equal(task,undefined);
  assert.equal(active,null);
  assert.equal(count("backup_runs WHERE state='complete'"),2);
  assert.equal(reads,2);
  console.log(JSON.stringify({opens,reads,downloads:f.calls.length,missed:3,noPlanIdle:true,closed:true}));
}finally{await service?.close();await f.close();}
