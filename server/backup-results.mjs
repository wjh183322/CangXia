// A committed block is immutable. Tracking writes only the latest result,
// its optional bounded repair receipt and the work's current owner flag.
import {contentHash} from '../shared/content-hash.mjs';
import {readBackupReceipt} from './backup-admission.mjs';
import {check,enrolledRead} from './backup-scope.mjs';

function authority(db,context,block,item,admission){
  const prior=db.prepare(`SELECT action FROM backup_decisions WHERE uid=? AND identity=?
    AND scope='ordinary' ORDER BY seq DESC LIMIT 1`).get(context.uid,item.identity);
  const actual=db.prepare('SELECT identity FROM backup_work_ids WHERE work_id=? AND live=1').get(item.id);
  const other=db.prepare('SELECT 1 FROM backup_items WHERE identity=? AND owns_transfer=1 AND run_id<>?')
    .get(item.identity,block.runId);
  const inspect=admission.action==='link'||admission.repairBlock||other;
  const decision=prior?.action==='cancel'?'cancelled':prior?.action==='review'?'review':inspect?'inspect':'allow';
  // Keep only sources recorded by this exact admission. The ordinary
  // classifier further intersects these with current memberships and versions.
  // Start from this work's frozen observations. Otherwise SQLite may scan
  // every earlier release of the plan on each registration guard.
  const sources=db.prepare(`SELECT s.source_id,s.generation,o.operation_id,o.removal_version
    FROM backup_item_sources i CROSS JOIN backup_observations o ON o.seq=i.observation AND o.identity=i.identity
    CROSS JOIN backup_steps s USING(plan_id,step_id)
    CROSS JOIN backup_sources a USING(plan_id,source_id,generation)
    CROSS JOIN backup_runs r ON r.id=i.run_id AND r.plan_id=s.plan_id AND r.authorization=s.authorization
    CROSS JOIN backup_plans p ON p.id=r.plan_id
    ${enrolledRead}
    CROSS JOIN backup_scope_refs f ON f.run_id=i.run_id AND f.observation=o.seq
    CROSS JOIN backup_run_sources x ON x.run_id=r.id AND x.source_id=s.source_id AND x.generation=s.generation
    CROSS JOIN backup_releases l ON l.plan_id=s.plan_id AND l.step_id=s.step_id AND l.seq<=r.release_limit
    WHERE i.run_id=? AND i.identity=? AND a.allowed=1 AND s.origin<>'sample' AND x.ordinal=f.ordinal
      AND ((s.source_id='total' AND p.scope IN ('total','all','selected')) OR
        (s.source_id LIKE 'folder:%' AND p.scope<>'total'))
    ORDER BY f.ordinal,f.observation`).all(block.runId,item.identity)
    .map(r=>({sourceId:r.source_id,generation:r.generation,operationId:r.operation_id,removalVersion:r.removal_version}));
  const access={id:item.id,identity:actual?.identity,sources,decision};
  return {...context,enabled:true,items:new Map([[item.id,access]])};
}

function validRecord(record){
  if(!record)return;
  const {digest,...data}=record;
  check(contentHash(data)===digest);
  return record;
}

