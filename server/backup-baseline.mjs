// A release binds one accepted source to its observed pages and the exact
// published order. Subsequent reads need only this release, not a walk
// through every earlier quick read or a copy of any work JSON document.
import {createHash} from 'node:crypto';
import {failure} from './service-error.mjs';

export function requireEvidence(value){
  if(!value)throw failure(409,'BACKUP_EVIDENCE_UNVERIFIED','来源读取记录无法核对，已保留原进度。');
}

function history(db,id,resuming=false){
  const step=db.prepare(`SELECT s.id,s.mode,s.source_id,s.outcome,s.status,s.superseded,
      s.anchor_run,s.last_anchor,s.streak,s.streak_pages,s.baseline_known,
      r.uid,r.generation,r.cursor,r.received
    FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
    JOIN source_read_runs r ON r.job_id=s.id AND r.uid=b.uid AND r.source_id=s.source_id
    WHERE s.id=?`).get(id);
  requireEvidence(step && !step.superseded && ['quick','full'].includes(step.mode) &&
    (['complete','finalizing'].includes(step.status) || (step.status==='running' && step.outcome==='end') ||
      (resuming && ['running','paused'].includes(step.status))) &&
    ['end','matched'].includes(step.outcome));
  if(step.outcome==='end')requireEvidence(step.cursor===null);
  else requireEvidence(step.mode==='quick' && step.baseline_known && step.anchor_run &&
    step.streak>=60 && step.streak_pages>=2 && Number.isSafeInteger(step.last_anchor));
  return step;
}

// While the archive is still pending, the read engine has not materialized
// its anchors. Reproduce publishAnchors' exact rank including duplicate gaps.
function order(db,step,published){
  if(published)return db.prepare(`SELECT json_array(work_id,position) pair FROM read_anchors
    WHERE run_id=? ORDER BY position,work_id`).iterate(step.id);
  const tail=step.outcome==='matched'?step.anchor_run:null;
  return db.prepare(`WITH observed AS (
      SELECT work_id,row_number() OVER (ORDER BY observed,work_id)-1 position
      FROM source_read_items WHERE job_id=? AND observed IS NOT NULL
    ), suffix AS (
      SELECT work_id,(SELECT count(*) FROM observed)+row_number() OVER (ORDER BY position,work_id)-1 position
      FROM read_anchors WHERE run_id=? AND position>?
    ), result AS (
      SELECT * FROM observed UNION ALL
      SELECT * FROM suffix s WHERE NOT EXISTS(SELECT 1 FROM observed o WHERE o.work_id=s.work_id)
    ) SELECT json_array(work_id,position) pair FROM result ORDER BY position,work_id`)
    .iterate(step.id,tail,step.last_anchor);
}
function orderDigest(db,step,published){
  const hash=createHash('sha256');
  for(const {pair} of order(db,step,published))hash.update(pair+'\n');
  return hash.digest('hex');
}
function pages(db,step,verifyItems=false){
  const hash=createHash('sha256');
  const entries=db.prepare(`SELECT operation_id,input_cursor,ordered_refs,received_count,digest,
      json_extract(result,'$.savedCursor') next FROM source_page_operations
    WHERE job_id=? AND abandoned=0 AND result IS NOT NULL ORDER BY rowid`);
  const seen=verifyItems?new Map():null;
  let cursor='0',total=0,count=0;
  for(const row of entries.iterate(step.id)){
    requireEvidence(row.input_cursor===cursor && /^[a-f0-9]{64}$/.test(row.digest) &&
      Number.isSafeInteger(row.received_count) && row.received_count>=0 && row.ordered_refs);
    if(seen){
      let last=-1;
      const refs=JSON.parse(row.ordered_refs);
      requireEvidence(Array.isArray(refs));
      for(const ref of refs){
        requireEvidence(typeof ref?.workId==='string' && /^\d+$/.test(ref.workId) &&
          Number.isSafeInteger(ref.rank) && ref.rank>last && ref.rank<row.received_count);
        last=ref.rank;
        if(!seen.has(ref.workId))seen.set(ref.workId,total+last);
      }
    }
    cursor=row.next;
    total+=row.received_count;
    count++;
    hash.update(JSON.stringify(row)+'\n');
  }
  requireEvidence(count && total===step.received && cursor===step.cursor);
  if(seen){
    for(const row of db.prepare('SELECT work_id,observed FROM source_read_items WHERE job_id=? AND observed IS NOT NULL').iterate(step.id)){
      requireEvidence(seen.get(row.work_id)===row.observed);
      seen.delete(row.work_id);
    }
    requireEvidence(seen.size===0);
  }
  return hash.digest('hex');
}

