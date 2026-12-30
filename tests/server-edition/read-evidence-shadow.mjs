// Offline oracle, not a live queue producer. Reconstruct committed evidence
// independently of the generated fixture's expected IDs and presentation counts.
// History scans belong only in the rehearsal. The future online path records
// per-page deltas and a per-source release marker, never a full history scan.
import {contentHash} from '../../shared/content-hash.mjs';

const tag='fixture-evidence';
const key=(phase,id)=>tag+':'+phase+':'+id;
function page(db,id){
  return db.prepare(`SELECT job_id,input_cursor,received_count,ordered_refs,result,digest,abandoned
    FROM source_page_operations WHERE operation_id=?`).get(id);
}

// Reuse a fixture-only namespace in the existing test DB to exercise WAL,
// rollback and reopen without installing a schema or writing any user data.
export function capture(db,event){
  const {phase,operationId,stepId}=event;
  const stamp=phase==='page'?contentHash(page(db,operationId)):contentHash(event);
  db.prepare('INSERT INTO command_receipts VALUES(?,?,?,?)')
    .run(key(phase,operationId??stepId),tag,stamp,JSON.stringify(event));
}

class Uncertain extends Error {}
function requireEvidence(ok,reason='damaged'){
  if(!ok)throw new Uncertain(reason);
}
function evidence(db,phase,id,step){
  const row=db.prepare('SELECT result,digest FROM command_receipts WHERE operation_id=? AND account_id=?')
    .get(key(phase,id),tag);
  requireEvidence(row);
  const event=JSON.parse(row.result);
  requireEvidence(event?.phase===phase && event.stepId===step.id &&
    event.sourceId===step.source_id && event.mode===step.mode);
  if(phase==='page')requireEvidence(event.operationId===id && row.digest===contentHash(page(db,id)));
  else requireEvidence(event.outcome===step.outcome && row.digest===contentHash(event));
  return event;
}
function history(db,id,scope){
  const step=db.prepare(`SELECT s.*,b.uid,r.uid AS reader,r.generation,r.cursor,r.received,r.source_id AS origin
    FROM read_steps s JOIN read_batches b ON b.id=s.batch_id JOIN source_read_runs r ON r.job_id=s.id
    WHERE s.id=?`).get(id);
  requireEvidence(step && step.source_id===scope.sourceId && step.origin===step.source_id &&
    step.uid===scope.uid && step.reader===step.uid);
  return step;
}
function observed(db,step,priorToActivation=false){
  const claimed=db.prepare(`SELECT operation_id,ordered_refs,input_cursor,received_count,result,digest
    FROM source_page_operations WHERE job_id=? AND abandoned=0 AND result IS NOT NULL ORDER BY rowid`);
  const positions=new Map();
  let cursor='0',total=0,pages=0;
  for(const row of claimed.iterate(step.id)){
    // A pre-activation baseline predates the observer. Its original page
    // receipts, cursor chain, observed IDs and anchors must still agree.
    requireEvidence(/^[a-f0-9]{64}$/.test(row.digest));
    if(!priorToActivation)evidence(db,'page',row.operation_id,step);
    requireEvidence(row.input_cursor===cursor && Number.isSafeInteger(row.received_count) && row.received_count>=0);
    const refs=JSON.parse(row.ordered_refs);
    requireEvidence(Array.isArray(refs));
    let last=-1;
    for(const ref of refs){
      requireEvidence(typeof ref?.workId==='string' && /^\d+$/.test(ref.workId) &&
        Number.isInteger(ref.rank) && ref.rank>last && ref.rank<row.received_count);
      last=ref.rank;
      if(!positions.has(ref.workId))positions.set(ref.workId,total+ref.rank);
    }
    total+=row.received_count;
    cursor=JSON.parse(row.result)?.savedCursor;
    pages++;
  }
  requireEvidence(pages>0 && total===step.received && cursor===step.cursor);
  const items=db.prepare(`SELECT work_id,observed FROM source_read_items WHERE job_id=? AND observed IS NOT NULL`);
  let count=0;
  for(const item of items.iterate(step.id)){
    requireEvidence(positions.get(item.work_id)===item.observed);
    count++;
  }
  requireEvidence(count===positions.size);
  return positions;
}
function formal(db,step,priorToActivation=false){
  requireEvidence(['quick','full'].includes(step.mode) && !step.superseded &&
    ['end','matched'].includes(step.outcome) && ['complete','finalizing'].includes(step.status),'pending');
  if(!priorToActivation)return evidence(db,'accepted',step.id,step);
}
function validateAnchors(db,step,seen,previous){
  const expected=new Map();
  for(const id of seen.keys())expected.set(id,expected.size);
  if(step.outcome==='matched'){
    requireEvidence(previous && step.mode==='quick' && step.streak>=60 && step.streak_pages>=2 &&
      previous.get([...seen.keys()].at(-1))===step.last_anchor);
    let offset=expected.size;
    for(const [id,pos] of previous)if(pos>step.last_anchor){
      if(!expected.has(id))expected.set(id,offset);
      offset++;
    }
  }else requireEvidence(step.cursor===null);
  let count=0;
  for(const row of db.prepare('SELECT work_id,position FROM read_anchors WHERE run_id=?').iterate(step.id)){
    requireEvidence(expected.get(row.work_id)===row.position);
    count++;
  }
  requireEvidence(count===expected.size);
  return expected;
}
function baseline(db,step,scope){
  let child=step;
  const chain=[];
  while(child.anchor_run){
    const base=history(db,child.anchor_run,scope);
    requireEvidence(child.baseline_known && base.generation<child.generation && base.status==='complete');
    formal(db,base,base.generation<=scope.after);
    chain.push(base);
    if(base.outcome==='end')break;
    child=base;
  }
  requireEvidence(Boolean(step.baseline_known)===Boolean(chain.length));
  let previous=null;
  for(const base of chain.reverse()){
    const seen=observed(db,base,base.generation<=scope.after);
    previous=validateAnchors(db,base,seen,previous);
  }
  return {anchors:previous,generation:chain.at(-1)?.generation??0};
}

