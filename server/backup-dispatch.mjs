// One cooperative slice per call. A timer or a queue notification can ask
// for another slice; importing the module starts no work on its own.
import {setImmediate as yieldTurn,setTimeout as pause} from 'node:timers/promises';
import {createBackupHandoff} from './backup-handoff.mjs';
import {check,handoffContext} from './backup-scope.mjs';
import {isUuid} from './library.mjs';

const active=new Set(['queued','running','paused','pausing','cancelling','awaiting-registration']);

// Walk frozen positions instead of a mutable queue offset. At most 64
// work identities cross the JS boundary. There is no file I/O in this scan.
export function trackingPage(db,runId,start){
  check(Number.isSafeInteger(start) && start>=0 && Number.isSafeInteger(start+64));
  // One row per integer position. Stop at the first actionable item
  // while the caller still holds the same short read transaction.
  return db.prepare(`WITH page AS (
      SELECT f.position,o.identity FROM backup_scope_refs f
        CROSS JOIN backup_observations o ON o.seq=f.observation
      WHERE f.run_id=? AND f.position>=? AND f.position<? GROUP BY f.position ORDER BY f.position
    )
    SELECT p.position,i.block_ordinal ordinal,i.state,i.owns_transfer owned,w.work_id id,
      j.state job,coalesce(c.instance,i.instance_id) expected,
      json_extract(m.body,'$.instanceId') actual,json_extract(m.body,'$.cleanupPending') cleanup,
      v.revision, a.error IS NOT NULL archiveError,
      json_extract(l.body,'$.versions.files') checked
    FROM page p CROSS JOIN backup_items i ON i.run_id=? AND i.identity=p.identity
      CROSS JOIN backup_work_ids w ON w.identity=p.identity
      LEFT JOIN backup_repairs c ON c.run_id=i.run_id AND c.identity=i.identity
      LEFT JOIN download_jobs j ON j.id=w.work_id
      LEFT JOIN download_manifests m ON m.id=j.id
      LEFT JOIN download_work_versions v ON v.work_id=w.work_id
      LEFT JOIN archive_state a ON a.work_id=w.work_id
      LEFT JOIN backup_latest l ON l.run_id=i.run_id AND l.identity=i.identity
    WHERE i.state NOT IN ('verified','review','excluded') OR i.owns_transfer=1
    ORDER BY p.position`).iterate(runId,start,start+64,runId);
}

function actionFor(row,paused){
  if(row.state==='review'||row.state==='excluded'){
    if(!row.owned || !row.expected || row.expected!==row.actual)return;
    // Recheck a pre-upgrade exclusion whose original job is already clean.
    if(row.state==='excluded' && row.job==='cancelled' && !row.cleanup)return 'observe';
    if(row.checked===row.revision)return;
    if(row.job==='cancelled'&&!row.cleanup || row.job==='complete')return 'observe';
    return;
  }
  if(row.job && row.expected===row.actual && active.has(row.job))return;
  if(row.state==='repair')return paused?undefined:'repair';
  if(row.state==='register' && row.expected===row.actual && row.checked===row.revision)
    return row.archiveError?undefined:'register';
  return 'observe';
}

