// Internal schedule enrollment only. Opening a library, binding the
// account or running an ordinary download must not enroll a library.
import {randomUUID} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {contentHash} from '../shared/content-hash.mjs';
import {priorBackupControls} from './backup-admission.mjs';
import {isUuid} from './library.mjs';
import {failure} from './service-error.mjs';

function unbound(){
  return failure(409,'BACKUP_IMPORT_UNBOUND','资料库或账号已变化，请重新核对定时备份设置。');
}
function binding(db,scope){
  if(!db.isTransaction || !isUuid(scope?.libraryId) || typeof scope.uid!=='string' ||
     !db.prepare(`SELECT 1 FROM library_identity l CROSS JOIN source_account a
       WHERE l.library_id=? AND a.uid=? AND length(a.profile_id)>0`).get(scope.libraryId,scope.uid))throw unbound();
  const marker=db.prepare('SELECT * FROM backup_control_import WHERE singleton=1').get();
  if(marker && (marker.library_id!==scope.libraryId || marker.uid!==scope.uid))throw unbound();
  return marker;
}

export function beginControlImport(db,scope){
  if(binding(db,scope))return 0;
  return db.prepare('INSERT INTO backup_control_import(singleton,library_id,uid) VALUES(1,?,?)')
    .run(scope.libraryId,scope.uid).changes;
}

// One caller-owned transaction per slice. A cancellation can assign an
// identity ahead of the cursor. Never re-key it or override that decision.
export function importControlPage(db,scope){
  const state=binding(db,scope);
  if(!state)throw unbound();
  if(state.complete)return {processed:state.processed,complete:true};
  const {uid,cursor}=state;
  const next=priorBackupControls(db,uid,cursor);
  // Correct late inserts and replacements that sort before the cursor.
  // No write can interleave the final hole check and completion marker.
  const page=next.length?next:priorBackupControls(db,uid,cursor,true);
  const current=db.prepare('SELECT identity FROM backup_work_ids WHERE work_id=? AND live=1');
  const identify=db.prepare('INSERT INTO backup_work_ids VALUES(?,?,1)');
  const keep=db.prepare('INSERT INTO backup_prior_controls VALUES(?,?,?,?)');
  const decide=db.prepare(`INSERT INTO backup_decisions(uid,identity,scope,operation_id,action)
    SELECT ?,?,'ordinary',?,? WHERE NOT EXISTS(SELECT 1 FROM backup_decisions
      WHERE uid=? AND identity=? AND scope='ordinary')`);
  for(const {id,batch,job,instanceId} of page){
    const known=current.get(id);
    const identity=known?.identity??randomUUID();
    if(!known)identify.run(identity,id);
    if(batch||job)keep.run(identity,batch,job,instanceId);
    const action=batch==='cancelled'||job==='cancelled'?'cancel':
      batch==='review'||job==='review'?'review':null;
    if(action)decide.run(uid,identity,contentHash(['prior',scope.libraryId,uid,identity]),action,uid,identity);
  }
  const processed=state.processed+next.length;
  const complete=page.length<256 && !db.prepare(`SELECT 1 FROM works w WHERE NOT EXISTS(
    SELECT 1 FROM backup_work_ids k WHERE k.work_id=w.id AND k.live=1) LIMIT 1`).get();
  db.prepare('UPDATE backup_control_import SET cursor=?,processed=?,complete=? WHERE singleton=1')
    .run(next.at(-1)?.id??cursor,processed,Number(complete));
  return {processed,complete};
}

// The owning settings command must supply its own session/authorization
// guard. No implicit enrollment on startup and no plan activation here.
export async function prepareBackupControls({library,scope,guard,signal}){
  const expected={libraryId:scope.libraryId,uid:scope.uid};
  const verify=db=>{
    signal.throwIfAborted();
    if(guard(db)!==true)throw unbound();
  };
  while(true){
    signal.throwIfAborted();
    const progress=library.write(db=>{
      verify(db);
      beginControlImport(db,expected);
      const result=importControlPage(db,expected);
      verify(db);
      return result;
    });
    if(progress.complete)return progress;
    await yieldTurn(undefined,{signal});
  }
}

