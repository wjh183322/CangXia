// Stateless timer transitions. The owning service supplies the clock,
// writer lease and authorization checks. No interval or I/O is started
// when the library opens. No client-provided execution flags are used.
import {randomUUID} from 'node:crypto';
import {isUuid} from './library.mjs';
import {includeAddedFolders} from './backup-settings.mjs';
import {dailyClock} from './backup-clock.mjs';
import {stopOwnedRun} from './backup-control-actions.mjs';
import {trackingStatus} from './backup-results.mjs';
import {failure} from './service-error.mjs';

function planFor(db,key){
  return db.prepare(`SELECT p.* FROM backup_plans p
    JOIN library_identity l ON l.library_id=p.library_id JOIN source_account a ON a.uid=p.uid
    JOIN backup_control_import i ON i.uid=p.uid AND i.library_id=p.library_id AND i.complete=1
    WHERE p.id=? AND p.library_id=? AND p.uid=? AND length(a.profile_id)>0
      AND p.revision=? AND p.authorization=? AND p.enabled=1 AND p.recovery_required=0`)
    .get(key.planId,key.libraryId,key.uid,key.revision,key.authorization);
}

function configure(db,key){
  const plan=planFor(db,key);
  if(!plan)return {state:'stale'};
  const next=dailyClock(key.zone,key.time).after(key.now);
  db.prepare(`UPDATE backup_plans SET revision=revision+1,timezone=?,local_time=?,next_at=?,next_local=?
    WHERE id=?`).run(key.zone,key.time,next.at,next.local,plan.id);
  return {state:'configured',revision:plan.revision+1,next};
}

function allowed(db,plan){
  return db.prepare(`SELECT s.source_id,s.generation FROM backup_sources s
    WHERE s.plan_id=? AND s.allowed=1 AND (
      (s.source_id='total' AND ? IN ('all','total','selected')) OR
      (?<>'total' AND s.source_id LIKE 'folder:%' AND EXISTS(
        SELECT 1 FROM read_sources WHERE source_id=s.source_id AND uid=? AND added=1 AND missing=0)))
    ORDER BY s.source_id<>'total',s.rowid`).all(plan.id,plan.scope,plan.scope,plan.uid);
}

// Only pending rows in the original snapshot can move. A completed or
// excluded row stays terminal, even after another eligibility change.
function partition(db,plan,id,settle){
  const live=new Map(allowed(db,plan).map(r=>[r.source_id,r.generation]));
  const rows=db.prepare(`SELECT x.source_id,x.generation,p.state FROM backup_run_sources x
    JOIN backup_source_progress p USING(run_id,source_id)
    WHERE x.run_id=? AND p.state IN ('assigned','waiting') ORDER BY x.ordinal`).all(id);
  const conflict=db.prepare(`SELECT 1 FROM source_read_runs r
    LEFT JOIN read_steps s ON s.id=r.job_id LEFT JOIN backup_read_owners o ON o.batch_id=s.batch_id
    WHERE r.source_id=? AND r.active=1 AND o.run_id IS NOT ?`);
  const save=db.prepare('UPDATE backup_source_progress SET state=? WHERE run_id=? AND source_id=?');
  const sources=[],waiting=[];
  for(const {source_id:key,generation,state} of rows){
    let next;
    if(live.get(key)!==generation)next='excluded';
    else if(conflict.get(key,id) || (settle && (state==='waiting'||settle(db,id,key,generation)!==true))){
      next='waiting';
      waiting.push(key);
    }else if(settle)next='complete';
    else{
      next='assigned';
      sources.push(key);
    }
    if(state!==next)save.run(next,id,key);
  }
  return {sources,waiting};
}

function take(db,plan,key,run,fresh){
  const {sources,waiting}=partition(db,plan,run.id);
  // A restart can occur after reading all folders, even between the last
  // page and the first block. Keep that round alive for the original handoff.
  const handoff=!fresh && !!plan.automatic && !sources.length && !waiting.length &&
    !!db.prepare("SELECT 1 FROM backup_source_progress WHERE run_id=? AND state='complete' LIMIT 1").get(run.id);
  const state=sources.length||handoff?'claimed':waiting.length?'waiting':'complete';
  const changedOwner=run.boot!==key.boot;
  const generation=run.generation+Number(!fresh && (changedOwner||sources.length>0));
  if(changedOwner||state!==run.state||generation!==run.generation)
    db.prepare('UPDATE backup_runs SET boot=?,generation=?,state=? WHERE id=?')
      .run(key.boot,generation,state,run.id);
  return {state:sources.length||handoff?(fresh?'claimed':'resumed'):waiting.length?'checkpoint':'scope',
    id:run.id,boot:key.boot,generation,sources,waiting,...(handoff&&{handoff:true})};
}

