import {setImmediate as yieldTurn} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {contentHash} from '../shared/content-hash.mjs';
import {failure} from './service-error.mjs';

export const admissionThreshold=64;
const changed=()=>failure(409,'STALE_SELECTION','作品或选择已更新，请重新确认。');
const scopeNames=['unsaved','missing','repair','audio','repair-cover'];

export function admitBatch(db,query,scope,{operationId,account,selection,auth}) {
  if(!scopeNames.includes(scope)||!Number.isSafeInteger(query.count)||query.count<1)throw changed();
  db.prepare("INSERT INTO download_batches VALUES(?,?,?,?,?,?,'pending',?)").run(
    operationId,account,scope,JSON.stringify({...selection,admission:undefined}),JSON.stringify(auth),query.count,Date.now());
  // The catalogue predicate, version snapshot and normal operation receipt share one transaction.
  // Store compact IDs and version counters. Never copy 50,000 work JSON documents into a command.
  const inserted=db.prepare(`INSERT INTO download_batch_items(batch,work_id,version)
    SELECT ?,s.id,v.revision FROM (${query.sql}) s JOIN download_work_versions v ON v.work_id=s.id`)
    .run(operationId,...query.params).changes;
  if(inserted!==query.count)throw changed();
  db.exec('UPDATE download_options SET revision=revision+1');
  return {batchId:operationId,accepted:inserted,queued:0};
}

// Only the HTTPS wrapper catches this internal signal. No write is committed before prefetch.
export class AdmissionRefresh extends Error {
  constructor(ids,membership){super('Admission preview refresh');this.ids=ids;this.membership=membership;}
}

export const legacyCleanupProof=`CASE WHEN json_type(m.body,'$.expected')='array' AND json_extract(m.body,'$.auth.uid') IS NOT NULL
  THEN json_array(m.id,json_extract(m.body,'$.auth.uid'),json_extract(m.body,'$.expected')) END`;
export const legacyCleanupKey=proof=>proof?'legacy:'+contentHash(proof):null;

function bindLegacyCleanup(db,items,cleanupIds){
  const old=items.filter(item=>item.state==='pending-removal'&&(!cleanupIds[item.id]||cleanupIds[item.id].startsWith('legacy:')));
  if(!old.length)return;
  const proofs=new Map(db.prepare(`SELECT m.id,${legacyCleanupProof} AS proof
    FROM json_each(?) s JOIN download_manifests m ON m.id=s.value JOIN download_jobs j ON j.id=m.id
    WHERE json_extract(m.body,'$.instanceId') IS NULL AND j.state NOT IN ('complete','cancelled')`)
    .all(JSON.stringify(old.map(item=>item.id))).map(row=>[row.id,legacyCleanupKey(row.proof)]));
  const assigned={};
  for(const item of old){
    if(!proofs.has(item.id)||proofs.get(item.id)!==(cleanupIds[item.id]??null)){
      item.state='changed';item.reason='旧任务已替换，请重新确认。';delete cleanupIds[item.id];
    }else{
      assigned[item.id]=cleanupIds[item.id]=randomUUID();
      item.version++;
    }
  }
  const bindings=JSON.stringify(assigned);
  db.prepare(`UPDATE download_manifests AS m SET body=json_set(m.body,'$.instanceId',a.value)
    FROM json_each(?) a WHERE m.id=a.key`).run(bindings);
  db.prepare('UPDATE download_work_versions SET revision=revision+1 WHERE work_id IN (SELECT key FROM json_each(?))').run(bindings);
}

