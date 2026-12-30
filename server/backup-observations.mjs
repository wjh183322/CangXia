// Called inside the existing source page transaction. Reading the same
// work through different folders preserves one observation per step.
import {randomUUID} from 'node:crypto';
import {singleRow} from './sqlite-statement.mjs';
import {releaseProof,requireEvidence} from './backup-baseline.mjs';

function sourceDecision(step,run,ref,prior,removed){
  if(step.origin==='sample')return 'sample';
  if(removed)return 'removed';
  if(ref.removalVersion>0)return 'restored';
  if(!step.automatic)return 'existing';
  if(step.first_step===step.step_id)return 'first';
  if(!step.anchor_run)return 'existing'; // an existing library being enrolled
  if(ref.anchored)return 'existing';
  if(prior.formal)return 'returned';
  if(prior.pending)return 'review';
  if(['front','fill'].includes(ref.difference))return ref.difference;
  if(ref.difference==='initial' && run.empty)return 'front';
  if(ref.difference==='returned' && prior.sampled){
    return run.seenBase?'fill':'front';
  }
  return 'review';
}

function accept(db,planId,event,step){
  const result=releaseProof(db,planId,event.stepId);
  const release=db.prepare(`INSERT INTO backup_releases(plan_id,step_id,outcome,observed,digest)
    VALUES(?,?,?,?,?)`).run(planId,event.stepId,event.outcome,result.count,result.digest);
  db.prepare(`INSERT INTO backup_baselines VALUES(?,?,?,?)
    ON CONFLICT(plan_id,source_id,generation) DO UPDATE SET release=excluded.release`)
    .run(planId,event.sourceId,step.generation,release.lastInsertRowid);
  // Evidence is now eligible, but the read owner must still be able to
  // finish local archive work and publish the order for the next read.
}

// Rebind the plan, step and owner on every call, including release and replay.
const observedStep=singleRow(`SELECT s.*,a.first_step,r.name,r.anchor_run,r.batch_id,r.mode,o.run_id,w.activated_after,p.automatic,b.owner_boot,b.owner_generation FROM backup_steps s
    JOIN backup_sources a USING(plan_id,source_id,generation) JOIN read_steps r ON r.id=s.step_id
    JOIN backup_plans p ON p.id=s.plan_id AND p.authorization=s.authorization
    JOIN backup_source_windows w ON w.plan_id=s.plan_id AND w.source_id=s.source_id
      AND w.generation=s.generation AND w.plan_after=p.activated_after
    JOIN library_identity l ON l.library_id=p.library_id
    JOIN source_account u ON u.uid=p.uid AND length(u.profile_id)>0
    JOIN read_batches b ON b.id=r.batch_id AND b.uid=u.uid
    JOIN source_read_runs reader ON reader.job_id=r.id AND reader.uid=b.uid AND reader.generation>w.activated_after
    LEFT JOIN backup_read_owners o ON o.batch_id=r.batch_id
    WHERE s.plan_id=? AND s.step_id=? AND a.allowed=1 AND p.enabled=1 AND p.recovery_required=0
      AND (s.source_id='total' OR EXISTS(SELECT 1 FROM read_sources f WHERE f.source_id=s.source_id
        AND f.uid=p.uid AND f.added=1 AND f.missing=0))`);
const assignedRun=singleRow(`SELECT 1 FROM backup_runs r JOIN backup_source_progress p ON p.run_id=r.id
      WHERE r.id=? AND r.plan_id=? AND r.authorization=? AND r.state='claimed'
        AND r.boot=? AND r.generation=? AND p.source_id=? AND p.state='assigned'`);
const pageReceipt=singleRow(`SELECT ordered_refs,result FROM source_page_operations
    WHERE operation_id=? AND job_id=? AND abandoned=0 AND result IS NOT NULL AND digest IS NOT NULL`);