function inspectClaim(db,key,exclusive){
  const plan=planFor(db,key);
  if(!plan)return {state:'stale'};
  let due;
  try{
    due=dailyClock(plan.timezone,plan.local_time).due({at:plan.next_at,local:plan.next_local},key.now);
  }catch(e){
    if(e instanceof RangeError)return {state:'clock'};
    throw e;
  }
  const prior=db.prepare(`SELECT * FROM backup_runs WHERE plan_id=?
    AND state NOT IN ('complete','stopped','cancelled','failed','tracking') ORDER BY rowid LIMIT 1`).get(plan.id);
  if(prior){
    // A time-only edit changes the next slot, not an existing execution.
    if(prior.authorization!==plan.authorization||['review','paused'].includes(prior.state))
      return {state:'review'};
    if(prior.boot===key.boot && prior.state==='claimed')return {state:'active'};
    if(prior.boot!==key.boot && exclusive(db,prior.boot)!==true)return {state:'needs-owner-check'};
  }else if(!due)return {state:'early'};
  if(db.prepare("SELECT 1 FROM backup_runs WHERE state='claimed' AND plan_id<>?").get(plan.id))
    return {state:'busy'};
  if(db.prepare(`SELECT 1 FROM read_batches b LEFT JOIN backup_read_owners o ON o.batch_id=b.id
      WHERE b.status='running' AND (o.run_id IS NULL OR o.run_id<>?)`).get(prior?.id??''))
    return {state:'manual'};
  return {plan,prior,due};
}

function claim(db,key,exclusive){
  const check=inspectClaim(db,key,exclusive);
  if(check.state)return check;
  const {plan,prior,due}=check;
  if(prior)return take(db,plan,key,prior,false);
  const last=db.prepare(`SELECT max(c.claimed_at) at FROM backup_timer_claims c
    JOIN backup_runs r ON r.id=c.run_id WHERE r.plan_id=?`).get(plan.id);
  if(last.at!==null && key.now<last.at)return {state:'early'};
  if(plan.scope==='all'||plan.scope==='folders')includeAddedFolders(db,plan.uid);
  const sources=allowed(db,plan);
  if(!sources.length)return {state:'scope'};
  db.prepare('UPDATE backup_plans SET next_at=?,next_local=? WHERE id=?').run(due.next.at,due.next.local,plan.id);
  const duplicate=db.prepare("SELECT 1 FROM backup_runs WHERE plan_id=? AND trigger='timer' AND logical_time=?");
  if(duplicate.get(plan.id,due.slot.local))return {state:'duplicate'};
  const id=randomUUID();
  db.prepare(`INSERT INTO backup_runs(id,plan_id,trigger,logical_time,configuration,authorization,boot,generation,state)
    VALUES(?,?,'timer',?,?,?,?,1,'claimed')`).run(id,plan.id,due.slot.local,plan.revision,plan.authorization,key.boot);
  db.prepare('INSERT INTO backup_timer_claims VALUES(?,?,?,?,?)')
    .run(id,plan.timezone,due.slot.at,key.now,due.coalesced);
  const snapshot=db.prepare('INSERT INTO backup_run_sources VALUES(?,?,?,?,?)');
  const progress=db.prepare("INSERT INTO backup_source_progress VALUES(?,?,'waiting')");
  sources.forEach((s,index)=>{
    snapshot.run(id,plan.id,s.source_id,s.generation,index);
    progress.run(id,s.source_id);
  });
  const claim=take(db,plan,key,{id,boot:key.boot,generation:1,state:'claimed'},true);
  return {...claim,local:due.slot.local,coalesced:due.coalesced};
}

