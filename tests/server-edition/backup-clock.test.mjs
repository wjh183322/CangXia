// Synthetic calendar and detached SQLite only. No timers or network.
import assert from 'node:assert/strict';
import test from 'node:test';
import {dailyClock} from '../../server/backup-clock.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openLibrary} from '../../server/library.mjs';
import {beginControlImport,importControlPage} from '../../server/backup-controls.mjs';
import {createBackupTimer} from '../../server/backup-timer.mjs';
import {claimTime,finishClaim} from './backup-timer-shadow.mjs';
import {fixture} from './backup-fixture.mjs';

const utc=text=>Date.parse(text+'Z');
const slot=(day,minute,at)=>({local:day+'T'+minute,at:utc(at)});

test('calendar is independent of the host zone and strict about invalid input',()=>{
  const local=dailyClock('Asia/Shanghai','03:00');
  assert.deepEqual(local.after(utc('2026-11-30T18:59:59')),slot('2026-12-01','03:00','2026-11-30T19:00'));
  assert.deepEqual(local.after(utc('2026-11-30T19:00')),slot('2026-12-02','03:00','2026-12-01T19:00'));
  assert.deepEqual(dailyClock('Asia/Kathmandu','05:45').after(utc('2026-11-30T23:00')),
    slot('2026-12-01','05:45','2026-12-01T00:00'));
  for(const zone of [null,undefined,'','missing/zone','+08:00','-04:00'])
    assert.throws(()=>dailyClock(zone,'03:00'),RangeError);
  for(const time of ['7:30','24:00','00:60','01:00:00','03:1','03:00Z',null])
    assert.throws(()=>dailyClock('UTC',time),RangeError);
  for(const now of [null,NaN,Infinity,0,-1,0.1,Number.MAX_SAFE_INTEGER])
    assert.throws(()=>local.after(now),RangeError);
});

test('a repeated civil time is one slot and saving during the overlap cannot repeat it',()=>{
  const clock=dailyClock('America/New_York','01:30');
  const first=slot('2026-11-01','01:30','2026-11-01T05:30');
  const tomorrow=slot('2026-11-02','01:30','2026-11-02T06:30');
  assert.deepEqual(clock.after(utc('2026-11-01T04:10')),first);
  assert.deepEqual(clock.after(utc('2026-11-01T06:15')),tomorrow);
  assert.deepEqual(clock.due(first,utc('2026-11-01T06:30')),{slot:first,next:tomorrow,coalesced:0});
  assert.equal(clock.due(tomorrow,utc('2026-11-01T05:29')),null);
});

test('clock gaps deliver once at the first valid minute, including half-hour changes and an omitted date',()=>{
  for(const [zone,minute,day,before,actual] of [
    ['America/New_York','02:30','2026-03-08','2026-03-08T05:00','2026-03-08T07:00'],
    ['Australia/Lord_Howe','02:15','2026-10-04','2026-10-03T14:00','2026-10-03T15:30'],
    ['Pacific/Apia','09:00','2011-12-30','2011-12-29T21:00','2011-12-30T10:00']
  ]){
    const clock=dailyClock(zone,minute),missing=slot(day,minute,actual);
    assert.deepEqual(clock.after(utc(before)),missing);
    assert.equal(clock.due(missing,missing.at-1),null);
    const claim=clock.due(missing,missing.at);
    assert.deepEqual(claim.slot,missing);
    assert.equal(claim.coalesced,0);
    assert.ok(claim.next.at>missing.at);
  }
});

test('a multi-day outage across DST coalesces only due dates, and a stale cursor never silently moves',()=>{
  const clock=dailyClock('America/New_York','06:00');
  const first=clock.after(utc('2026-03-06T10:00'));
  assert.deepEqual(clock.due(first,utc('2026-03-10T09:59:59')),{
    slot:slot('2026-03-09','06:00','2026-03-09T10:00'),
    next:slot('2026-03-10','06:00','2026-03-10T10:00'),coalesced:3});
  assert.throws(()=>clock.due({...first,at:first.at+60000},first.at),RangeError);
  assert.throws(()=>clock.due({...first,local:'2026-02-30T06:00'},first.at),RangeError);
  assert.throws(()=>dailyClock('UTC','07:00').due(first,first.at),RangeError);
});

