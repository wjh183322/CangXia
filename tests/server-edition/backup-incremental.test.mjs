// These tests use the real page, receipt and anchor writers on a detached
// copy. Calls to the source are local responses and never start downloads.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fixture} from './backup-fixture.mjs';
import {removedSightings,backupRunSources,backupRuns} from '../../server/backup-history.mjs';
import {releaseProof} from '../../server/backup-baseline.mjs';
import {recordPage as replayPage} from '../../server/backup-observations.mjs';
import {baselineForRead,recordPage} from './backup-observations-shadow.mjs';
import {freezeRound,released} from './backup-release-shadow.mjs';
import {finishClaim} from './backup-timer-shadow.mjs';
import {previewEvidence} from './read-evidence-shadow.mjs';
import {createReadJobs} from '../../server/read-jobs.mjs';
import {parseSourcePage} from '../../server/source-parser.mjs';
import {orderedMemberships,removeMembership,sourceKey} from '../../server/memberships.mjs';

const now=Date.parse('2026-12-01T03:00Z'),day=86400000;
const total={kind:'total',id:'__all__'},folder={kind:'collection',id:'77'};
const ids=(count,from=0)=>Array.from({length:count},(_,i)=>String(9223372036854775808n+BigInt(i+from)));

async function setup(t){
  const f=await fixture(t);
  f.configure(now-1);
  const account={uid:'42',authEpoch:randomUUID()},calls=[];
  const workScope=sourceId=>({...f.identity,sourceId,generation:1,after:0});
  let items=[],hook;
  const source={account:()=>account,async readSourcePage({source,cursor,count,signal}){
    signal.throwIfAborted();
    calls.push([source.id,cursor]);
    const offset=Number(cursor);
    hook?.(offset);
    const page=items.slice(offset,offset+count),end=offset+page.length;
    return parseSourcePage({source,inputCursor:cursor,status:200,observedAt:'2026-12-01T03:00:00Z',
      text:JSON.stringify({aweme_list:page.map(id=>({aweme_id:id,item_title:'work-'+id})),
        has_more:end<items.length,cursor:String(end)})});
  }};
  const write=fn=>{
    f.db.exec('BEGIN IMMEDIATE');
    try{const result=fn(f.db);f.db.exec('COMMIT');return result;}
    finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');}
  };
  async function run(ref,list,{mode='full',claim,confirm,first=false,beforePage}={}){
    items=list;hook=beforePage;
    const key=sourceKey(ref);
    const owner=claim?{bootId:claim.boot,generation:claim.generation}:{bootId:f.identity.boot,generation:1};
    const base=claim&&baselineForRead(f.db,workScope(key),{first});
    const jobs=createReadJobs({
      source,readDelay:0,
      ownsBatch(db,batch){
        const row=db.prepare('SELECT run_id FROM backup_read_owners WHERE batch_id=?').get(batch);
        return claim?row?.run_id===claim.id:!row;
      },
      scheduledScope:claim?(db,input)=>{
        if(input.sourceId!==key || input.uid!==account.uid || input.anchorRun!==base.anchorRun)return null;
        const row=db.prepare(`SELECT 1 FROM backup_runs r JOIN backup_source_progress p ON p.run_id=r.id
          WHERE r.id=? AND r.boot=? AND r.generation=? AND r.state='claimed' AND p.source_id=? AND p.state='assigned'`)
          .get(claim.id,claim.boot,claim.generation,key);
        return row?base.permission:null;
      }:undefined,
      onReadEvidence:(db,event)=>recordPage(db,'p',event)
    });
    const jobId=write(db=>{
      if(confirm)return jobs.control(db,{payload:{action:'confirm',jobId:confirm}},owner).jobId;
      const {jobId}=jobs.start(db,{payload:{source:ref,mode:claim?'quick':mode}},owner);
      const step=db.prepare('SELECT id FROM read_steps WHERE batch_id=?').get(jobId);
      if(claim)db.prepare('INSERT INTO backup_read_owners VALUES(?,?)').run(jobId,claim.id);
      if(base?.permission==='first-folder')
        db.prepare("UPDATE backup_sources SET first_step=? WHERE plan_id='p' AND source_id=?").run(step.id,key);
      const origin=claim?'scheduled':mode==='sample'?'sample':'manual';
      db.prepare("INSERT INTO backup_steps VALUES('p',?,?,1,1,?)").run(step.id,key,origin);
      return jobId;
    });
    jobs.wake({read:fn=>fn(f.db),write,signal:new AbortController().signal},owner,jobId);
    for(let i=0;i<400&&jobs.working(jobId);i++)await delay(10);
    assert.equal(jobs.working(jobId),false);
    return f.db.prepare('SELECT * FROM read_steps WHERE batch_id=?').get(jobId);
  }
  const candidates=claim=>{
    const row=f.db.prepare('SELECT work_id FROM backup_observations JOIN backup_work_ids USING(identity) WHERE seq=?');
    return released(f.db,claim.id).map(seq=>row.get(seq).work_id);
  };
  const check=step=>previewEvidence(f.db,step.id,workScope(step.source_id));
  const freeze=claim=>write(db=>freezeRound(db,claim.id));
  return {f,run,check,candidates,freeze,calls,workScope};
}