// Called only around an explicit manual cancellation. Capture actual
// transitions, including undispatched batch members. A version mismatch
// cannot establish cancellation on a replacement work with the same ID.
export function recordCancellation(db,operationId,command){
  if(!db.isTransaction||!isUuid(operationId))throw Error('invalid cancellation');
  const owner=db.prepare(`SELECT i.uid FROM backup_control_import i
    JOIN library_identity l ON l.library_id=i.library_id JOIN source_account u ON u.uid=i.uid`).get();
  if(!owner)return {result:command(),registered:0};
  db.exec('SAVEPOINT record_user_cancel');
  try{
    db.exec(`
      CREATE TEMP TABLE cx_backup_cancel(work_id TEXT NOT NULL, uid TEXT);
      CREATE TEMP TRIGGER cx_backup_job_cancel AFTER UPDATE OF state ON main.download_jobs
      WHEN NEW.id=NEW.work_id AND OLD.state NOT IN ('cancelled','cancelling')
        AND NEW.state IN ('cancelled','cancelling') BEGIN
        INSERT INTO cx_backup_cancel VALUES(NEW.work_id,(
          SELECT json_extract(body,'$.auth.uid') FROM download_manifests WHERE id=NEW.id));
      END;
      CREATE TEMP TRIGGER cx_backup_batch_cancel AFTER UPDATE OF state ON main.download_batch_items
      WHEN OLD.state IN ('pending','pending-removal') AND NEW.state='cancelled' BEGIN
        INSERT INTO cx_backup_cancel SELECT NEW.work_id,CASE WHEN v.revision=OLD.version THEN json_extract(b.auth,'$.uid') END
          FROM download_batches b LEFT JOIN download_work_versions v ON v.work_id=NEW.work_id
          WHERE b.id=NEW.batch AND b.scope IN ('missing','unsaved','repair');
      END;
    `);
    const result=command();
    if(result?.then)throw TypeError('synchronous cancellation required');
    // A manual job may have been created after migration and before the
    // first scheduled observation. Record it against the current incarnation.
    const fresh=db.prepare(`SELECT DISTINCT c.work_id FROM cx_backup_cancel c
      JOIN works w ON w.id=c.work_id WHERE NOT EXISTS(
        SELECT 1 FROM backup_work_ids k WHERE k.work_id=c.work_id AND k.live=1)`).all();
    const identify=db.prepare('INSERT INTO backup_work_ids VALUES(?,?,1)');
    for(const row of fresh)identify.run(randomUUID(),row.work_id);
    // One confirmed cancellation suffices even when the same command
    // also removed a stale batch reference to that work.
    const registered=db.prepare(`INSERT INTO backup_decisions(uid,identity,scope,operation_id,action)
      SELECT u.uid,w.identity,'ordinary',?,CASE WHEN max(c.uid IS u.uid) THEN 'cancel' ELSE 'review' END
      FROM cx_backup_cancel c JOIN backup_work_ids w ON w.work_id=c.work_id AND w.live=1
      CROSS JOIN source_account u GROUP BY u.uid,w.identity`).run(operationId).changes;
    const total=db.prepare('SELECT count(DISTINCT c.work_id) n FROM cx_backup_cancel c JOIN works w ON w.id=c.work_id').get().n;
    if(registered!==total || db.prepare('SELECT uid FROM source_account').get()?.uid!==owner.uid)throw unbound();
    db.exec(`DROP TRIGGER temp.cx_backup_job_cancel; DROP TRIGGER temp.cx_backup_batch_cancel;
      DROP TABLE temp.cx_backup_cancel; RELEASE record_user_cancel`);
    return {result,registered};
  }catch(error){
    if(db.isTransaction)db.exec('ROLLBACK TO record_user_cancel; RELEASE record_user_cancel');
    throw error;
  }
}
