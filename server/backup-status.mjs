// Build a small, credential-free workspace snapshot from committed rows.
// The workspace watch only reads this memory; no extra polling timer.
import {publicBackupProgress} from '../shared/backup-progress.mjs';

function phaseOf(state,run,organizing,queuePaused){
  switch(state){
    case 'login':case 'verification':return ['waiting',state];
    case 'limited':return ['waiting','rate-limit'];
    case 'manual':case 'checkpoint':case 'waiting':return ['waiting','manual'];
    case 'scope':return ['waiting','source'];
    case 'unauthorized':return ['waiting','authorization'];
    case 'clock':return ['review','clock'];
    case 'busy':case 'needs-owner-check':return ['waiting','conflict'];
    case 'paused':return ['paused',queuePaused?'queue':'source'];
    case 'partial':case 'failed':return ['failed','source'];
    case 'review':return ['review','source'];
    case 'reading':return [organizing?'finalizing':'reading'];
    case 'verifying':return ['verifying'];
    case 'staged':case 'frozen':case 'recorded':return ['admitting'];
    case 'scanning':case 'tracking':return ['tracking'];
    case 'complete':case 'stopped':return [state];
    default:
      if(run==='claimed')return ['verifying'];
      if(run==='waiting')return ['waiting','manual'];
      if(run==='cancelled')return ['stopped'];
      return [run??'idle'];
  }
}

function snapshot(db,libraryId,state,runId){
  const plan=db.prepare(`SELECT p.id,p.revision,p.authorization,p.recovery_required,d.paused FROM backup_plans p
    CROSS JOIN download_options d
    JOIN source_account a ON a.uid=p.uid JOIN library_identity l ON l.library_id=p.library_id
    WHERE p.enabled=1 AND p.library_id=?`).get(libraryId);
  if(!plan)return;
  const run=runId?
    db.prepare('SELECT id,state FROM backup_runs WHERE plan_id=? AND authorization=? AND id=?').get(plan.id,plan.authorization,runId):
    db.prepare('SELECT id,state FROM backup_runs WHERE plan_id=? AND authorization=? ORDER BY rowid DESC LIMIT 1').get(plan.id,plan.authorization);
  if(runId&&!run)return;
  const counts={sources:0,finished:0,observed:0,firstFolder:0,queued:0,linked:0,review:0,removed:0,skipped:0};
  let organizing=false;
  if(run){
    const {id}=run;
    Object.assign(counts,db.prepare(`SELECT count(*) sources,count(*) FILTER(WHERE state='complete') finished
      FROM backup_source_progress WHERE run_id=?`).get(id));
    // The seal carries the distinct observed count. Only an unfinished
    // step needs an index count, never a scan of earlier page payloads.
    const steps=db.prepare(`SELECT s.status,
        coalesce(a.observed,(SELECT count(*) FROM backup_observations z
          WHERE z.plan_id=b.plan_id AND z.step_id=b.step_id)) n,
        x.first_step=s.id initial
      FROM backup_read_owners o JOIN read_steps s ON s.batch_id=o.batch_id
      JOIN backup_steps b ON b.plan_id=? AND b.step_id=s.id
      JOIN backup_sources x ON x.plan_id=b.plan_id AND x.source_id=b.source_id AND x.generation=b.generation
      LEFT JOIN backup_releases a ON a.plan_id=b.plan_id AND a.step_id=b.step_id
      WHERE o.run_id=?`);
    for(const row of steps.iterate(plan.id,id)){
      counts.observed+=row.n;
      if(row.initial)counts.firstFolder+=row.n;
      if(row.status==='finalizing')organizing=true;
    }
    counts.removed=db.prepare('SELECT count(*) n FROM backup_removed_sightings WHERE run_id=?').get(id).n;
    Object.assign(counts,db.prepare(`SELECT
      count(*) FILTER(WHERE state IN ('queued','repairing')) queued,
      count(*) FILTER(WHERE state='link') linked,
      count(*) FILTER(WHERE state='review') review,
      count(*) FILTER(WHERE state='excluded') skipped
      FROM backup_items WHERE run_id=?`).get(id));
  }
  const [phase,reason]=plan.recovery_required?['review','recovery']:phaseOf(state,run?.state,organizing,plan.paused);
  return {key:[plan.id,plan.revision,run?.id],body:{phase,reason,...counts}};
}

export function createScheduleProgress(library,clock=()=>performance.now()){
  let value=null,revision=0,until=0,prior,lastState,lastId;
  function clear(){
    value=null;
    prior=lastState=lastId=undefined;
    until=0;
  }
  function update(state,runId,owner){
    const now=clock();
    if(state===lastState && runId===lastId && now<until)return;
    // Scanning and tracking alternate as the queue advances. They share
    // the same displayed phase and the same bounded refresh cadence.
    if(runId===lastId && now<until && ['scanning','tracking'].includes(state) &&
       ['scanning','tracking'].includes(lastState))return;
    try{
      const item=library.read(db=>snapshot(db,library.libraryId,state,runId),owner);
      if(!item)return clear();
      const hash=JSON.stringify(item);
      if(hash!==prior){
        value=publicBackupProgress({version:1,revision:++revision,...item.body});
        prior=hash;
      }
      until=now+1000;
      lastState=state;
      lastId=runId;
    }catch{
      // A failed read of the display must not terminate or retry a run.
      clear();
    }
  }
  return {update,clear,current:()=>value&&{...value}};
}