for(const sample of [false,true]){
  test('same 50 eligible works across formal, trial and empty-folder history, sample='+sample,async t=>{
    const {f,run,check,freeze,candidates}=await setup(t);
    const known=ids(150,100),fresh=ids(50),all=[...fresh,...known];
    await run(total,known);
    await run(folder,[]);
    if(sample){
      const trial=await run(total,all,{mode:'sample'});
      assert.equal(check(trial).state,'sample');
      assert.equal(f.db.prepare('SELECT count(*) n FROM backup_releases WHERE step_id=?').get(trial.id).n,0);
      f.reopen();
    }
    const manual=await run(total,all,{mode:'quick'});
    assert.equal(manual.outcome,'matched');
    assert.deepEqual(check(manual).candidates,fresh);
    assert.equal(f.db.prepare('SELECT count(*) n FROM backup_observations WHERE step_id=?').get(manual.id).n,120);
    const claim=f.claim(now);
    const nightly=await run(total,all,{claim});
    assert.deepEqual(check(nightly).candidates,[]);
    const first=await run(folder,fresh.slice(0,5),{claim});
    assert.deepEqual(check(first).candidates,fresh.slice(0,5));
    freeze(claim);
    const rows=candidates(claim);
    assert.equal(rows.length,55);
    assert.deepEqual([...new Set(rows)],fresh);
    assert.deepEqual(orderedMemberships(f.db,total).map(row=>row.workId),all);
  });
}

test('a late manual confirmation stays outside an earlier freeze and cannot be fabricated by the timer',async t=>{
  const {f,run,check,freeze,candidates}=await setup(t);
  const known=ids(90,100),fresh=ids(1),smaller=[...fresh,...known.slice(0,17)];
  await run(total,known);
  await run(folder,[]);
  const held=await run(total,smaller);
  assert.equal(held.status,'review');
  assert.equal(check(held).state,'pending');
  const first=f.claim(now);
  assert.deepEqual(first.waiting,['total']);
  await assert.rejects(run(total,smaller,{claim:first,confirm:held.batch_id}),{code:'READ_CONFLICT'});
  assert.equal(f.db.prepare('SELECT status FROM read_steps WHERE id=?').get(held.id).status,'review');
  await run(folder,[],{claim:first});
  freeze(first);
  assert.deepEqual(candidates(first),[]);
  const accepted=await run(total,smaller,{confirm:held.batch_id});
  assert.equal(accepted.id,held.id);
  assert.deepEqual(check(accepted).candidates,fresh);
  freeze(first);
  assert.deepEqual(candidates(first),[]);
  assert.equal(finishClaim(f.db,first,'complete'),true);
  const resume=f.claim(now+1);
  assert.equal(resume.id,first.id);
  assert.equal(finishClaim(f.db,resume,'complete'),true);
  const next=f.claim(now+day);
  freeze(next);
  assert.deepEqual(candidates(next),fresh);
});

