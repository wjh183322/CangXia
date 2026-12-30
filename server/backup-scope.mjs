// Internal scheduling only. The caller holds a short writer transaction
// and supplies ownership from the NAS, never from a desktop request.
import {failure} from './service-error.mjs';

export function check(value){
  if(!value)throw failure(409,'BACKUP_HANDOFF_CONFLICT','本次备份的范围或回执已变化，已停止新任务交接。');
}

export function handoffContext(db,claim,tracking=false){
  check(db.isTransaction);
  const row=db.prepare(`SELECT p.library_id libraryId,p.uid,p.id planId,r.id runId,
      r.authorization,o.auth_epoch authEpoch,r.release_limit ceiling
    FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id
    JOIN library_identity l ON l.library_id=p.library_id JOIN source_account a ON a.uid=p.uid
    JOIN backup_control_import c ON c.library_id=p.library_id AND c.uid=p.uid AND c.complete=1
    CROSS JOIN download_options o
    WHERE r.id=? AND r.boot=? AND r.generation=? AND (r.state='claimed' OR (? AND r.state='tracking')) AND length(a.profile_id)>0
      AND p.enabled=1 AND p.automatic=1 AND p.recovery_required=0 AND p.authorization=r.authorization`)
    .get(claim.id,claim.boot,claim.generation,Number(tracking));
  if(!row)throw failure(409,'BACKUP_HANDOFF_STALE','当前备份执行权已失效。');
  return row;
}

// Used with backup_steps s and backup_plans p at freeze, admission and
// follow-up. A later folder has its own boundary even within the same plan.
export const enrolledRead=`
      JOIN backup_source_windows enrollment ON enrollment.plan_id=s.plan_id
        AND enrollment.source_id=s.source_id AND enrollment.generation=s.generation
        AND enrollment.plan_after=p.activated_after
      JOIN source_read_runs reader ON reader.job_id=s.step_id AND reader.uid=p.uid
        AND reader.source_id=s.source_id AND reader.generation>enrollment.activated_after`;

// The first eligible folder and observation define a work's position.
const selectScope=`
  WITH stopped AS MATERIALIZED (
    SELECT old.id FROM backup_runs old JOIN backup_runs present ON present.plan_id=old.plan_id
    WHERE present.id=? AND old.state IN ('stopped','cancelled')
  ), eligible AS (
    SELECT x.ordinal, o.identity, o.seq
    FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id AND r.authorization=p.authorization
      JOIN library_identity l ON l.library_id=p.library_id
      JOIN source_account a ON a.uid=p.uid AND a.profile_id IS NOT NULL
      CROSS JOIN backup_pending_refs q ON q.plan_id=p.id CROSS JOIN backup_observations o ON o.seq=q.observation
      JOIN backup_run_sources x ON x.run_id=r.id
      JOIN backup_source_progress d0 ON d0.run_id=r.id AND d0.source_id=x.source_id AND d0.state='complete'
      JOIN backup_sources g ON g.plan_id=p.id AND g.source_id=x.source_id AND g.generation=x.generation
      JOIN backup_steps s ON s.plan_id=p.id AND s.source_id=g.source_id AND s.generation=g.generation
      ${enrolledRead}
      JOIN backup_releases b ON b.plan_id=p.id AND b.step_id=s.step_id AND b.seq<=r.release_limit
      AND o.plan_id=p.id AND o.step_id=b.step_id
      JOIN backup_work_ids w ON w.identity=o.identity AND w.live=1
      JOIN source_members m ON m.source_id=s.source_id AND m.work_id=w.work_id
      LEFT JOIN membership_removals d ON d.source_id=m.source_id AND d.work_id=m.work_id
    WHERE r.id=? AND r.state='claimed' AND p.enabled=1 AND p.automatic=1 AND p.recovery_required=0
      AND s.authorization=r.authorization AND g.allowed=1 AND s.origin<>'sample'
      AND o.kind IN ('front','fill','first') AND coalesce(d.version,0)=o.removal_version
      AND ((x.source_id='total' AND p.scope IN ('total','all','selected')) OR
        (x.source_id LIKE 'folder:%' AND p.scope<>'total' AND EXISTS(SELECT 1 FROM read_sources f
          WHERE f.source_id=x.source_id AND f.uid=p.uid AND f.added=1 AND f.missing=0)))
      AND NOT EXISTS(SELECT 1 FROM backup_item_sources t WHERE t.observation=o.seq)
      AND NOT EXISTS(SELECT 1 FROM stopped k CROSS JOIN backup_scope_refs h
        ON h.run_id=k.id AND h.observation=o.seq)
      AND NOT EXISTS(SELECT 1 FROM read_steps t JOIN backup_read_owners owner ON owner.batch_id=t.batch_id
        JOIN backup_runs old ON old.id=owner.run_id
        WHERE t.id=s.step_id AND old.state IN ('stopped','cancelled'))
  ), heads AS (
    SELECT ordinal,seq,first_value(ordinal) OVER first_seen source,
      first_value(seq) OVER first_seen first_seq
    FROM eligible WINDOW first_seen AS (PARTITION BY identity ORDER BY ordinal,seq)
  )
  INSERT INTO backup_scope_refs(run_id,position,ordinal,observation)
    SELECT ?,dense_rank() OVER(ORDER BY source,first_seq)-1,ordinal,seq FROM heads`;

