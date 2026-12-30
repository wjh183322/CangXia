// One reserved source, one NAS worker generation. Call start inside the
// writer transaction and wake only after it commits. No public command can
// select a different source, request a full read or take a manual cursor.
import { singleRow } from './sqlite-statement.mjs';
import {createReadJobs} from './read-jobs.mjs';
import {boundIdentity,sourceFromKey} from './read-sources.mjs';
import {baselineForRead,releaseProof,requireEvidence} from './backup-baseline.mjs';
import {recordPage} from './backup-observations.mjs';

const selectPermission=singleRow(`SELECT y.state FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id
      JOIN library_identity l ON l.library_id=p.library_id JOIN source_account u ON u.uid=p.uid
      JOIN backup_run_sources a ON a.run_id=r.id AND a.plan_id=r.plan_id
      JOIN backup_sources s ON s.plan_id=a.plan_id AND s.source_id=a.source_id AND s.generation=a.generation
      JOIN backup_source_progress y ON y.run_id=r.id AND y.source_id=a.source_id
      WHERE r.id=? AND r.boot=? AND r.generation=? AND r.state='claimed'
        AND p.library_id=? AND p.uid=? AND p.id=? AND p.authorization=? AND p.authorization=r.authorization
        AND p.enabled=1 AND p.recovery_required=0 AND length(u.profile_id)>0
        AND s.source_id=? AND s.generation=? AND s.allowed=1
        AND ((s.source_id='total' AND p.scope IN ('total','all','selected')) OR
          (s.source_id<>'total' AND p.scope<>'total' AND EXISTS(
            SELECT 1 FROM read_sources f WHERE f.source_id=s.source_id AND f.uid=p.uid AND f.added=1 AND f.missing=0)))`);
const selectOwnership=singleRow(`SELECT 1 FROM backup_read_owners o JOIN read_steps t ON t.batch_id=o.batch_id
      JOIN backup_steps s ON s.step_id=t.id
      WHERE o.run_id=? AND o.batch_id=? AND s.source_id=? AND s.generation=? AND s.plan_id=?
        AND s.authorization=? AND s.origin='scheduled'`);