test('a genuine return or manual restoration cannot become a new candidate through a trial',async t=>{
  const {f,run,check,freeze,candidates}=await setup(t);
  const known=ids(80,100),[fresh,returned,restored]=ids(3);
  await run(total,[returned,restored,...known]);
  await run(total,known);
  removeMembership(f.db,{source:total,workId:restored,expectedVersion:0});
  const items=[fresh,returned,restored,...known];
  await run(total,items,{mode:'sample'});
  const claim=f.claim(now),step=await run(total,items,{claim});
  freeze(claim);
  assert.deepEqual(check(step).candidates,[fresh]);
  assert.deepEqual(candidates(claim),[fresh]);
});

test('a trial before a newer baseline cannot silently authorize an uncertain return',async t=>{
  const {f,run,check,freeze,candidates}=await setup(t);
  const known=ids(90,100),[uncertain]=ids(1);
  await run(total,known);
  await run(total,[uncertain,...known],{mode:'sample'});
  await run(total,known);
  const claim=f.claim(now);
  const step=await run(total,[uncertain,...known],{claim});
  freeze(claim);
  assert.deepEqual(check(step).review,[uncertain]);
  assert.deepEqual(candidates(claim),[]);
  assert.equal(f.db.prepare(`SELECT kind FROM backup_observations o JOIN backup_work_ids w USING(identity)
    WHERE o.step_id=? AND w.work_id=?`).get(step.id,uncertain).kind,'review');
});

test('replayed scheduled pages see changes and rollbacks on the same connection',async t=>{
  const {f,run}=await setup(t),claim=f.claim(now);
  const step=await run(folder,ids(31),{claim,first:true});
  assert.equal(step.status,'complete');
  const db=f.db;
  const pages=db.prepare('SELECT operation_id FROM source_page_operations WHERE job_id=? AND abandoned=0').all(step.id);
  assert.equal(pages.length,2);
  const replay=id=>replayPage(db,'p',{phase:'page',stepId:step.id,sourceId:step.source_id,
    batchId:step.batch_id,mode:step.mode,operationId:id});
  const [a,b]=pages.map(row=>row.operation_id);
  const rejected={code:'BACKUP_EVIDENCE_UNVERIFIED'};
  db.exec('BEGIN IMMEDIATE');
  try{
    replay(a);
    assert.throws(()=>replay(randomUUID()),rejected);
    for(const sql of [
      "UPDATE backup_plans SET enabled=0 WHERE id='p'",
      "UPDATE backup_runs SET generation=generation+1",
      "UPDATE source_page_operations SET abandoned=1 WHERE operation_id=?"
    ]){
      db.exec('SAVEPOINT change');
      assert.equal(db.prepare(sql).run(...sql.includes('?')?[a]:[]).changes,1);
      assert.throws(()=>replay(a),rejected);
      if(sql.includes('?'))replay(b);
      db.exec('ROLLBACK TO change; RELEASE change');
      replay(a);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM backup_observations WHERE step_id=?').get(step.id).n,31);
  }finally{db.exec('ROLLBACK');}
});

test('a repeated ID removed between pages retains one later sighting without authorizing the earlier row',async t=>{
  const {f,run,freeze,candidates}=await setup(t);
  const claim=f.claim(now);
  const batch=ids(30),id=batch[0];
  const step=await run(folder,[...batch,id,id],{claim,first:true,beforePage:offset=>{
    if(offset===30)removeMembership(f.db,{source:folder,workId:id,expectedVersion:0});
  }});
  assert.equal(step.status,'complete');
  freeze(claim);
  assert.deepEqual(candidates(claim),batch.slice(1));
  assert.equal(f.db.prepare('SELECT count(*) n FROM membership_restorations').get().n,0);
  const rows=f.db.prepare('SELECT * FROM backup_removed_sightings').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].removal_version,1);
  assert.equal(f.db.prepare('SELECT input_cursor FROM source_page_operations WHERE operation_id=?')
    .get(rows[0].page_id).input_cursor,'30');
  assert.equal(f.db.prepare('SELECT count(*) n FROM backup_observations WHERE step_id=?').get(step.id).n,30);
});