test('a timer only wakes the current configuration, merges overdue slots and cannot claim twice',async t=>{
  const f=await fixture(t);
  const start=utc('2026-12-01T02:59'),due=utc('2026-12-04T03:00');
  const first=f.configure(start);
  assert.equal(first.next.at,utc('2026-12-01T03:00'));
  assert.equal(f.claim(start).state,'early');
  f.peer.exec('BEGIN IMMEDIATE');
  try{assert.equal(f.claim(due).state,'busy');}finally{f.peer.exec('ROLLBACK');}
  const active=f.claim(due);
  assert.equal(active.state,'claimed');
  assert.equal(active.coalesced,3);
  assert.equal(active.local,'2026-12-04T03:00');
  assert.equal(claimTime(f.peer,{...f.identity,now:due}).state,'active');
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_run_sources').get().n,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_timer_claims').get().n,1);
  assert.equal(finishClaim(f.db,active,'complete'),true);
  assert.equal(f.claim(start).state,'early');
  const old=f.identity.revision;
  f.configure(due-120000,'03:00');
  assert.equal(f.claim(due,{revision:old}).state,'stale');
  assert.equal(f.claim(due).state,'duplicate');
  f.configure(due,'02:00');
  assert.equal(f.claim(due).state,'early');
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_runs').get().n,1);
});

test('a failed reservation rolls back the whole slot, and only a fenced restart resumes its original ID',async t=>{
  const f=await fixture(t),now=utc('2026-12-01T03:00');
  f.configure(now-1000);
  f.db.exec("CREATE TEMP TRIGGER fail_scope BEFORE INSERT ON backup_run_sources WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT,'fixture stop'); END");
  assert.throws(()=>f.claim(now),/fixture stop/);
  f.reopen();
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_runs').get().n,0);
  assert.equal(f.db.prepare('SELECT next_at FROM backup_plans').get().next_at,now);
  const first=f.claim(now);
  f.reopen();
  assert.equal(f.claim(now).state,'needs-owner-check');
  const recovered=f.claim(now,{exclusive:true});
  assert.equal(recovered.state,'resumed');
  assert.equal(recovered.id,first.id);
  assert.equal(recovered.generation,2);
  assert.equal(finishClaim(f.peer,first,'complete'),false);
  assert.equal(finishClaim(f.db,recovered,'stopped'),true);
  assert.equal(f.claim(now).state,'early');
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_runs').get().n,1);
});

test('recovery, login loss, invalid clock data and competing manual work block automatic claims',async t=>{
  const f=await fixture(t),now=utc('2026-12-01T03:00');
  f.configure(now-1000);
  for(const bad of [{ready:false},{libraryId:randomUUID()},{authorization:2},{uid:'other'},{now:NaN}]){
    assert.notEqual(f.claim(now,bad).state,'claimed');
  }
  for(const sql of [
    'UPDATE backup_plans SET recovery_required=1',
    'UPDATE backup_plans SET enabled=0',
    "UPDATE backup_plans SET timezone='missing/zone'",
    'UPDATE backup_plans SET next_at=next_at+1',
    'UPDATE source_account SET profile_id=NULL',
    "INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES('manual','42','a','desktop',1,'running','today')"
  ]){
    f.db.exec(sql);
    assert.notEqual(f.claim(now).state,'claimed',sql);
    if(sql.startsWith('INSERT'))f.db.exec("UPDATE read_batches SET status='paused'");
    f.db.exec("UPDATE backup_plans SET recovery_required=0,enabled=1,timezone='UTC',next_at="+now+";UPDATE source_account SET profile_id='fixture'");
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_runs').get().n,0);
  f.db.exec("UPDATE backup_sources SET allowed=0 WHERE source_id='folder:77'");
  const run=f.claim(now);
  assert.equal(run.state,'claimed');
  f.db.exec("UPDATE backup_plans SET recovery_required=1");
  assert.equal(finishClaim(f.peer,run,'complete'),false);
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_run_sources').get().n,1);
});

function reserve(db,source,key='manual-step'){
  db.prepare(`INSERT INTO source_read_runs(job_id,job_epoch,auth_epoch,uid,source_id,active,cursor)
    VALUES(?,1,'a','42',?,1,'resume-here')`).run(key,source);
}
const counts=db=>db.prepare('SELECT count(*) n FROM backup_runs').get().n;
const stateFor=(db,run)=>db.prepare('SELECT state FROM backup_runs WHERE id=?').get(run.id).state;
const free=(db,key='manual-step')=>db.prepare('UPDATE source_read_runs SET active=0 WHERE job_id=?').run(key);
const runAt=utc('2026-12-01T03:00');

test('a manual checkpoint delays only its own source and no timer takes its cursor',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  reserve(f.db,'folder:77');
  const first=f.claim(runAt);
  assert.equal(first.state,'claimed');
  assert.deepEqual(first.sources,['total']);
  assert.deepEqual(first.waiting,['folder:77']);
  assert.equal(finishClaim(f.db,first,'complete'),true);
  assert.equal(stateFor(f.db,first),'waiting');
  assert.throws(()=>f.db.prepare("INSERT OR REPLACE INTO backup_source_progress VALUES(?,'total','waiting')")
    .run(first.id),/duplicate source progress/);
  assert.equal(f.claim(runAt+3000).state,'checkpoint');
  assert.equal(f.db.prepare('SELECT cursor FROM source_read_runs').get().cursor,'resume-here');
  f.reopen();
  assert.equal(f.claim(runAt).state,'needs-owner-check');
  assert.equal(f.claim(runAt,{exclusive:true}).state,'checkpoint');
  free(f.db);
  const resumed=f.claim(runAt+60000);
  assert.equal(resumed.id,first.id);
  assert.deepEqual(resumed.sources,['folder:77']);
  assert.deepEqual(resumed.waiting,[]);
  assert.equal(finishClaim(f.db,first,'complete'),false);
  assert.equal(finishClaim(f.db,resumed,'complete'),true);
  assert.equal(stateFor(f.db,resumed),'complete');
  assert.equal(counts(f.db),1);
  assert.equal(f.claim(runAt+60001).state,'early');
});