export function createBackupReader({source,archive,readDelay,scope,ticket,authorized,onSourceFailure}){
  const current={...scope};
  const {libraryId,planId,uid,sourceId,generation,authorization}=current;
  const {id,boot,generation:execution}=ticket;
  const owner={bootId:boot,generation:execution};
  requireEvidence(typeof authorized==='function' && (sourceId==='total'||/^folder:\d+$/.test(sourceId)));
  let proof;
  function access(db){
    requireEvidence(authorized(db)===true);
    const row=selectPermission(db,id,boot,execution,libraryId,uid,planId,authorization,sourceId,generation);
    requireEvidence(row && ['assigned','complete'].includes(row.state));
    return row.state;
  }
  function owns(db,batch){
    return !!selectOwnership(db,id,batch,sourceId,generation,planId,authorization);
  }
  const jobs=createReadJobs({
    source,archive,readDelay,onSourceFailure,
    ownsBatch(db,batch){access(db);return owns(db,batch);},
    scheduledScope(db,input){
      if(!proof||input.uid!==uid||input.sourceId!==sourceId||input.anchorRun!==proof.anchorRun)return null;
      if(proof.localStep)requireEvidence(db.prepare(`SELECT 1 FROM read_steps WHERE id=?
        AND superseded=0 AND outcome IN ('end','matched')`).get(proof.localStep));
      return access(db)==='assigned'?proof.permission:null;
    },
    onReadEvidence(db,event){
      requireEvidence(access(db)==='assigned' && owns(db,event.batchId));
      recordPage(db,planId,event);
    }
  });
  return {
    start(db,resume){
      requireEvidence(db.isTransaction && access(db)==='assigned');
      const prior=db.prepare(`SELECT o.batch_id,b.owner_boot,b.owner_generation,b.status,b.uid,b.auth_epoch,s.id step,
          s.anchor_run,s.status phase,a.digest,a.observed
        FROM backup_read_owners o JOIN read_batches b ON b.id=o.batch_id
        JOIN read_steps s ON s.batch_id=o.batch_id
        LEFT JOIN backup_releases a ON a.step_id=s.id AND a.plan_id=?
        WHERE o.run_id=? AND s.source_id=?`).get(planId,id,sourceId);
      if(prior)requireEvidence(owns(db,prior.batch_id));
      if(resume)requireEvidence(prior?.batch_id===resume);
      if(prior?.digest!=null){
        // The released step is not its own prior baseline. Reopen only its
        // verified terminal state; never request another source page.
        const sealed=releaseProof(db,planId,prior.step,true);
        requireEvidence(sealed.digest===prior.digest && sealed.count===prior.observed);
        proof={localStep:prior.step,anchorRun:prior.anchor_run,
          permission:prior.anchor_run?'incremental':'first-folder'};
        if(prior.phase==='complete' && prior.status==='running'){
          db.prepare('UPDATE read_batches SET owner_boot=?,owner_generation=? WHERE id=?')
            .run(boot,execution,prior.batch_id);
          return prior.batch_id;
        }
      }else proof=baselineForRead(db,current,{first:true,resume:resume??prior?.batch_id});
      if(prior && prior.status==='running' && prior.owner_boot===boot && prior.owner_generation===execution){
        // A new verified reader in this same run can have a fresh session
        // before the first page was prepared. Never rebind a live cursor.
        if(resume&&prior.phase==='waiting'&&!prior.digest){
          const identity=boundIdentity(db,source);
          requireEvidence(identity.uid===uid&&prior.uid===uid);
          if(prior.auth_epoch!==identity.authEpoch){
            requireEvidence(!db.prepare('SELECT 1 FROM source_read_runs WHERE job_id=?').get(prior.step));
            db.prepare('UPDATE read_batches SET auth_epoch=? WHERE id=?').run(identity.authEpoch,prior.batch_id);
          }
        }
        return prior.batch_id;
      }
      requireEvidence(!prior || resume);
      if(resume)return jobs.control(db,{payload:{action:'resume',jobId:resume}},owner).jobId;
      const {jobId}=jobs.start(db,{payload:{source:sourceFromKey(sourceId),mode:'quick'}},owner);
      const step=db.prepare('SELECT id FROM read_steps WHERE batch_id=? AND source_id=?').get(jobId,sourceId);
      requireEvidence(step);
      db.prepare('INSERT INTO backup_read_owners VALUES(?,?)').run(jobId,id);
      if(proof.permission==='first-folder')requireEvidence(db.prepare(`UPDATE backup_sources SET first_step=?
        WHERE plan_id=? AND source_id=? AND generation=? AND first_step IS NULL`)
        .run(step.id,planId,sourceId,generation).changes===1);
      db.prepare("INSERT INTO backup_steps VALUES(?,?,?,?,?,'scheduled')")
        .run(planId,step.id,sourceId,generation,authorization);
      return jobId;
    },
    wake(session,batch){
      requireEvidence(proof && session.signal);
      const guard=db=>{session.guard(db);access(db);};
      jobs.wake({signal:session.signal,guard,
        read:fn=>session.read(db=>{guard(db);return fn(db);}),
        write:fn=>session.write(db=>{
          guard(db);
          const result=fn(db);
          guard(db);
          // Mark progress in the same transaction that closes the owning
          // batch. Losing the worker before this point leaves a resumable job.
          if(db.prepare("SELECT 1 FROM read_batches WHERE id=? AND status='complete'").get(batch)){
            requireEvidence(owns(db,batch) && db.prepare(`SELECT 1 FROM read_steps s
              JOIN backup_releases a ON a.step_id=s.id AND a.plan_id=? AND a.outcome=s.outcome
              WHERE s.batch_id=? AND s.source_id=? AND s.status='complete' AND s.superseded=0`)
              .get(planId,batch,sourceId));
            db.prepare(`UPDATE backup_source_progress SET state='complete'
              WHERE run_id=? AND source_id=? AND state='assigned'`).run(id,sourceId);
          }
          return result;
        })},owner,batch);
    },
    onReadComplete:jobs.onReadComplete,
    working:jobs.working
  };
}