export function resultJournal(block,id,guard){
  const {runId,ordinal}=block;
  const target=block.items.find(item=>item.id===id);
  check(target);
  const {identity}=target;
  // Read on every check. Only identical text from this item's journal
  // may share the decoded receipt across transactions.
  let lastText,decoded;
  const original=db=>{
    const entry=db.prepare('SELECT receipt FROM backup_blocks WHERE run_id=? AND ordinal=? AND operation_id=?')
      .get(runId,ordinal,block.operationId);
    check(entry?.receipt);
    if(lastText!==entry.receipt){
      decoded=readBackupReceipt(entry.receipt);
      lastText=entry.receipt;
    }
    return decoded;
  };
  function last(db){
    const row=db.prepare('SELECT body FROM backup_latest WHERE run_id=? AND identity=?').get(runId,identity);
    return row&&validRecord(JSON.parse(row.body));
  }
  function child(db){
    const row=db.prepare('SELECT body FROM backup_repairs WHERE run_id=? AND identity=?').get(runId,identity);
    return row&&JSON.parse(row.body);
  }
  function cancellationSettled(db,instance){
    return !!instance && !!db.prepare(`SELECT 1 FROM download_jobs j JOIN download_manifests m ON m.id=j.id
      WHERE j.id=? AND j.work_id=j.id AND m.work_id=j.id AND j.state='cancelled'
        AND json_extract(m.body,'$.id')=j.id AND json_extract(m.body,'$.workId')=j.work_id
        AND json_extract(m.body,'$.state')=j.state AND json_extract(m.body,'$.instanceId')=?
        AND coalesce(json_extract(m.body,'$.cleanupPending'),0)=0`).get(id,instance);
  }
  const ledger={
    cancellationSettled,
    ownsRun(db){guard(db);return true;},
    lookup(db){guard(db);return original(db).receipt;},
    outcomes:db=>original(db).outcomes,
    authority(db){
      const context=guard(db);
      const item=original(db).outcomes.find(row=>row.id===id);
      check(item);
      return authority(db,context,block,target,item);
    },
    readResult:last,
    repair:child,
    recordRepair(db,receipt){
      guard(db);
      const saved=last(db);
      check(saved?.operationId===receipt.operationId && saved.outcome.action==='repair' &&
        contentHash(saved.outcome)===contentHash(receipt.proof));
      const originalOwner=db.prepare('SELECT run_id FROM backup_items WHERE identity=? AND owns_transfer=1').get(identity);
      check(!originalOwner||originalOwner.run_id===runId);
      db.prepare('INSERT INTO backup_repairs VALUES(?,?,?,?,?)').run(runId,identity,receipt.operationId,
        receipt.instanceId,JSON.stringify(receipt));
      check(db.prepare(`UPDATE backup_items SET state='repairing',owns_transfer=1,reason=NULL
        WHERE run_id=? AND identity=? AND instance_id IS ?`).run(runId,identity,receipt.proof.instanceId).changes===1);
    },
    recordResult(db,result){
      guard(db);
      const {revision,outcome,versions}=validRecord(result);
      check(result.runId===runId && result.identity===identity && result.workId===id);
      const parent=db.prepare(`SELECT i.instance_id original,c.instance repair FROM backup_items i
        LEFT JOIN backup_repairs c USING(run_id,identity)
        WHERE i.run_id=? AND i.identity=? AND i.block_ordinal=? AND i.media_digest IS ?`)
        .get(runId,identity,ordinal,target.media);
      check(parent && parent.original===result.admissionInstance && parent.repair===result.repairInstance);
      const written=revision===1?
        db.prepare('INSERT INTO backup_latest VALUES(?,?,?,?)').run(runId,identity,revision,JSON.stringify(result)):
        db.prepare('UPDATE backup_latest SET revision=?,body=? WHERE run_id=? AND identity=? AND revision=?')
          .run(revision,JSON.stringify(result),runId,identity,revision-1);
      check(written.changes===1);
      if(outcome.action==='verified'){
        check(db.prepare(`UPDATE backup_items SET state='verified',owns_transfer=0,archive_revision=?,reason=NULL
          WHERE run_id=? AND identity=? AND instance_id IS ? AND EXISTS(
            SELECT 1 FROM backup_work_ids w JOIN archive_state a USING(work_id)
              JOIN download_work_versions v USING(work_id)
              LEFT JOIN download_manifests m ON m.id=w.work_id
            WHERE w.identity=backup_items.identity AND w.live=1 AND a.error IS NULL
              AND a.revision=a.completed AND a.revision=? AND v.revision=?
              AND json_extract(m.body,'$.instanceId') IS ?)`)
          .run(versions.archive,runId,identity,parent.original,versions.archive,versions.files,outcome.instanceId).changes===1);
      }else{
        check(['link','register','repair','review','excluded'].includes(outcome.action));
        // Cancellation of a different or still-cleaning instance never
        // releases this work. A linked job is not owned in the first place.
        // Removing a membership can make 'scope' the exclusion reason.
        // Keep that reason separate from proof of the transfer's cleanup.
        const cancelled=outcome.action==='excluded' && versions?.cancelled===true &&
          cancellationSettled(db,parent.repair??parent.original);
        check(db.prepare(`UPDATE backup_items SET state=?,reason=?,owns_transfer=CASE WHEN ? THEN 0 ELSE owns_transfer END
          WHERE run_id=? AND identity=?`)
          .run(outcome.action,outcome.reason??null,Number(!!cancelled),runId,identity).changes===1);
      }
    }
  };
  // Register only the object just inspected. Local JSON publication can
  // advance the file version itself, so recheck that version at entry and
  // keep the instance, source and owner pinned at every writer boundary.
  function registration(db,previous){
    const record=last(db);
    check(record?.outcome.action==='register' && record.identity===identity && record.workId===id);
    if(previous)check(previous===record.digest);
    const active=ledger.authority(db),access=active.items.get(id);
    check(access?.identity===identity && ['allow','inspect'].includes(access.decision));
    const allowed=new Set(access.sources.map(proof=>contentHash(proof)));
    const member=db.prepare(`SELECT 1 FROM source_members m LEFT JOIN membership_removals d USING(source_id,work_id)
      WHERE m.source_id=? AND m.work_id=? AND coalesce(d.version,0)=? AND (m.source_id='total' OR
        EXISTS(SELECT 1 FROM read_sources s WHERE s.source_id=m.source_id AND s.uid=? AND s.added=1 AND s.missing=0))`);
    check(target.sources.some(proof=>record.outcome.sources.includes(proof.sourceId) &&
      allowed.has(contentHash(proof)) && member.get(proof.sourceId,id,proof.removalVersion,block.uid)));
    const current=db.prepare(`SELECT v.revision,j.state,json_extract(m.body,'$.instanceId') instance
      FROM download_work_versions v LEFT JOIN download_jobs j ON j.id=v.work_id
      LEFT JOIN download_manifests m ON m.id=j.id WHERE v.work_id=? AND NOT EXISTS(
        SELECT 1 FROM removed_work_records r WHERE r.work_id=v.work_id)`).get(id);
    check(current && current.instance===record.outcome.instanceId &&
      (current.state===null || current.state==='complete') && (previous||current.revision===record.versions.files));
    return record.digest;
  }
  return {ledger,registration,proposal(db){
    guard(db);
    const prior=child(db);
    if(prior)return prior.proof;
    const latest=last(db);
    check(latest?.outcome.action==='repair' && latest.identity===identity && latest.workId===id);
    return latest.outcome;
  }};
}

export function trackingStatus(db,runId){
  const totals=db.prepare(`SELECT count(*) total,
    count(*) FILTER(WHERE state='verified') verified,
    count(*) FILTER(WHERE state='excluded') excluded,
    count(*) FILTER(WHERE state='review') review,
    count(*) FILTER(WHERE state NOT IN ('verified','excluded','review')) pending,
    count(*) FILTER(WHERE owns_transfer=1) owned
    FROM backup_items WHERE run_id=?`).get(runId);
  const frozen=db.prepare('SELECT items FROM backup_scope_sets WHERE run_id=?').get(runId);
  check(frozen && totals.total<=frozen.items);
  return {...totals,unsubmitted:frozen.items-totals.total};
}