// Internal execution of an already reserved round. No clock is started,
// no browser is opened until advance(), and no desktop grant is accepted.
import { singleRow } from './sqlite-statement.mjs';
import {loginCheckpoint,loginReason,recordLoginWait} from './backup-login-wait.mjs';
import {setTimeout as stepTurn} from 'node:timers/promises';
import {createBackupReader} from './backup-reader.mjs';
import {createBackupDispatcher} from './backup-dispatch.mjs';
import {failure} from './service-error.mjs';
import {isUuid} from './library.mjs';

const selectScope=singleRow(`SELECT p.id planId,p.uid,p.library_id libraryId,p.authorization,p.automatic,
        u.profile_id profile,d.auth_epoch epoch,r.state
      FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id
      JOIN library_identity l ON l.library_id=p.library_id
      JOIN backup_control_import i ON i.library_id=l.library_id AND i.uid=p.uid AND i.complete=1
      JOIN source_account u ON u.uid=p.uid CROSS JOIN download_options d
      WHERE r.id=? AND r.boot=? AND r.generation=? AND r.state IN ('claimed','tracking')
        AND p.enabled=1 AND p.recovery_required=0 AND p.authorization=r.authorization
        AND length(u.profile_id)>0`);

function requireOwner(value){
  if(!value)throw failure(409,'BACKUP_EXECUTION_STALE','本次备份的账号、授权或执行权已变化。');
}