export function admitPreviewBatch(db,rows,scope,{operationId,account,auth,resolveMembers,classify,prepared,sameWork}) {
  const versions=db.prepare('SELECT work_id,revision FROM download_work_versions WHERE work_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(rows.map(row=>row.id)));
  const current=new Map(versions.map(row=>[row.work_id,row.revision]));
  const drifted=rows.filter(row=>row.version!==current.get(row.id)).map(row=>row.id);
  const changes=prepared?.changes??new Map();
  const todo=drifted.filter(id=>changes.get(id)?.version!==current.get(id));
  if(prepared&&todo.length>192)throw new AdmissionRefresh(todo);
  for(const updated of classify(db,todo))changes.set(updated.id,updated);
  const candidates=resolveMembers&&rows.filter(row=>row[scope]!=='skipped'||row.version!==current.get(row.id)).map(row=>row.id);
  const members=resolveMembers?.(candidates,current);
  const fixed={skipped:0,existing:0},items=[],cleanupIds={};
  for(const row of rows){
    let state=row[scope],reason=state==='changed'?'作品在预览期间多次变更，请重新确认。':null;
    if(members&&!members.has(row.id))state='skipped';
    else if(row.version!==current.get(row.id)){
      const updated=changes.get(row.id);
      state=updated?.[scope]??'skipped';
      const sameDownload=state==='pending'&&row[scope]==='pending'&&row.mediaDigest===updated.mediaDigest&&sameWork(row.id);
      const sameCleanup=state==='remove'&&row[scope]==='remove'&&row.cleanupId&&row.cleanupId===updated.cleanupId&&sameWork(row.id);
      if((state==='remove'&&!sameCleanup)||(state==='pending'&&!sameDownload)){
        state='changed';reason='作品、文件或旧任务在预览后变化，请重新确认。';
      }
    }
    if(state==='remove'&&row.cleanupId)cleanupIds[row.id]=row.cleanupId;
    if(state==='skipped'||state==='existing')fixed[state]++;
    else items.push({id:row.id,version:current.get(row.id)??row.version,state:state==='remove'?'pending-removal':state,reason});
  }
  if(!items.length)return {accepted:rows.length,queued:0,...fixed};
  bindLegacyCleanup(db,items,cleanupIds);
  const active=items.some(row=>row.state!=='changed');
  db.prepare('INSERT INTO download_batches VALUES(?,?,?,?,?,?,?,?)').run(operationId,account,scope,
    JSON.stringify({admission:fixed,cleanupIds}),JSON.stringify(auth),rows.length,active?'pending':'finished',Date.now());
  db.prepare(`INSERT INTO download_batch_items(batch,work_id,version,state,reason)
    SELECT ?,value->>'$.id',value->>'$.version',value->>'$.state',value->>'$.reason'
    FROM json_each(?) ORDER BY key`).run(operationId,JSON.stringify(items));
  db.exec('UPDATE download_options SET revision=revision+1');
  return {batchId:operationId,accepted:rows.length,queued:0,...fixed};
}

export function batchStatus(db,id,account) {
  const b=db.prepare('SELECT id,account,scope,total,state,selection FROM download_batches WHERE id=?').get(id);
  if(!b||(account!==undefined&&account!==b.account&&b.state!=='restore-auth'))throw changed();
  const counts=Object.fromEntries(db.prepare('SELECT state,count(*) AS n FROM download_batch_items WHERE batch=? GROUP BY state')
    .all(id).map(row=>[row.state,row.n]));
  const fixed=JSON.parse(b.selection).admission??{};
  return {id:b.id,scope:b.scope,total:b.total,state:b.state,pending:counts.pending??0,queued:counts.queued??0,
    pendingRemoval:counts['pending-removal']??0,existing:(counts.existing??0)+(fixed.existing??0),skipped:(counts.skipped??0)+(fixed.skipped??0),removed:counts.removed??0,changed:counts.changed??0,
    failed:counts.failed??0,cancelled:counts.cancelled??0};
}

export function batchList(db,audioOnly) {
  const family="scope "+(audioOnly?'=':'<>')+" 'audio'";
  return db.prepare(`SELECT id FROM download_batches WHERE ${family} AND (
    state IN ('pending','paused','waiting-auth','restore-auth') OR rowid IN
    (SELECT rowid FROM download_batches WHERE ${family} ORDER BY rowid DESC LIMIT 10)) ORDER BY rowid DESC`)
    .all().map(b=>batchStatus(db,b.id));
}

export function batchPage(db,{id,page=1},owner) {
  const status=batchStatus(db,id,owner.who.accountId);
  if(!Number.isSafeInteger(page)||page<1)throw changed();
  const items=db.prepare(`SELECT work_id AS workId,state,reason FROM download_batch_items WHERE batch=?
    AND state IN ('failed','changed') ORDER BY rowid LIMIT 50 OFFSET ?`).all(id,(page-1)*50);
  return {...status,page,items};
}

export function controlBatches(db,action,ids=null,audioOnly=false) {
  if(!['pause','resume','cancel'].includes(action))return 0;
  const allowed=action==='cancel'?"('pending','paused','waiting-auth','restore-auth')":"('pending','paused')";
  const q=ids===null?
    db.prepare("SELECT id FROM download_batches WHERE state IN "+allowed+(audioOnly?" AND scope='audio'":"")).all():
    ids.filter(id=>id.startsWith('batch:')).map(id=>({id:id.slice(6)}));
  let count=0;
  for(const {id} of q){
    if(action==='cancel')count+=db.prepare("UPDATE download_batch_items SET state='cancelled' WHERE batch=? AND state IN ('pending','pending-removal')").run(id).changes;
    db.prepare("UPDATE download_batches SET state=? WHERE id=? AND state IN "+allowed).run(
      action==='pause'?'paused':action==='resume'?'pending':'cancelled',id);
  }
  if(q.length)db.exec('UPDATE download_options SET revision=revision+1');
  return count;
}

// No source/network/file operation occurs during admission. Dispatch yields the NAS event
// loop between bounded writes. A row and its ordinary job are committed or rolled back together.
export async function dispatchBatches(store,{enqueue,classify,authorized,closed,wake}) {
  while(!closed()){
    await yieldTurn();
    if(closed())return;
    const batch=store.db.prepare(`SELECT * FROM download_batches WHERE state='pending'
      AND NOT (SELECT paused FROM download_options) ORDER BY rowid LIMIT 1`).get();
    if(!batch)return;
    const original=JSON.parse(batch.auth),{admission:compact,cleanupIds}=JSON.parse(batch.selection);
    store.withWrite(db=>{
      const auth=authorized(db,original);
      if(!auth){
        db.prepare("UPDATE download_batches SET state='waiting-auth' WHERE id=?").run(batch.id);
        db.exec('UPDATE download_options SET revision=revision+1');
        return;
      }
      const set=db.prepare("UPDATE download_batch_items SET state=?,reason=? WHERE batch=? AND work_id=? AND state IN ('pending','pending-removal')");
      // Each state has an index ordered by rowid within the batch. Merge the
      // two streams before joining versions, so only this slice is resolved.
      const items=db.prepare(`WITH first_items AS MATERIALIZED (
        SELECT rowid AS seq FROM download_batch_items WHERE batch=? AND state='pending'
        UNION ALL
        SELECT rowid AS seq FROM download_batch_items WHERE batch=? AND state='pending-removal'
        ORDER BY seq LIMIT 16
      )
      SELECT i.work_id,i.version,i.state,v.revision FROM first_items f
        CROSS JOIN download_batch_items i ON i.rowid=f.seq
        LEFT JOIN download_work_versions v ON v.work_id=i.work_id
        ORDER BY f.seq`).all(batch.id,batch.id);
      // One item per work in this batch. Classify the slice in the same
      // transaction as admission, and keep order and savepoints per work.
      const decisions = compact
        ? new Map(classify(db, items.map(row => row.work_id)).map(row => [row.id, row]))
        : null;
      // Share prepared statements, never row data or authorization. A new
      // transaction gets a fresh set even when it continues the same batch.
      const statements={};
      for(const row of items){
        let state='changed',reason='作品、文件或已有任务的版本已变化，请重新选择。';
        let dispatch=row.version===row.revision;
        if(compact){
          const current = decisions.get(row.work_id);
          const next = current?.[batch.scope] ?? 'skipped';
          if(row.state==='pending-removal'&&cleanupIds?.[row.work_id])dispatch=current?.cleanupId===cleanupIds[row.work_id];
          if(['skipped','existing'].includes(next)){state=next;reason=null;}
          dispatch=dispatch&&next===(row.state==='pending-removal'?'remove':'pending');
        }
        if(dispatch){
          db.exec('SAVEPOINT batch_item');
          try{
            const result=enqueue(db,[row.work_id],batch.scope,auth,statements);
            state=result.queued?'queued':result.existing?'existing':result.removed?'removed':'skipped';
            reason=null;
          }catch(error){
            // A whole-transaction rollback also removes this savepoint.
            if(!db.isTransaction)throw error;
            db.exec('ROLLBACK TO batch_item');
            if(!error.status && !error.code?.startsWith('NAS_') && !error.code?.startsWith('SOURCE_'))throw error;
            state='failed';reason='来源、文件或任务未通过核对，请重新选择。';
          }finally{if(db.isTransaction)db.exec('RELEASE batch_item');}
        }
        set.run(state,reason,batch.id,row.work_id);
      }
      if(!db.prepare("SELECT 1 FROM download_batch_items WHERE batch=? AND state IN ('pending','pending-removal') LIMIT 1").get(batch.id))
        db.prepare("UPDATE download_batches SET state='finished' WHERE id=?").run(batch.id);
      db.exec('UPDATE download_options SET revision=revision+1');
    });
    wake();
  }
}