export function recordPage(db,planId,event){
  const {stepId,sourceId,operationId}=event;
  requireEvidence(db.isTransaction);
  const step=observedStep(db,planId,stepId);
  requireEvidence(step && step.source_id===sourceId);
  requireEvidence(event.batchId===step.batch_id && event.mode===step.mode);
  if(step.origin==='scheduled'){
    requireEvidence(assignedRun(db,step.run_id,planId,step.authorization,step.owner_boot,step.owner_generation,sourceId));
  }else requireEvidence(!step.run_id);
  if(event.phase==='accepted')return accept(db,planId,event,step);
  requireEvidence(event.phase==='page');
  const op=pageReceipt(db,operationId,stepId);
  requireEvidence(op);
  const skipped=new Map((JSON.parse(op.result).removed??[]).map(r=>[r.workId,r]));
  const baselineGeneration=step.anchor_run ?
    db.prepare('SELECT generation FROM source_read_runs WHERE job_id=?').get(step.anchor_run)?.generation : 0;
  requireEvidence(Number.isSafeInteger(baselineGeneration));
  const sampleBoundary=Math.max(baselineGeneration,step.activated_after);
  const run={empty:!db.prepare('SELECT 1 FROM read_anchors WHERE run_id=? LIMIT 1').get(step.anchor_run),
    seenBase:false};
  if(step.anchor_run)run.seenBase=!!db.prepare(`SELECT 1 FROM backup_observations o
    WHERE o.plan_id=? AND o.step_id=? AND o.kind='existing' LIMIT 1`).get(planId,stepId);
  const item=db.prepare(`SELECT i.observed, w.identity, d.kind difference, coalesce(m.version,0) removalVersion,
    EXISTS(SELECT 1 FROM read_anchors a WHERE a.run_id=? AND a.work_id=i.work_id) anchored
    FROM source_read_items i LEFT JOIN backup_work_ids w ON w.work_id=i.work_id AND w.live=1
    LEFT JOIN read_differences d ON d.run_id=i.job_id AND d.work_id=i.work_id
    LEFT JOIN membership_removals m ON m.source_id=? AND m.work_id=i.work_id
    WHERE i.job_id=? AND i.work_id=?`);
  const seen=db.prepare('SELECT seq FROM backup_observations WHERE plan_id=? AND step_id=? AND identity=?');
  const earlier=db.prepare(`SELECT
      max(a.seq IS NOT NULL) AS formal,
      max(s.origin<>'sample' AND a.seq IS NULL) AS pending,
      max(s.origin='sample' AND s.authorization=? AND r.generation>? AND d.kind IN('front','fill','initial')) AS sampled
    FROM backup_observations o JOIN backup_steps s USING(plan_id,step_id)
    JOIN source_read_runs r ON r.job_id=o.step_id
    LEFT JOIN backup_releases a USING(plan_id,step_id)
    LEFT JOIN read_differences d ON d.run_id=o.step_id AND d.work_id=?
    WHERE o.identity=? AND o.plan_id=? AND s.source_id=? AND s.generation=? AND o.step_id<>?`);
  const insert=db.prepare(`INSERT INTO backup_observations(plan_id,step_id,operation_id,identity,position,kind,removal_version)
    VALUES(?,?,?,?,?,?,?)`);
  for(const {workId} of JSON.parse(op.ordered_refs)){
    const ref=item.get(step.anchor_run,sourceId,stepId,workId);
    requireEvidence(ref && ref.observed!==null);
    if(!ref.identity){
      ref.identity=randomUUID();
      db.prepare('INSERT INTO backup_work_ids VALUES(?,?,1)').run(ref.identity,workId);
    }
    const existing=seen.get(planId,stepId,ref.identity);
    const removed=skipped.get(workId);
    if(existing&&!removed)continue;
    const prior=step.anchor_run && !ref.anchored ?
      earlier.get(step.authorization,sampleBoundary,workId,ref.identity,planId,sourceId,step.generation,stepId):{};
    const kind=sourceDecision(step,run,ref,prior,removed);
    if(ref.anchored)run.seenBase=true;
    const seq=existing?.seq??insert.run(planId,stepId,operationId,ref.identity,ref.observed,kind,ref.removalVersion).lastInsertRowid;
    // A work may first appear on a visible page, then be removed before a
    // duplicate on a later page. Keep the original position and the later receipt.
    if(removed)db.prepare(`INSERT INTO backup_removed_sightings
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(
        SELECT 1 FROM backup_removed_sightings WHERE run_id=? AND source_id=? AND identity=?)`)
      .run(step.run_id,sourceId,ref.identity,seq,removed.observedAt,removed.title,removed.author,step.name,
        operationId,removed.removalVersion,step.run_id,sourceId,ref.identity);
  }
}