test('missing or damaged prior evidence never reclassifies an old folder as a first read',async t=>{
  const {f,run,calls,workScope}=await setup(t);
  const step=await run(folder,ids(65));
  const scope=workScope('folder:77');
  assert.equal(baselineForRead(f.db,scope).anchorRun,step.id);
  const claim=f.claim(now),before=calls.length;
  for(const sql of [
    "DELETE FROM read_anchors WHERE position=2",
    "DELETE FROM backup_baselines",
    "UPDATE read_steps SET status='failed'",
    "UPDATE source_page_operations SET ordered_refs='[]'",
    "UPDATE read_sources SET missing=1",
    "UPDATE backup_sources SET allowed=0",
    "UPDATE backup_plans SET recovery_required=1"
  ]){
    f.db.exec('SAVEPOINT altered');
    try{
      f.db.exec(sql);
      assert.throws(()=>baselineForRead(f.db,scope,{first:true}),{code:'BACKUP_EVIDENCE_UNVERIFIED'});
      await assert.rejects(run(folder,[],{claim,first:true}),{code:'BACKUP_EVIDENCE_UNVERIFIED'});
      assert.equal(calls.length,before);
    }finally{f.db.exec('ROLLBACK TO altered; RELEASE altered');}
  }
});

test('a release seals the same ordered suffix before and after archive publication, without later history walks',async t=>{
  const {f,run,workScope}=await setup(t);
  const original=ids(180,50);
  const first=await run(total,original);
  const latest=await run(total,[...ids(4),...original],{mode:'quick'});
  assert.equal(latest.outcome,'matched');
  const scope=workScope('total');
  const published=releaseProof(f.db,'p',latest.id);
  assert.equal(baselineForRead(f.db,scope).anchorRun,latest.id);
  f.db.exec('SAVEPOINT pending');
  f.db.prepare("UPDATE read_steps SET status='finalizing' WHERE id=?").run(latest.id);
  f.db.prepare("DELETE FROM read_anchors WHERE run_id=?").run(latest.id);
  assert.deepEqual(releaseProof(f.db,'p',latest.id),published);
  f.db.exec('ROLLBACK TO pending;RELEASE pending');
  f.db.exec('SAVEPOINT older');
  f.db.prepare("UPDATE read_anchors SET position=position+91 WHERE run_id=?").run(first.id);
  assert.equal(baselineForRead(f.db,scope).anchorRun,latest.id);
  f.db.exec('ROLLBACK TO older; RELEASE older');
  for(const change of [
    "UPDATE read_anchors SET position=999 WHERE run_id=? AND position=150",
    "UPDATE source_read_items SET observed=999 WHERE job_id=? AND observed=2",
    "UPDATE source_page_operations SET digest=printf('%064d',1) WHERE job_id=?",
    "UPDATE source_page_operations SET input_cursor='broken' WHERE job_id=? AND input_cursor='0'"
  ]){
    f.db.exec('SAVEPOINT corrupt');
    try{
      assert.ok(f.db.prepare(change).run(latest.id).changes);
      assert.throws(()=>baselineForRead(f.db,scope),{code:'BACKUP_EVIDENCE_UNVERIFIED'});
    }finally{f.db.exec('ROLLBACK TO corrupt;RELEASE corrupt');}
  }
});