test('waiting sources retain their original scope through expansion, removal and a time-only edit',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  reserve(f.db,'folder:77');
  reserve(f.db,'total','another');
  const first=f.claim(runAt);
  assert.equal(first.state,'checkpoint');
  assert.deepEqual(first.sources,[]);
  assert.deepEqual(first.waiting,['total','folder:77']);
  const stale=f.identity.revision;
  f.configure(runAt+1,'04:30');
  assert.equal(f.claim(runAt+2,{revision:stale}).state,'stale');
  f.db.exec(`UPDATE backup_sources SET allowed=0 WHERE source_id='folder:77';
    INSERT INTO read_sources VALUES('folder:88','42','new','{}',1,0);
    INSERT INTO backup_sources VALUES('p','folder:88',1,1,NULL);`);
  free(f.db,'another');
  const part=f.claim(runAt+3);
  assert.equal(part.id,first.id);
  assert.deepEqual(part.sources,['total']);
  assert.deepEqual(part.waiting,[]);
  assert.equal(finishClaim(f.db,part,'complete'),true);
  assert.equal(stateFor(f.db,first),'complete');
  const next=f.claim(utc('2026-12-01T04:30'));
  assert.deepEqual(next.sources,['total','folder:88']);
  assert.notEqual(next.id,first.id);
});

test('changing the next time cannot strand a running claim, while revocation blocks late publication',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  const first=f.claim(runAt);
  f.configure(runAt+1,'05:00');
  assert.equal(finishClaim(f.db,first,'complete'),true);
  const later=f.claim(utc('2026-12-01T05:00'));
  f.db.exec('UPDATE backup_plans SET authorization=authorization+1');
  assert.equal(finishClaim(f.db,later,'complete'),false);
  assert.equal(f.claim(runAt+2).state,'stale');
});

test('a late checkpoint cannot be marked complete and a manual review does not restart on a new day',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  const claim=f.claim(runAt);
  reserve(f.db,'total');
  assert.equal(finishClaim(f.db,claim,'complete'),true);
  assert.equal(stateFor(f.db,claim),'waiting');
  free(f.db);
  const retry=f.claim(runAt);
  assert.deepEqual(retry.sources,['total']);
  assert.equal(finishClaim(f.db,retry,'review'),true);
  assert.equal(f.claim(runAt+5*86400000).state,'review');
  assert.equal(counts(f.db),1);
});

test('a second plan cannot claim another reading slot in the same library',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  f.db.exec(`INSERT INTO backup_plans SELECT 'other',library_id,uid,revision,authorization,
      enabled,automatic,recovery_required,activated_after,scope,timezone,local_time,next_at,next_local
      FROM backup_plans WHERE id='p';
    INSERT INTO backup_sources VALUES('other','total',1,1,NULL);`);
  const first=f.claim(runAt);
  assert.equal(first.state,'claimed');
  assert.equal(f.claim(runAt,{planId:'other'}).state,'busy');
  assert.equal(finishClaim(f.db,first,'stopped'),true);
  assert.equal(f.claim(runAt,{planId:'other'}).state,'claimed');
});

test('multi-day clock rollback cannot open slots already bypassed during a prior catch-up',async t=>{
  const f=await fixture(t);
  f.configure(runAt-1);
  const latest=f.claim(runAt+5*86400000);
  assert.equal(latest.coalesced,5);
  assert.equal(finishClaim(f.db,latest,'complete'),true);
  f.configure(runAt-1);
  assert.equal(f.claim(runAt+2*86400000).state,'early');
  assert.equal(counts(f.db),1);
});