export function createBackupDispatcher({library,downloads,timer,ticket,authorized,signal,reserveWindow=()=>true}){
  const claim={id:ticket.id,boot:ticket.boot,generation:ticket.generation};
  let activeCall,observed,transferError,position=0,pass,idle;
  const blocked=new Map();
  function actor(db){
    signal.throwIfAborted();
    const a=authorized(db);
    check(a && isUuid(a.authEpoch));
    return a;
  }
  // The dispatcher serializes advances. An idle connection belongs only to
  // this slice; every guard still starts a new transaction and checks authority.
  const readOwner=Symbol();
  const handoff=createBackupHandoff({library,downloads,ticket:claim,authorized:actor,readOwner});
  function wake(){
    // Ordinary jobs are already durable. Do not await the entire old queue
    // and do not give this reader permission to cancel ordinary transfers.
    const running=downloads.run();
    // Consecutive blocks can wake the same long-running drain.
    if(running===observed)return;
    observed=running;
    void running.catch(error=>{transferError=error;});
  }
  function next(db){
    const context=handoffContext(db,claim,true);
    check(actor(db).uid===context.uid);
    const run=db.prepare(`SELECT r.state,f.items,d.paused,d.revision queue,v.revision catalogue
      FROM backup_runs r LEFT JOIN backup_scope_sets f ON f.run_id=r.id
      CROSS JOIN download_options d CROSS JOIN catalogue_version v WHERE r.id=?`).get(claim.id);
    if(run.state==='tracking'){
      check(run.items>0);
      const stamp=run.queue+':'+run.catalogue;
      if(idle && idle.stamp===stamp && performance.now()<idle.until)return {action:'idle'};
      idle=null;
      if(position===0)pass={stamp,acted:false};
      let busy=false;
      // Read through at most four already-settled pages in this snapshot.
      // Never skip a held, busy or actionable row. No cursor survives a turn.
      const began=performance.now();
      for(let start=position,windows=1;;windows++){
        signal.throwIfAborted();
        let occupied=false;
        const rows=trackingPage(db,claim.id,start);
        for(const row of rows){
          occupied=true;
          if(!run.paused && row.expected && row.expected===row.actual &&
             (row.job==='running'||row.job==='queued'))busy=true;
          const action=actionFor(row,run.paused);
          if(!action || blocked.get(row.id)===row.revision)continue;
          return {action,row,items:run.items};
        }
        const end=Math.min(run.items,start+64);
        if(occupied||end>=run.items||windows>=4||performance.now()-began>=4||!reserveWindow())
          return {action:'scan',end,stamp,items:run.items,busy};
        start=end;
      }
    }
    if(run.items===null){
      const pending=db.prepare(`SELECT state FROM backup_source_progress WHERE run_id=?
        AND state IN ('assigned','waiting') ORDER BY state LIMIT 1`).get(claim.id);
      return {action:pending?(pending.state==='assigned'?'reading':'checkpoint'):'freeze'};
    }
    const ordinal=db.prepare(`SELECT coalesce(max(ordinal)+1,0) n FROM backup_blocks
      WHERE run_id=? AND receipt IS NOT NULL`).get(claim.id).n;
    if(ordinal*64>=run.items)return {action:'finish'};
    return {action:run.paused?'paused':'stage',ordinal};
  }
  async function advance(){
    await yieldTurn(undefined,{signal});
    if(transferError)throw transferError;
    const started=performance.now();
    const task=library.read(next,readOwner);
    signal.throwIfAborted();
    switch(task.action){
      case 'reading':case 'checkpoint':case 'paused':case 'idle':return {state:task.action};
      case 'freeze':return {state:'frozen',...handoff.freeze()};
      case 'stage':{
        handoff.prepare(task.ordinal);
        signal.throwIfAborted();
        const result=handoff.stage(task.ordinal);
        const added=result.items.filter(row=>row.action==='queued').length;
        if(added)wake();
        return {state:result.state,ordinal:task.ordinal,added};
      }
      case 'finish':{
        check(timer.finish(claim,'complete'));
        const state=library.read(db=>db.prepare('SELECT state FROM backup_runs WHERE id=?').get(claim.id).state);
        return {state};
      }
      case 'scan':{
        position=task.end<task.items?task.end:0;
        if(position||pass.acted||task.stamp!==pass.stamp){
          // Unready pages can otherwise spin while the transfer queue is
          // advancing. Give active transfers time, never delay a ready result.
          if(task.busy){
            const remaining=30-(performance.now()-started);
            if(remaining>0){
              library.releaseReader?.(readOwner);
              await pause(remaining,undefined,{signal});
            }
          }
          return {state:'scanning'};
        }
        const summary=handoff.status();
        if(!summary.pending && !summary.unsubmitted && !summary.owned){
          check(handoff.finishTracking());
          return {state:'complete',summary};
        }
        idle={stamp:task.stamp,until:performance.now()+10000};
        return {state:'idle',summary};
      }
      default:{
        const {row,action}=task;
        let result=await handoff[action](row.ordinal,row.id,signal);
        if(result.action==='queued')wake();
        // A manually restored file may already be valid. Persist the new
        // outcome instead of dispatching the obsolete repair again.
        if(action==='repair' && ['verified','link','register','excluded'].includes(result.action))
          result=await handoff.observe(row.ordinal,row.id,signal);
        if(result.reason==='changed'||(result.action==='register' && action==='register') ||
           (row.state==='excluded' && row.job==='cancelled' && row.checked===row.revision && result.action==='excluded') ||
           (result.action==='review' && action==='repair'))
          blocked.set(row.id,row.revision);
        else blocked.delete(row.id);
        pass.acted=true;
        position=row.position+1;
        if(position>=task.items)position=0;
        return {state:'tracking',action:result.action};
      }
    }
  }
  return {advance(){
    activeCall??=advance().finally(()=>{
      activeCall=undefined;
      library.releaseReader?.(readOwner);
    });
    return activeCall;
  }};
}