export function createBackupExecution({library,source,downloads,timer,ticket,authorized,signal,readDelay,reserveWindow}){
  const claim={id:ticket.id,boot:ticket.boot,generation:ticket.generation};
  const end=new AbortController();
  const stop=AbortSignal.any([signal,end.signal]);
  let binding,identity,reader,batch,dispatcher,inflight,role,idle,releaseTimer;
  function release(){
    clearTimeout(releaseTimer);
    role?.abort();
    role=identity=undefined;
  }

  function scope(db){
    stop.throwIfAborted();
    requireOwner(authorized(db)===true);
    const row=selectScope(db,claim.id,claim.boot,claim.generation);
    requireOwner(row && row.libraryId===library.libraryId);
    if(binding)requireOwner(row.planId===binding.planId && row.authorization===binding.authorization &&
      row.uid===binding.uid && row.epoch===binding.epoch && row.profile===binding.profile &&
      row.automatic===binding.automatic);
    return row;
  }
  function actor(db){
    scope(db);
    const account=source.account();
    requireOwner(identity && account?.uid===identity.uid && account.authEpoch===identity.authEpoch);
    return account;
  }
  // Only a fresh scheduled assignment and internal page callbacks can
  // borrow the checked idle worker. Login and resumption stay independent.
  function writePage(fn){
    return downloads?.store && library.writeBackupResult
      ? library.writeBackupResult(downloads.store,fn)
      : library.write(fn);
  }
  function session(write=fn=>library.write(fn)){
    return {libraryId:binding.libraryId,uid:binding.uid,signal:AbortSignal.any([stop,role.signal]),guard:actor,
      read:fn=>library.read(db=>{scope(db);return fn(db);}),write:fn=>write(db=>{
        actor(db);
        const result=fn(db);
        actor(db);
        return result;
      })};
  }

  function onSourceFailure(ticket,error,pause){
    const reason=loginReason(error?.code);
    if(!reason)return false;
    return library.write(db=>{
      const row=scope(db);
      const live=source.account();
      requireOwner(row.state==='claimed' && identity?.authEpoch===ticket.authEpoch &&
        (!live || (live.uid===row.uid && live.authEpoch===ticket.authEpoch)));
      return recordLoginWait(db,claim,row,batch,ticket,reason,pause);
    });
  }

  function work(db){
    const row=scope(db);
    binding??=row;
    if(row.state==='tracking'){
      const stamp=db.prepare("SELECT d.revision||':'||c.revision marker FROM download_options d CROSS JOIN catalogue_version c").get().marker;
      if(idle?.stamp===stamp && performance.now()<idle.until)return {type:'wait',state:'idle'};
      return {type:'dispatch',stamp};
    }
    const assigned=db.prepare(`SELECT x.source_id sourceId,x.generation,y.state
      FROM backup_run_sources x JOIN backup_source_progress y USING(run_id,source_id)
      WHERE x.run_id=? AND y.state IN ('assigned','waiting')
      ORDER BY y.state,x.ordinal LIMIT 1`).get(claim.id);
    if(!assigned)return {type:row.automatic?'dispatch':'end'};
    if(assigned.state==='waiting')return {type:'end'};
    const prior=db.prepare(`SELECT b.id,b.status FROM backup_read_owners o
      JOIN read_batches b ON b.id=o.batch_id JOIN read_steps s ON s.batch_id=b.id
      WHERE o.run_id=? AND s.source_id=?`).get(claim.id,assigned.sourceId);
    if(prior?.status==='paused'){
      const wait=loginCheckpoint(db,claim,row,prior.id);
      if(!wait)return {type:'wait',state:'paused'};
      if(!wait.changed)return {type:'wait',state:wait.reason};
    }else if(prior && ['stopped','review','failed','partial'].includes(prior.status))
      return {type:'wait',state:prior.status};
    if(db.prepare("SELECT 1 FROM read_batches WHERE status='running' AND id<>?").get(prior?.id??''))
      return {type:'wait',state:'manual'};
    return {type:'read',prior:prior?.id,login:prior?.status==='paused',sourceId:assigned.sourceId,generation:assigned.generation};
  }
  async function advance(){
    stop.throwIfAborted();
    if(reader?.working(batch)){
      library.read(scope);
      return {state:'reading'};
    }
    const task=library.read(work);
    if(task.type==='wait'){
      if(task.state!=='idle')release();
      return {state:task.state};
    }
    clearTimeout(releaseTimer);
    if(task.type==='end'){
      requireOwner(timer.finish(claim,'complete'));
      const state=library.read(db=>db.prepare('SELECT state FROM backup_runs WHERE id=?').get(claim.id).state);
      end.abort();
      return {state};
    }
    if(!identity){
      role=new AbortController();
      const verified=await source.recoverForRead(session());
      if(!verified){release();return {state:'login'};}
      requireOwner(verified.uid===binding.uid && isUuid(verified.authEpoch));
      identity={uid:verified.uid,authEpoch:verified.authEpoch};
      library.read(actor);
    }
    if(task.type==='dispatch'){
      dispatcher??=createBackupDispatcher({library,downloads,timer,ticket:claim,authorized:actor,signal:stop,reserveWindow});
      const result=await dispatcher.advance();
      if(result.state==='complete')end.abort();
      if(result.state==='idle'||result.state==='paused'||result.state==='unauthorized'){
        // A waiting ordinary job must not retain the browser role across
        // rounds. Recheck on a queue/catalogue change or after a bounded wait.
        if(result.state==='idle')idle={stamp:task.stamp,until:performance.now()+10000};
        // Queue revisions can change several times during a single short
        // transfer. Keep the verified reader briefly across those writes.
        const active=result.state==='idle' && library.read(db=>db.prepare(
          "SELECT 1 FROM download_jobs WHERE state IN ('running','queued') LIMIT 1").get());
        if(active){
          releaseTimer=setTimeout(release,1500);
          releaseTimer.unref();
        }else release();
      }
      return result;
    }
    const {libraryId,planId,uid,authorization}=binding;
    reader=createBackupReader({source,archive:downloads.archive,ticket:claim,readDelay,onSourceFailure,
      scope:{libraryId,planId,uid,authorization,sourceId:task.sourceId,generation:task.generation},
      authorized:db=>!!actor(db)});
    const assign=task.prior?fn=>library.write(fn):writePage;
    batch=assign(db=>{
      actor(db);
      if(task.login)requireOwner(loginCheckpoint(db,claim,binding,task.prior)?.changed===true);
      const jobId=reader.start(db,task.prior);
      actor(db);
      return jobId;
    });
    // The assignment is durable. Give pending foreground I/O a turn before
    // wake opens the next read and page preparation transactions. Only once
    // per scheduled assignment, never per work or page. Wake rechecks scope.
    await stepTurn(6,undefined,{signal:stop});
    stop.throwIfAborted();
    reader.wake(session(writePage),batch);
    return {state:'reading'};
  }
  return {
    advance(){
      inflight??=advance().catch(error=>{
        release();
        throw error;
      }).finally(()=>{inflight=undefined;});
      return inflight;
    },
    onReadComplete(notify){reader?.onReadComplete(batch,notify);},
    close(){end.abort();release();}
  };
}