// Manual history predating enrollment has no trusted release seal. Walk its
// chain only until the first scheduled baseline, retaining one step at a time.
function verifyPrior(db,id,scope,after){
  let previous=Infinity;
  while(id){
    const step=history(db,id);
    requireEvidence(step.status==='complete' && step.uid===scope.uid && step.source_id===scope.sourceId &&
      step.generation<=after && step.generation<previous);
    pages(db,step,true);
    requireEvidence(orderDigest(db,step,false)===orderDigest(db,step,true));
    if(step.outcome==='end')return;
    const last=db.prepare(`SELECT a.position FROM source_read_items i LEFT JOIN read_anchors a
      ON a.run_id=? AND a.work_id=i.work_id WHERE i.job_id=? AND i.observed IS NOT NULL
      ORDER BY i.observed DESC LIMIT 1`).get(step.anchor_run,step.id);
    requireEvidence(last && last.position===step.last_anchor);
    previous=step.generation;
    id=step.anchor_run;
  }
  requireEvidence(false);
}

export function releaseProof(db,planId,stepId,resuming=false){
  const step=history(db,stepId,resuming);
  const {status,...header}=step;
  const hash=createHash('sha256');
  hash.update(JSON.stringify([planId,header,pages(db,step),orderDigest(db,step,status==='complete')]));
  const rows=db.prepare(`SELECT json_array(o.identity,w.work_id,o.position,o.kind,o.removal_version,o.operation_id,i.observed) evidence
    FROM backup_observations o JOIN backup_work_ids w USING(identity)
    JOIN source_read_items i ON i.job_id=o.step_id AND i.work_id=w.work_id
    WHERE o.plan_id=? AND o.step_id=? ORDER BY o.position,o.identity`);
  let count=0;
  for(const row of rows.iterate(planId,stepId)){
    hash.update(row.evidence+'\n');
    count++;
  }
  return {count,digest:hash.digest('hex')};
}

function lookup(db,scope){
  const {planId,sourceId,uid,libraryId}=scope;
  const source=db.prepare(`SELECT a.generation,a.first_step,w.activated_after FROM backup_sources a
    JOIN backup_plans p ON p.id=a.plan_id JOIN library_identity l ON l.library_id=p.library_id
    JOIN backup_source_windows w ON w.plan_id=a.plan_id AND w.source_id=a.source_id
      AND w.generation=a.generation AND w.plan_after=p.activated_after
    JOIN source_account u ON u.uid=p.uid AND length(u.profile_id)>0
    JOIN backup_control_import c ON c.library_id=p.library_id AND c.uid=p.uid AND c.complete=1
    WHERE a.plan_id=? AND a.source_id=? AND a.allowed=1 AND p.enabled=1 AND p.recovery_required=0
      AND p.library_id=? AND p.uid=? AND p.authorization=?
      AND ((a.source_id='total' AND p.scope IN ('total','all','selected')) OR
        (a.source_id LIKE 'folder:%' AND p.scope<>'total' AND EXISTS(SELECT 1 FROM read_sources
        WHERE source_id=a.source_id AND uid=p.uid AND added=1 AND missing=0)))`)
    .get(planId,sourceId,libraryId,uid,scope.authorization);
  requireEvidence(source && source.generation===scope.generation);
  const latest=db.prepare(`SELECT s.id FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
    WHERE b.uid=? AND s.source_id=? AND s.status='complete' AND s.outcome IN ('end','matched')
    ORDER BY s.rowid DESC LIMIT 1`).get(uid,sourceId);
  const release=db.prepare(`SELECT r.* FROM backup_baselines b JOIN backup_releases r ON r.seq=b.release
    WHERE b.plan_id=? AND b.source_id=? AND b.generation=?`).get(planId,sourceId,scope.generation);
  return {source,latest,release};
}