// Use the service's actual transaction owner, not the detached test writer.
test('runtime clock ignores caller-supplied readiness, time and takeover flags and preserves an unproven source',async t=>{
  const {library,plan,create,clock,advance}=runtime(t);
  const first=create();
  const configured=first.configure({...plan,zone:'UTC',time:'03:00',now:clock()+86400000});
  assert.equal(configured.state,'configured');
  plan.revision=configured.revision;
  assert.equal(first.claim({...plan,now:configured.next.at}).state,'early');
  advance();
  assert.equal(create({authorized:()=>false}).claim({...plan,ready:true}).state,'blocked');
  const ticket=first.claim(plan);
  assert.equal(ticket.state,'claimed');
  const second=create();
  assert.equal(second.claim({...plan,exclusive:true,boot:ticket.boot}).state,'needs-owner-check');
  assert.equal(second.finish(ticket,'complete'),false);
  const owner=create({exclusive:(_db,boot)=>boot===ticket.boot});
  const resumed=owner.claim(plan);
  assert.equal(resumed.state,'resumed');
  assert.equal(resumed.id,ticket.id);
  assert.equal(first.finish(ticket,'complete'),false);
  assert.equal(owner.finish(resumed,'complete'),true);
  const rows=()=>library.read(db=>db.prepare('SELECT source_id,state FROM backup_source_progress ORDER BY source_id').all());
  assert.deepEqual(rows().map(r=>r.state),['waiting','complete']);
  const proof=create({exclusive:()=>true,sourceComplete:()=>true});
  const remaining=proof.claim(plan);
  assert.deepEqual(remaining.sources,['folder:77']);
  assert.equal(proof.finish(remaining,'complete'),true);
  assert.deepEqual(rows().map(r=>r.state),['complete','complete']);
  assert.equal(proof.claim(plan).state,'early');
});
test('late execution authority loss rolls back a configured slot, the entire claim and its completion',t=>{
  const {library,plan,create,advance}=runtime(t);
  const bootId=randomUUID();
  let count=0;
  const alternating=create({bootId,authorized:()=>++count%2===1,sourceComplete:()=>true});
  const lost={code:'BACKUP_AUTHORITY_CHANGED'};
  const config={...plan,zone:'UTC',time:'03:00'};
  assert.throws(()=>alternating.configure(config),lost);
  const owner=create({bootId,sourceComplete:()=>true});
  plan.revision=owner.configure(config).revision;
  assert.equal(plan.revision,2);
  advance();
  assert.throws(()=>alternating.claim(plan),lost);
  assert.equal(library.read(db=>db.prepare('SELECT count(*) n FROM backup_timer_claims').get().n),0);
  const ticket=owner.claim(plan);
  assert.equal(ticket.state,'claimed');
  assert.throws(()=>alternating.finish(ticket,'complete'),lost);
  assert.equal(library.read(db=>db.prepare("SELECT count(*) n FROM backup_source_progress WHERE state='assigned'").get().n),2);
  assert.equal(owner.finish(ticket,'complete'),true);
});

function runtime(t){
  const dir=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-timer-live-'));
  const library=openLibrary({root:dir.path,mode:'init'});
  t.after(()=>{library.close();dir.remove();});
  const plan={libraryId:library.libraryId,uid:'42',planId:'demo',revision:1,authorization:1};
  library.write(db=>{
    db.exec(`INSERT INTO source_account VALUES(1,'42','fixture','verified');
      INSERT INTO read_sources VALUES('folder:77','42','folder','{}',1,0)`);
    beginControlImport(db,plan);
    assert.ok(importControlPage(db,plan).complete);
    db.prepare(`INSERT INTO backup_plans VALUES('demo',?,'42',1,1,1,1,0,0,'all','UTC','03:00',NULL,NULL)`).run(plan.libraryId);
    db.exec("INSERT INTO backup_sources VALUES('demo','total',1,1,NULL),('demo','folder:77',1,1,NULL)");
  });
  let now=utc('2026-12-01T02:59');
  const clock=()=>now;
  const create=(options={})=>createBackupTimer({library,bootId:randomUUID(),now:clock,
    authorized:()=>true,exclusive:()=>false,sourceComplete:(_db,_run,source)=>source==='total',...options});
  return {library,plan,create,clock,advance:()=>{now+=60000;}};
}

test('without a committed source page, a worker returning complete keeps each slot waiting',t=>{
  const {library,plan,create,advance}=runtime(t);
  const timer=create({sourceComplete:undefined});
  plan.revision=timer.configure({...plan,zone:'UTC',time:'03:00'}).revision;
  advance();
  const ticket=timer.claim(plan);
  assert.equal(timer.finish(ticket,'complete'),true);
  assert.equal(library.read(db=>db.prepare('SELECT state FROM backup_runs').get().state),'waiting');
  assert.equal(library.read(db=>db.prepare("SELECT count(*) n FROM backup_source_progress WHERE state='complete'").get().n),0);
  const resumed=timer.claim(plan);
  assert.equal(resumed.id,ticket.id);
  assert.deepEqual(resumed.sources,['total','folder:77']);
  assert.equal(timer.finish(ticket,'complete'),false);
  assert.equal(timer.finish(resumed,'stopped'),true);
});