// A claimed folder is not complete just because the worker returned.
// Only its own committed, unsuperseded read may settle it. Archive progress
// is independent from the source release.
function releasedSource(db,runId,sourceId,generation){
  return !!db.prepare(`SELECT 1 FROM backup_runs r
    JOIN backup_read_owners o ON o.run_id=r.id
    JOIN read_batches b ON b.id=o.batch_id AND b.status='complete'
    JOIN read_steps s ON s.batch_id=o.batch_id
    JOIN backup_steps x ON x.plan_id=r.plan_id AND x.step_id=s.id
    JOIN backup_releases a ON a.plan_id=r.plan_id AND a.step_id=s.id
    WHERE r.id=? AND x.source_id=? AND x.generation=? AND x.authorization=r.authorization
      AND x.origin='scheduled' AND s.source_id=x.source_id AND s.superseded=0
      AND s.status='complete' AND s.outcome=a.outcome
      AND (r.release_limit IS NULL OR a.seq<=r.release_limit) LIMIT 1`).get(runId,sourceId,generation);
}

function finish(db,claim,state,settle){
  const plan=db.prepare(`SELECT p.* FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id
    JOIN library_identity l ON l.library_id=p.library_id
    JOIN source_account a ON a.uid=p.uid AND length(a.profile_id)>0
    WHERE r.id=? AND r.boot=? AND r.generation=? AND r.state='claimed'
    AND p.enabled=1 AND p.recovery_required=0 AND p.authorization=r.authorization`)
    .get(claim.id,claim.boot,claim.generation);
  if(!plan)return false;
  if(state==='stopped'){
    stopOwnedRun(db,plan.id,claim.id);
    return true;
  }
  if(state==='complete'){
    const frozen=db.prepare('SELECT items FROM backup_scope_sets WHERE run_id=?').get(claim.id);
    if(frozen?.items){
      const blocks=Math.ceil(frozen.items/64);
      const row=db.prepare(`SELECT count(*) n,max(ordinal) last FROM backup_blocks
        WHERE run_id=? AND json_extract(receipt,'$.receipt.state')='staged'`).get(claim.id);
      if(row.n!==blocks || row.last!==blocks-1)return false;
    }
    if(partition(db,plan,claim.id,settle).waiting.length)state='waiting';
    else if(frozen?.items){
      const status=trackingStatus(db,claim.id);
      if(status.unsubmitted)return false;
      if(status.pending||status.owned)state='tracking';
    }
  }
  db.prepare('UPDATE backup_runs SET state=? WHERE id=?').run(state,claim.id);
  return true;
}

export function createBackupTimer({library,bootId,now,authorized,exclusive,sourceComplete=releasedSource}){
  if(!isUuid(bootId)||[now,authorized,exclusive,sourceComplete].some(fn=>typeof fn!=='function'))
    throw TypeError('Missing schedule authority');
  function transition(action,input,apply){
    return library.write(db=>{
      if(!db.isTransaction)throw Error('Expected schedule transaction');
      if(authorized(db,action,input)!==true)return {state:'blocked'};
      const result=apply(db);
      if(authorized(db,action,input)!==true)
        throw failure(409,'BACKUP_AUTHORITY_CHANGED','定时备份授权已变化，请重新核对。');
      return result;
    });
  }
  return {
    configure(input){
      return transition('configure',input,db=>configure(db,{...input,now:now()}));
    },
    // A read snapshot can only postpone a claim. Never reuse its plan,
    // clock or ownership checks to start work in a later transaction.
    waitsForReader(db,input){
      if(!db.prepare("SELECT 1 FROM read_batches WHERE status='running'").get())return false;
      return inspectClaim(db,{...input,boot:bootId,now:now()},exclusive).state==='manual';
    },
    claim(input){
      return transition('claim',input,db=>claim(db,{...input,boot:bootId,now:now()},exclusive));
    },
    resumeTracking(input){
      return transition('track',input,db=>{
        const plan=planFor(db,input);
        if(!plan?.automatic)return {state:'stale'};
        const run=db.prepare(`SELECT id,boot,generation FROM backup_runs
          WHERE id=? AND plan_id=? AND authorization=? AND state='tracking'`)
          .get(input.runId,plan.id,plan.authorization);
        if(!run)return {state:'stale'};
        if(run.boot===bootId)return {state:'tracking',...run};
        if(exclusive(db,run.boot)!==true)return {state:'needs-owner-check'};
        db.prepare('UPDATE backup_runs SET boot=?,generation=generation+1 WHERE id=?').run(bootId,run.id);
        return {state:'tracking',id:run.id,boot:bootId,generation:run.generation+1};
      });
    },
    finish(ticket,state){
      if(ticket.boot!==bootId)return false;
      if(!['complete','stopped','failed','review'].includes(state))throw Error('unexpected result');
      return transition('finish',ticket,db=>finish(db,ticket,state,sourceComplete))===true;
    }
  };
}