export function baselineForRead(db,scope,{first=false,resume}={}){
  const {planId,sourceId,uid}=scope;
  const {source,latest,release}=lookup(db,scope);
  if(!release && latest){
    // A formerly manual step pinned explicitly during enrollment predates
    // all observed releases. Validate the cursor and inherited anchor chain
    // without recreating historic observations or granting download rights.
    const pin=db.prepare(`SELECT r.generation boundary FROM backup_steps s JOIN source_read_runs r ON r.job_id=s.step_id
      JOIN read_steps t ON t.id=s.step_id
      WHERE s.plan_id=? AND s.step_id=? AND s.source_id=? AND s.generation=? AND s.authorization=?
        AND s.origin='manual' AND EXISTS(
          SELECT 1 FROM read_steps sibling JOIN source_read_runs older ON older.job_id=sibling.id
          WHERE sibling.batch_id=t.batch_id AND older.uid=r.uid AND older.generation<=?) AND NOT EXISTS(
          SELECT 1 FROM backup_releases a WHERE a.plan_id=s.plan_id AND a.step_id=s.step_id)`)
      .get(planId,latest.id,sourceId,scope.generation,scope.authorization,source.activated_after);
    requireEvidence(!source.first_step);
    // Re-enrollment cannot move an immutable step to a new generation.
    // An earlier, retired generation can still prove the comparison point,
    // never the eligibility of a download in the new interval.
    if(!pin){
      const prior=db.prepare(`SELECT s.origin,x.digest,x.observed FROM backup_steps s
        JOIN backup_sources a USING(plan_id,source_id,generation)
        JOIN source_read_runs r ON r.job_id=s.step_id
        LEFT JOIN backup_releases x ON x.plan_id=s.plan_id AND x.step_id=s.step_id
        WHERE s.plan_id=? AND s.step_id=? AND s.source_id=? AND s.generation<? AND a.allowed=0
          AND s.authorization<=? AND s.origin<>'sample' AND r.generation<=?`)
        .get(planId,latest.id,sourceId,scope.generation,scope.authorization,source.activated_after);
      requireEvidence(prior);
      if(prior.digest){
        const proof=releaseProof(db,planId,latest.id);
        requireEvidence(proof.digest===prior.digest && proof.count===prior.observed);
        return {permission:'incremental',anchorRun:latest.id};
      }
      requireEvidence(prior.origin==='manual');
    }
    // A later folder in that exact pre-activation batch can finish after
    // the global boundary. Only its own proved order is usable as a base.
    verifyPrior(db,latest.id,scope,pin?.boundary??source.activated_after);
    return {permission:'incremental',anchorRun:latest.id};
  }
  if(!release){
    requireEvidence(!latest && first && /^folder:\d+$/.test(sourceId));
    const prior=db.prepare(`SELECT 1 FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
      WHERE b.uid=? AND s.source_id=? AND s.mode IN ('quick','full') AND s.id IS NOT ?
        AND (s.status IN ('complete','finalizing','review') OR s.outcome IN ('end','matched') OR
          EXISTS(SELECT 1 FROM backup_steps x WHERE x.step_id=s.id AND x.origin='manual') OR
          EXISTS(SELECT 1 FROM backup_releases a WHERE a.step_id=s.id) OR
          EXISTS(SELECT 1 FROM read_anchors h WHERE h.run_id=s.id))
      LIMIT 1`).get(uid,sourceId,source.first_step);
    requireEvidence(!prior);
    if(source.first_step){
      const step=db.prepare(`SELECT s.batch_id FROM read_steps s JOIN backup_steps p ON p.step_id=s.id
        JOIN backup_read_owners o ON o.batch_id=s.batch_id
        WHERE p.plan_id=? AND s.id=? AND p.source_id=? AND p.generation=? AND p.authorization=?
          AND p.origin='scheduled' AND s.superseded=0 AND s.status NOT IN ('complete','finalizing','review')`)
        .get(planId,source.first_step,sourceId,scope.generation,scope.authorization);
      requireEvidence(resume && step?.batch_id===resume);
    }else requireEvidence(!resume);
    return {permission:'first-folder',anchorRun:null};
  }
  requireEvidence(latest?.id===release.step_id && release.plan_id===planId);
  const digest=releaseProof(db,planId,release.step_id);
  requireEvidence(digest.digest===release.digest && digest.count===release.observed);
  return {permission:'incremental',anchorRun:release.step_id};
}

// Enrollment pins an exact previously accepted manual step. It neither
// reclassifies that history nor writes a release for the old works.
export function pinExistingBaseline(db,scope,precedingBatch){
  requireEvidence(db.isTransaction);
  const {source,latest,release}=lookup(db,scope);
  const pending=precedingBatch && db.prepare(`SELECT s.id FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
    WHERE b.id=? AND b.uid=? AND b.status='running' AND s.source_id=? AND s.superseded=0
      AND s.mode IN ('quick','full') AND s.status IN ('waiting','running','finalizing')
      AND NOT EXISTS(SELECT 1 FROM backup_read_owners o WHERE o.batch_id=b.id)
      AND EXISTS(SELECT 1 FROM read_steps sibling JOIN source_read_runs r ON r.job_id=sibling.id
        WHERE sibling.batch_id=b.id AND r.uid=b.uid AND r.generation<=?)`)
    .get(precedingBatch,scope.uid,scope.sourceId,source.activated_after);
  const active=db.prepare('SELECT job_id FROM source_read_runs WHERE source_id=? AND active=1').get(scope.sourceId);
  requireEvidence(!active || active.job_id===pending?.id);
  if(pending){
    requireEvidence(!source.first_step&&!release &&
      !db.prepare('SELECT 1 FROM backup_steps WHERE plan_id=? AND step_id=?').get(scope.planId,pending.id));
    db.prepare("INSERT INTO backup_steps VALUES(?,?,?,?,?,'manual')")
      .run(scope.planId,pending.id,scope.sourceId,scope.generation,scope.authorization);
    // No observations or release. The pin only takes effect if the manual
    // job later completes and its full cursor and order chain can be proved.
    if(!latest)return {permission:'manual',anchorRun:null};
  }
  if(release)return baselineForRead(db,scope);
  if(!latest){
    if(scope.sourceId==='total')return {permission:'manual',anchorRun:null};
    return baselineForRead(db,scope,{first:true});
  }
  requireEvidence(!source.first_step);
  if(db.prepare('SELECT 1 FROM backup_steps WHERE plan_id=? AND step_id=?').get(scope.planId,latest.id))
    return baselineForRead(db,scope);
  verifyPrior(db,latest.id,scope,source.activated_after);
  db.prepare("INSERT INTO backup_steps VALUES(?,?,?,?,?,'manual')")
    .run(scope.planId,latest.id,scope.sourceId,scope.generation,scope.authorization);
  return {permission:'incremental',anchorRun:latest.id};
}