test('history keeps committed removals by round and source without undoing a later user decision',async t=>{
  const {f,run,freeze}=await setup(t),list=ids(6);
  const show=(input={})=>removedSightings(f.db,f.identity.libraryId,{planId:'p',...input});
  for(const source of [total,folder]){
    await run(source,list);
    removeMembership(f.db,{source,workId:list[0],expectedVersion:0});
  }
  const first=f.claim(now);
  for(const source of [total,folder])await run(source,list,{claim:first});
  freeze(first);
  assert.equal(finishClaim(f.db,first,'complete'),true);
  const next=f.claim(now+day);
  for(const source of [total,folder])await run(source,list,{claim:next});
  freeze(next);
  assert.equal(finishClaim(f.db,next,'complete'),true);
  f.reopen();
  const before=f.db.prepare('SELECT total_changes() n').get().n;
  const runs=backupRuns(f.db,f.identity.libraryId,{planId:'p'});
  assert.equal(runs.total,2);
  assert.deepEqual(runs.items.map(row=>row.runId),[next.id,first.id]);
  assert.equal(runs.items[0].sightings,2);
  assert.equal(runs.items[0].removedWorks,1);
  const sources=backupRunSources(f.db,f.identity.libraryId,{planId:'p',runId:next.id});
  assert.deepEqual(sources.items.map(row=>row.sourceId),['total','folder:77']);
  for(const row of sources.items){
    assert.equal(row.sightings,1);
    assert.equal(row.readStatus,'complete');
    assert.equal(row.observed,list.length); // removals were seen, not restored
  }
  const history=show();
  assert.equal(history.total,2);
  assert.equal(history.works,1);
  assert.equal(history.occurrences,4);
  for(const item of history.items){
    assert.equal(item.rounds,2);
    assert.equal(item.workId,list[0]);
    assert.equal(item.runId,next.id);
    assert.equal(item.currentState,'removed');
    assert.equal(item.removalVersion,1);
  }
  assert.equal(show({runId:first.id}).occurrences,2);
  assert.equal(show({sourceId:'total'}).total,1);
  assert.equal(show({page:2}).items.length,0);
  assert.throws(()=>show({page:0}),{code:'BACKUP_HISTORY_INVALID'});
  assert.throws(()=>show({runId:'wrong'}),{code:'BACKUP_HISTORY_UNKNOWN'});
  assert.throws(()=>show({planId:'wrong'}),{code:'BACKUP_HISTORY_UNKNOWN'});
  assert.throws(()=>show({sourceId:'author:1'}),{code:'BACKUP_HISTORY_INVALID'});
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,before);
  await run(total,list);
  const original=show({runId:first.id,sourceId:'total'}).items[0];
  assert.equal(original.currentState,'restored');
  assert.equal(original.removalVersion,1);
  assert.equal(show({sourceId:'folder:77'}).items[0].currentState,'removed');
  assert.equal(show().occurrences,4);
  f.db.exec("UPDATE backup_plans SET enabled=0,authorization=authorization+1");
  assert.equal(show().total,2);
  assert.throws(()=>removedSightings(f.db,randomUUID(),{planId:'p'}),{code:'BACKUP_HISTORY_UNKNOWN'});
  f.db.exec('SAVEPOINT switched');
  try{
    f.db.exec("UPDATE source_account SET uid='49'");
    assert.throws(()=>show(),{code:'BACKUP_HISTORY_UNKNOWN'});
  }finally{f.db.exec('ROLLBACK TO switched; RELEASE switched');}
  f.db.prepare('UPDATE backup_work_ids SET live=0 WHERE work_id=?').run(list[0]);
  assert.equal(show({sourceId:'total'}).items[0].currentState,'retired');
  assert.equal(show({sourceId:'folder:77'}).items[0].currentRemovalVersion,null);
});
