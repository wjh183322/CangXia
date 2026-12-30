// Only the reservation that failed may be paused. A login failure can
// invalidate the live browser before the ordinary guarded write runs.
// The caller still owns the worker, plan and original persistent binding.
import {sha256 as digest} from '../shared/content-hash.mjs';
import {requireEvidence} from './backup-baseline.mjs';

export function loginReason(code){
  if(['LOGIN_REQUIRED','SOURCE_LOGIN_REQUIRED','ACCOUNT_MISMATCH'].includes(code))return 'login';
  if(['SOURCE_AUTH','SOURCE_VERIFICATION_REQUIRED'].includes(code))return 'verification';
}

// A pending operation is the exact uncommitted boundary. No response,
// browser credential, login profile, message text or page body is stored.
const boundary=`FROM backup_read_owners o JOIN read_batches b ON b.id=o.batch_id
  JOIN read_steps s ON s.batch_id=b.id JOIN source_read_runs r ON r.job_id=s.id
  JOIN source_page_operations op ON op.job_id=s.id AND op.job_epoch=r.job_epoch
    AND op.auth_epoch=r.auth_epoch AND op.input_cursor=r.cursor AND op.abandoned=0 AND op.result IS NULL
  JOIN backup_steps z ON z.step_id=s.id AND z.origin='scheduled'
  JOIN backup_run_sources x ON x.run_id=o.run_id AND x.plan_id=z.plan_id
    AND x.source_id=z.source_id AND x.generation=z.generation
  JOIN backup_source_progress y ON y.run_id=o.run_id AND y.source_id=x.source_id AND y.state='assigned'
  JOIN backup_sources g ON g.plan_id=z.plan_id AND g.source_id=z.source_id AND g.generation=z.generation AND g.allowed=1
  WHERE o.run_id=? AND b.id=? AND z.plan_id=? AND z.authorization=? AND b.uid=? AND r.uid=b.uid
    AND r.source_id=s.source_id AND s.source_id=x.source_id AND r.active=1 AND b.auth_epoch=r.auth_epoch
    AND s.superseded=0 AND s.outcome IS NULL AND s.status=b.status`;

export function recordLoginWait(db,claim,binding,batch,ticket,reason,pause){
  const {planId,uid,profile,authorization}=binding;
  const row=db.prepare(`SELECT 1 ${boundary} AND b.status='running' AND b.owner_boot=? AND b.owner_generation=?
    AND s.id=? AND op.operation_id=? AND r.job_epoch=? AND r.auth_epoch=? AND r.cursor=?`)
    .get(claim.id,batch,planId,authorization,uid,claim.boot,claim.generation,ticket.jobId,
      ticket.operationId,ticket.jobEpoch,ticket.authEpoch,ticket.inputCursor);
  requireEvidence(db.isTransaction && row);
  db.prepare('INSERT INTO backup_read_waits VALUES(?,?,?,?)').run(batch,ticket.operationId,digest(profile),reason);
  pause(db,reason==='login'?'定时读取等待原账号重新登录。':'定时读取等待原账号重新核验。');
  return true;
}

export function loginCheckpoint(db,claim,binding,batch){
  const wait=db.prepare('SELECT * FROM backup_read_waits WHERE batch_id=?').get(batch);
  if(!wait)return null;
  const {planId,authorization,uid,profile}=binding;
  const row=db.prepare(`SELECT 1 ${boundary} AND b.status='paused' AND op.operation_id=?`)
    .get(claim.id,batch,planId,authorization,uid,wait.operation_id);
  requireEvidence(row);
  return {changed:digest(profile)!==wait.profile_digest,reason:wait.reason};
}
