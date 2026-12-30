// Interactive control commands run inside the normal lease and command
// receipt transaction. They never call the ordinary queue's cancel action.
import {isUuid} from './library.mjs';
import {failure} from './service-error.mjs';
import {closeScheduledReads} from './read-jobs.mjs';

const conflict=()=>failure(409,'BACKUP_CONTROL_STALE','计划或轮次已变化，请刷新后重新选择。');
const invalid=()=>failure(400,'BACKUP_CONTROL_INVALID','请选择有效的计划和操作。');
const positive=value=>Number.isSafeInteger(value)&&value>0;
const mutable=new Set(['claimed','waiting','paused','review','tracking']);

// Only retire derived pending entries. Keep the original observations,
// scope references, receipt, source memberships and every accepted job.
export function stopOwnedRun(db,planId,runId){
  const run=db.prepare('SELECT state FROM backup_runs WHERE id=? AND plan_id=?').get(runId,planId);
  if(!db.isTransaction || !mutable.has(run?.state))throw conflict();
  db.prepare("UPDATE backup_runs SET state='stopped' WHERE id=?").run(runId);
  closeScheduledReads(db,planId,runId);
  db.prepare(`UPDATE backup_source_progress SET state='excluded'
    WHERE run_id=? AND state IN ('waiting','assigned')`).run(runId);
  const removed=db.prepare(`DELETE FROM backup_pending_refs WHERE plan_id=? AND observation IN (
    SELECT observation FROM backup_scope_refs WHERE run_id=?
    UNION ALL
    SELECT o.seq FROM backup_read_owners b JOIN read_steps s ON s.batch_id=b.batch_id
      JOIN backup_observations o ON o.step_id=s.id AND o.plan_id=?
      WHERE b.run_id=?)`).run(planId,runId,planId,runId).changes;
  return removed;
}

export function controlBackup(db,libraryId,input){
  const {action,planId,revision,authorization,runId,generation}=input;
  const stop=action==='stop-run';
  const keys=['action','planId','revision','authorization',...(stop?['runId','generation']:[])];
  if(!db.isTransaction || (!stop&&action!=='disable') || !isUuid(planId) || !positive(revision) ||
     !positive(authorization) || Object.keys(input).some(k=>!keys.includes(k)) ||
     (stop&&(!isUuid(runId)||!positive(generation))))throw invalid();
  const plan=db.prepare(`SELECT p.id FROM backup_plans p
    JOIN library_identity l ON l.library_id=p.library_id JOIN source_account a ON a.uid=p.uid
    WHERE p.id=? AND p.library_id=? AND p.revision=? AND p.authorization=? AND p.enabled=1`)
    .get(planId,libraryId,revision,authorization);
  if(!plan)throw conflict();
  if(stop){
    const selected=db.prepare(`SELECT 1 FROM backup_runs WHERE id=? AND plan_id=?
      AND authorization=? AND generation=?`).get(runId,planId,authorization,generation);
    if(!selected)throw conflict();
    const retired=stopOwnedRun(db,planId,runId);
    return {action,planId,runId,state:'stopped',retired};
  }
  const active=db.prepare(`SELECT id FROM backup_runs WHERE plan_id=?
    AND state IN ('claimed','waiting','paused','review','tracking')`).all(planId);
  for(const row of active)stopOwnedRun(db,planId,row.id);
  db.prepare('DELETE FROM backup_pending_refs WHERE plan_id=?').run(planId);
  db.prepare(`UPDATE backup_plans SET enabled=0,revision=revision+1,authorization=authorization+1,
    next_at=NULL,next_local=NULL WHERE id=?`).run(planId);
  return {action,planId,state:'disabled',revision:revision+1,authorization:authorization+1,stopped:active.length};
}
