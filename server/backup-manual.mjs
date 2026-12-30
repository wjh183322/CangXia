// Interactive reads stay interactive. A plan may observe an authorized
// source at its original start, but cannot adopt a pre-existing cursor.
import {baselineForRead} from './backup-baseline.mjs';
import {recordPage} from './backup-observations.mjs';

function eligible(db,stepId){
  return db.prepare(`SELECT p.id planId,p.uid,p.library_id libraryId,p.authorization,
      a.source_id sourceId,a.generation,s.anchor_run,s.mode,x.origin
    FROM backup_plans p CROSS JOIN read_steps s ON s.id=?
    JOIN read_batches b ON b.id=s.batch_id AND b.uid=p.uid
    JOIN source_read_runs r ON r.job_id=s.id AND r.source_id=s.source_id AND r.uid=p.uid
    JOIN backup_sources a ON a.plan_id=p.id AND a.source_id=s.source_id AND a.allowed=1
    JOIN backup_source_windows w ON w.plan_id=a.plan_id AND w.source_id=a.source_id
      AND w.generation=a.generation AND w.plan_after=p.activated_after
    JOIN backup_control_import i ON i.library_id=p.library_id AND i.uid=p.uid AND i.complete=1
    JOIN source_account u ON u.uid=p.uid AND length(u.profile_id)>0
    LEFT JOIN backup_steps x ON x.plan_id=p.id AND x.step_id=s.id
    WHERE p.enabled=1 AND p.recovery_required=0 AND s.superseded=0 AND r.generation>w.activated_after
      AND (x.step_id IS NULL OR (x.authorization=p.authorization AND x.generation=a.generation))
      AND NOT EXISTS(SELECT 1 FROM backup_read_owners o WHERE o.batch_id=b.id)
      AND ((s.source_id='total' AND p.scope IN ('total','all','selected')) OR
        (s.source_id LIKE 'folder:%' AND p.scope<>'total' AND EXISTS(
          SELECT 1 FROM read_sources f WHERE f.source_id=s.source_id AND f.uid=u.uid AND f.added=1 AND f.missing=0)))
      AND NOT EXISTS(SELECT 1 FROM read_steps sibling JOIN source_read_runs older ON older.job_id=sibling.id
        WHERE sibling.batch_id=b.id AND older.generation<=w.activated_after)`).all(stepId);
}

export function beginManualEvidence(db,step){
  if(!['quick','full','sample'].includes(step.mode) ||
     (step.source_id!=='total' && !step.source_id.startsWith('folder:')) ||
     !db.prepare('SELECT 1 FROM backup_plans WHERE enabled=1 LIMIT 1').get())return;
  for(const scope of eligible(db,step.id)){
    if(scope.origin)continue;
    const origin=scope.mode==='sample'?'sample':'manual';
    if(origin==='manual' && (scope.anchor_run || scope.sourceId!=='total')){
      let baseline;
      try{baseline=baselineForRead(db,scope,{first:true});}
      catch(error){
        // A damaged baseline cannot authorize transfers. The ordinary
        // interactive command keeps its normal verification rules.
        if(error.code==='BACKUP_EVIDENCE_UNVERIFIED')continue;
        throw error;
      }
      if(baseline.anchorRun!==scope.anchor_run)continue;
      if(baseline.permission==='first-folder'){
        const changed=db.prepare(`UPDATE backup_sources SET first_step=? WHERE plan_id=? AND source_id=?
          AND generation=? AND first_step IS NULL`).run(step.id,scope.planId,scope.sourceId,scope.generation);
        if(changed.changes!==1)continue;
      }
    }
    db.prepare('INSERT INTO backup_steps VALUES(?,?,?,?,?,?)')
      .run(scope.planId,step.id,scope.sourceId,scope.generation,scope.authorization,origin);
  }
}

export function recordManualEvidence(db,event){
  if(!db.prepare('SELECT 1 FROM backup_plans WHERE enabled=1 LIMIT 1').get())return;
  for(const scope of eligible(db,event.stepId)){
    if(scope.origin==='manual'||scope.origin==='sample')recordPage(db,scope.planId,event);
  }
}