// A scheduled incremental read needs the original matching cursor chain
// and its full anchor order, including inherited positions.
export function verifiedAnchor(db,id,scope){
  const step=history(db,id,scope);
  if(step.status!=='complete')return false;
  const legacy=step.generation<=scope.after;
  formal(db,step,legacy);
  const previous=step.outcome==='matched'?baseline(db,step,scope).anchors:null;
  validateAnchors(db,step,observed(db,step,legacy),previous);
  return true;
}

function preview(db,stepId,scope){
  requireEvidence(scope && scope.uid && scope.libraryId && Number.isSafeInteger(scope.after) && scope.after>=0,'unauthorized');
  const {sourceId,uid,libraryId}=scope;
  requireEvidence(db.prepare('SELECT library_id FROM library_identity').get()?.library_id===libraryId &&
    db.prepare('SELECT uid FROM source_account WHERE profile_id IS NOT NULL').get()?.uid===uid,'identity');
  const folder=/^folder:\d+$/.test(sourceId);
  requireEvidence(sourceId==='total'||(folder&&db.prepare(
    'SELECT 1 FROM read_sources WHERE source_id=? AND uid=? AND added=1 AND missing=0').get(sourceId,uid)),'source');
  const step=history(db,stepId,scope);
  requireEvidence(step.generation>scope.after,'before-activation');
  if(step.mode==='sample')return {state:'sample',candidates:[]};
  const acceptance=formal(db,step);
  const seen=observed(db,step),prior=baseline(db,step,scope);
  if(step.status==='complete')validateAnchors(db,step,seen,prior.anchors);
  const earlier=db.prepare(`SELECT r.job_id,s.mode FROM source_read_runs r
    LEFT JOIN read_steps s ON s.id=r.job_id WHERE r.uid=? AND r.source_id=? AND r.generation<?
    ORDER BY r.generation`).all(uid,sourceId,step.generation);
  const first=prior.anchors===null;
  if(first)requireEvidence(folder && scope.newFolderStep===stepId && step.outcome==='end' &&
    earlier.every(r=>r.mode==='sample'),'needs-baseline');
  const previous=new Set(),introduced=new Set(),suspended=new Set();
  for(const row of earlier){
    const run=history(db,row.job_id,scope);
    if(run.mode==='sample'){
      if(run.generation<=Math.max(scope.after,prior.generation))continue;
      const sampled=observed(db,run);
      for(const item of db.prepare(`SELECT work_id FROM read_differences
        WHERE run_id=? AND kind IN ('front','fill','initial')`).iterate(run.id)){
        requireEvidence(sampled.has(item.work_id));
        introduced.add(item.work_id);
      }
    }else{
      const reliable=run.status==='complete' && !run.superseded && ['matched','end'].includes(run.outcome);
      if(reliable)requireEvidence(run.generation<=prior.generation);
      const bucket=reliable?previous:suspended;
      for(const item of db.prepare('SELECT work_id FROM source_read_items WHERE job_id=? AND observed IS NOT NULL')
        .iterate(run.id))bucket.add(item.work_id);
    }
  }
  const removed=new Set(db.prepare('SELECT work_id FROM membership_removals WHERE source_id=?').all(sourceId).map(r=>r.work_id));
  const visible=new Set(db.prepare('SELECT work_id FROM source_members WHERE source_id=?').all(sourceId).map(r=>r.work_id));
  const delta=new Map(db.prepare('SELECT work_id,kind FROM read_differences WHERE run_id=?').all(step.id)
    .map(r=>[r.work_id,r.kind]));
  const candidates=[],excluded={},review=[];
  const skip=reason=>{excluded[reason]=(excluded[reason]??0)+1;};
  for(const id of seen.keys()){
    if(removed.has(id)){skip(visible.has(id)?'restored':'removed');continue;}
    if(!visible.has(id)){review.push(id);continue;}
    if(first){candidates.push(id);continue;}
    if(prior.anchors.has(id)){skip('existing');continue;}
    if(previous.has(id)){skip('returned');continue;}
    if(suspended.has(id)){review.push(id);continue;}
    const change=delta.get(id);
    if(change==='front'||change==='fill'||(change==='initial'&&!prior.anchors.size)||
        (change==='returned'&&introduced.has(id)))candidates.push(id);
    else review.push(id);
  }
  return {state:'accepted',candidates,excluded,review,archivePending:acceptance.archivePending};
}

export function previewEvidence(db,stepId,scope){
  try{return preview(db,stepId,scope);}
  catch(error){
    if(error instanceof Uncertain)return {state:error.message,candidates:[]};
    throw error;
  }
}