export function freezeBackupScope(db,claim){
  const {ceiling}=handoffContext(db,claim);
  const read=()=>db.prepare('SELECT items,refs FROM backup_scope_sets WHERE run_id=?').get(claim.id);
  const saved=read();
  if(saved){
    check(ceiling!==null);
    return saved;
  }
  // A header without its reference set cannot be repaired by expanding
  // the selection on retry. Both must have committed or neither did.
  check(ceiling===null && !db.prepare('SELECT 1 FROM backup_scope_refs WHERE run_id=? LIMIT 1').get(claim.id));
  const unfinished=db.prepare(`SELECT 1 FROM backup_run_sources x LEFT JOIN backup_source_progress p
    ON p.run_id=x.run_id AND p.source_id=x.source_id WHERE x.run_id=?
    AND (p.state IS NULL OR p.state NOT IN ('complete','excluded')) LIMIT 1`).get(claim.id);
  check(!unfinished && db.prepare('SELECT 1 FROM backup_run_sources WHERE run_id=? LIMIT 1').get(claim.id));
  check(db.prepare(`UPDATE backup_runs SET release_limit=coalesce(
    (SELECT max(seq) FROM backup_releases WHERE plan_id=backup_runs.plan_id),0)
    WHERE id=? AND release_limit IS NULL`).run(claim.id).changes===1);
  const refs=db.prepare(selectScope).run(claim.id,claim.id,claim.id).changes;
  db.prepare(`INSERT INTO backup_scope_sets SELECT ?,coalesce(1+max(position),0),?
    FROM backup_scope_refs WHERE run_id=?`).run(claim.id,refs,claim.id);
  return read();
}

const selection=`SELECT t.position,w.work_id,o.identity,o.seq,o.operation_id,o.removal_version,s.source_id,s.generation
  FROM backup_scope_refs t CROSS JOIN backup_observations o ON o.seq=t.observation
  CROSS JOIN backup_work_ids w ON w.identity=o.identity
  CROSS JOIN backup_steps s ON s.plan_id=o.plan_id AND s.step_id=o.step_id
  WHERE t.run_id=? AND t.position>=? AND t.position<?
  ORDER BY t.position,t.ordinal,t.observation`;

export function scopeBlock(db,run,ordinal){
  const start=ordinal*64;
  const size=db.prepare('SELECT items FROM backup_scope_sets WHERE run_id=?').get(run)?.items;
  check(Number.isSafeInteger(ordinal)&&Number.isSafeInteger(start)&&start>=0&&start<size);
  const args=[run,start,start+64];
  const items=[];
  for(const row of db.prepare(selection).iterate(...args)){
    if(row.position===start+items.length)
      items.push({id:row.work_id,identity:row.identity,sources:[],refs:[]});
    const item=items.at(-1);
    check(item && row.position===start+items.length-1 && row.identity===item.identity);
    item.sources.push({sourceId:row.source_id,generation:row.generation,operationId:row.operation_id,
      removalVersion:row.removal_version});
    item.refs.push(row.seq);
  }
  check(items.length===Math.min(64,size-start));
  return items;
}
