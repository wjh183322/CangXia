// Internal admission only. No public route or timer calls this module.
// Ordinary previews do not authorize scheduled writes.
import {contentHash} from '../shared/content-hash.mjs';
import {candidateDigest,freeze,matchesSavedTarget,wantedResources} from './download-resources.mjs';
import {registeredAssetProof,withWorkFiles} from './files.mjs';
import {inspectInventory} from './maintenance-inventory.mjs';
import {isUuid} from './library.mjs';
import {removalOwnsFiles} from './removal.mjs';
import {failure} from './service-error.mjs';
import {decodeJob} from './download-records.mjs';

const positive=n=>Number.isSafeInteger(n)&&n>0;
const decimal=value=>typeof value==='string' && /^\d{1,40}$/.test(value);
const activeStates=new Set(['queued','running','paused','pausing','awaiting-registration']);
function requireMatch(valid){
  if(!valid)throw failure(409,'BACKUP_BLOCK_CONFLICT','备份范围或回执已变化，请重新核对。');
}

function observation({sourceId,generation,operationId,removalVersion}){
  requireMatch((sourceId==='total'||(typeof sourceId==='string'&&/^folder:\d{1,40}$/.test(sourceId))) &&
    positive(generation) && isUuid(operationId) && Number.isSafeInteger(removalVersion) && removalVersion>=0);
  return {sourceId,generation,operationId,removalVersion};
}

function mediaKey(plan,repairKeys){
  if(!Array.isArray(plan.expected)||!plan.expected.length)return null;
  const resources=[];
  for(const target of plan.expected){
    if(!target || !target.identity)return null;
    if(!!target.verifyOnly!==(repairKeys!==undefined && !repairKeys.has(target.key)))return null;
    const match=target.sourceIdentity?target.identity:candidateDigest(plan.candidates?.[target.key]??[]);
    if(!match)return null;
    resources.push([target.key,target.kind,target.identity,match]);
  }
  return contentHash(resources);
}

function snapshot(db,ids){
  const rows=db.prepare(`SELECT w.id,w.body,j.state,m.body manifest,
    EXISTS(SELECT 1 FROM removed_work_records r WHERE r.work_id=w.id) removed,
    EXISTS(SELECT 1 FROM media_files a WHERE a.work_id=w.id) hasFiles,
    EXISTS(SELECT 1 FROM file_commits f WHERE f.work_id=w.id AND
      (f.stage NOT IN ('registered','cleaned','cancelled') OR json_type(f.body,'$.discardPrevious') IS NOT NULL)) staging
    FROM json_each(?) s JOIN works w ON w.id=s.value
    LEFT JOIN download_jobs j ON j.id=w.id LEFT JOIN download_manifests m ON m.id=j.id`).all(JSON.stringify(ids));
  return new Map(rows.map(({id,body,state,manifest,removed,staging,hasFiles})=>{
    let media=null;
    try{media=mediaKey(freeze({...JSON.parse(body),id},false));}
    catch(error){if(!['NAS_MEDIA_SET_REVIEW','NAS_MEDIA_TARGET'].includes(error.code))throw error;}
    let job=null;
    if(manifest){
      try{job=decodeJob(db,id,manifest);}
      catch(error){if(error.code!=='NAS_QUEUE_PLAN_INVALID')throw error;}
    }
    return [id,{media,state,job,removed,staging,hasFiles}];
  }));
}

// The caller provides one entry per work, in evidence order. Identity is a
// durable incarnation, not the frequently changing download revision.
export function freezeBackupBlock(db,context,items){
  const {libraryId,uid,planId,runId,authorization,authEpoch,ordinal}=context;
  requireMatch([libraryId,planId,runId].every(isUuid)&&decimal(uid)&&positive(authorization)&&
    positive(authEpoch)&&Number.isSafeInteger(ordinal)&&ordinal>=0);
  requireMatch(Array.isArray(items)&&items.length>0&&items.length<=64);
  const ids=items.map(item=>item.id);
  requireMatch(ids.every(decimal)&&new Set(ids).size===ids.length);
  const rows=snapshot(db,ids);
  const selected=items.map(({id,identity,sources})=>{
    requireMatch(isUuid(identity)&&Array.isArray(sources)&&sources.length);
    const row=rows.get(id);
    const instance=row?.job?.instanceId;
    return {id,identity,sources:sources.map(observation),media:row?.media??null,
      instanceId:isUuid(instance)?instance:null};
  });
  const block={version:1,libraryId,uid,planId,runId,authorization,authEpoch,ordinal,items:selected};
  const digest=contentHash(block);
  return {...block,digest,operationId:contentHash(['backup',digest])};
}

function allowedSources(item,current,member){
  const allowed=new Set((current.sources??[]).map(s=>contentHash(observation(s))));
  const sources=new Set();
  for(const proof of item.sources){
    if(allowed.has(contentHash(proof)) && member(proof.sourceId,item.id,proof.removalVersion))
      sources.add(proof.sourceId);
  }
  return [...sources];
}

// A batch cancelled before dispatch has no download_jobs row. Read only
// the selected members, using the batch/item key, not the displayed totals.
// The desktop account column cannot establish a source account identity.
function batchControls(db,ids,uid){
  const rows=db.prepare(`SELECT i.work_id,
      max(i.state IN ('pending','pending-removal')) pending,
      max(i.state='cancelled' AND b.state='cancelled' AND json_extract(b.auth,'$.uid') IS ?) cancelled,
      max(i.state='cancelled') hasCancellation
    FROM download_batches b CROSS JOIN json_each(?) q
    CROSS JOIN download_batch_items i ON i.batch=b.id AND i.work_id=q.value
    WHERE b.scope<>'audio' AND b.state IN ('pending','paused','waiting-auth','restore-auth','cancelled') AND (
      (b.state IN ('pending','paused','waiting-auth','restore-auth') AND i.state IN ('pending','pending-removal'))
      OR (b.scope IN ('missing','unsaved','repair') AND b.state='cancelled' AND i.state='cancelled'))
    GROUP BY i.work_id`).all(uid,JSON.stringify(ids));
  return new Map(rows.map(row=>[row.work_id,row]));
}

// Bounded migration reader. An empty history is not consent. Keep both the
// batch signal and the per-job instance when old records disagree, and never
// copy an auth object, title, URL or credentials into a plan.
export function priorBackupControls(db,uid,after='',holes=false){
  requireMatch(db.isTransaction && decimal(uid) && (after===''||decimal(after)) &&
    db.prepare('SELECT 1 FROM source_account WHERE uid=?').get(uid));
  const rows=db.prepare(`SELECT w.id,j.work_id,j.state,m.work_id manifest_work,
      json_extract(m.body,'$.workId') target,json_extract(m.body,'$.id') job,
      json_extract(m.body,'$.state') recorded,json_extract(m.body,'$.instanceId') instance,
      json_extract(m.body,'$.auth.uid') owner,json_extract(m.body,'$.manualHold') held,
      json_extract(m.body,'$.legacyTask') legacy,json_extract(m.body,'$.cleanupPending') cleanup
    FROM works w LEFT JOIN download_jobs j ON j.id=w.id LEFT JOIN download_manifests m ON m.id=j.id
    WHERE ${holes?'w.id<=? AND NOT EXISTS(SELECT 1 FROM backup_work_ids k WHERE k.work_id=w.id AND k.live=1)':'w.id>?'}
    ORDER BY w.id LIMIT 256`).all(after);
  if(!rows.length)return [];
  const controls=batchControls(db,rows.map(row=>row.id),uid);
  return rows.map(row=>{
    const {id,state}=row;
    requireMatch(decimal(id));
    const prior=controls.get(id);
    const batch=prior?.cancelled?'cancelled':prior?.hasCancellation?'review':prior?.pending?'pending':null;
    const result={id,batch,job:null,instanceId:null};
    if(!state)return result;
    if(row.work_id!==id || row.manifest_work!==id || row.target!==id || row.job!==id ||
       row.owner!==uid || row.recorded!==state || !isUuid(row.instance) || row.legacy)
      return {...result,job:'review'};
    result.instanceId=row.instance;
    if(state==='cancelled'||state==='cancelling')result.job='cancelled';
    else if(row.cleanup)result.job='review';
    else if(activeStates.has(state))
      result.job=row.held?'held':['paused','pausing'].includes(state)?'paused':'active';
    else result.job=state==='complete'?'complete':'review';
    return result;
  });
}

function blockedRepair(item){
  if(item.repairBlock==='cancelled')return {id:item.id,action:'excluded',reason:'cancelled'};
  return {id:item.id,action:'review',reason:'decision'};
}

function decide(row,item,access,ctx){
  const {id}=item;
  const review=reason=>({id,action:'review',reason});
  const exclude=reason=>({id,action:'excluded',reason});
  if(!access)return exclude('scope');
  if(!row||access.id!==id||access.identity!==item.identity)return review('identity');
  if(row.removed)return exclude('removed');
  const {tracking}=ctx;
  const sources=allowedSources(item,access,ctx.member).filter(source=>!tracking||tracking.sources.includes(source));
  if(!sources.length)return exclude('scope');
  const {job,state}=row;
  if(access.decision==='cancelled'||state==='cancelled'||state==='cancelling')return exclude('cancelled');
  const inspectOnly=access.decision==='inspect';
  if(!inspectOnly && access.decision!=='allow')return review('decision');
  const info=ctx.rows.get(id);
  if(!info)return review('identity');
  if(info.status==='unavailable')return exclude('unavailable');
  if(!item.media || row.media!==item.media)return review('media');
  const controls=ctx.controls.get(id);
  if(controls?.pending)return review('batch');
  // A later active job may only be linked, never replaced or resumed.
  // A cancelled selection cannot authorize a new job or a partial repair.
  const repairBlock=controls?.hasCancellation?(controls.cancelled?'cancelled':'review'):inspectOnly?'review':null;
  if(controls?.hasCancellation && !state)return blockedRepair({id,repairBlock});
  if(removalOwnsFiles(ctx.db,id))return review('removal');
  // A queue ID is reusable. After admission even "no job" is an
  // observation, not permission to adopt whatever next occupies the ID.
  if(tracking){
    if(tracking.instanceId!==(job?.instanceId??null))
      return review('instance');
  }else if(item.instanceId && item.instanceId!==job?.instanceId)return review('instance');
  if(state && (!job||job.state!==state||job.workId!==id||job.id!==id||job.cleanupPending))
    return review('manifest');
  const result={id,sources,revision:info.version};
  if(state && (job.legacyTask||job.audioOnly||!isUuid(job.instanceId)))return review('instance');
  if(state && state!=='complete'){
    if(!activeStates.has(state))return review('instance');
    if(job.auth?.uid!==ctx.uid||job.auth.authEpoch!==ctx.authEpoch||job.auth.sessionKey!==ctx.sessionKey)return review('authorization');
    // A link to another round's active bounded repair must keep its
    // immutable verify-only mask. It never grants a fresh repair.
    const keys=tracking?.repairKeys??(access.repairKeys?new Set(access.repairKeys):undefined);
    let match;
    try{match=mediaKey(job,keys);}
    catch(error){if(error.code!=='NAS_MEDIA_TARGET')throw error;}
    if(!match||match!==item.media)return review('media');
    return {...result,action:'link',instanceId:job.instanceId,held:!!job.manualHold,
      ...(keys && {linkedKeys:[...keys]})};
  }
  if(tracking?.repairKeys && mediaKey(job,tracking.repairKeys)!==item.media)return review('media');
  if(row.staging)return review('registration');
  if(info.status==='checking')return review('checking');
  if(row.hasFiles||state==='complete'||info.status==='partial'||info.status==='complete')
    return {...result,action:'verify',instanceId:job?.instanceId??null,...(repairBlock&&{repairBlock})};
  if(inspectOnly)return review('decision');
  if(info.status!=='unsaved'||info.missing!=='pending')return review('status');
  return {...result,action:'candidate'};
}

// Only JSON copies parsed and recursively frozen here may reuse a digest.
// Mutable inputs still have to pass the full check at every boundary.
const verifiedManifests=new WeakSet(),outcomeDigests=new WeakMap();
function freezeJson(value){
  if(value && typeof value==='object'){
    for(const entry of Object.values(value))freezeJson(entry);
    Object.freeze(value);
  }
  return value;
}

function validManifest(block){
  const {operationId,digest,...body}=block;
  return body.version===1 && contentHash(body)===digest && operationId===contentHash(['backup',digest]);
}

export function readBackupManifest(text){
  const block=JSON.parse(text);
  if(!validManifest(block))return;
  verifiedManifests.add(freezeJson(block));
  return block;
}

export function readBackupReceipt(text){
  const result=freezeJson(JSON.parse(text));
  if(Array.isArray(result?.outcomes))outcomeDigests.set(result.outcomes,contentHash(result.outcomes));
  return result;
}

function checkBlock(block,receipt){
  requireMatch(verifiedManifests.has(block)||validManifest(block));
  if(receipt)requireMatch(['runId','ordinal','operationId','digest'].every(k=>receipt[k]===block[k]));
}

export function previewBackup(db,block,authority,receipt,classify,onlyId,tracking){
  checkBlock(block,receipt);
  // A prior receipt can acknowledge an existing operation only. Never
  // recompute actions on replay, even when the live queue has since changed.
  if(receipt)return {state:'recorded',items:[]};
  const deny={state:'unauthorized',items:[]};
  if(authority?.enabled!==true || !(authority.items instanceof Map) || !['libraryId','uid','planId','runId','authorization','authEpoch']
    .every(k=>authority[k]===block[k]))return deny;
  const bound=db.prepare(`SELECT library_id,uid,auth_epoch,paused,session_key FROM library_identity,source_account,
    download_options,download_auth WHERE profile_id IS NOT NULL AND length(session_key)>0`).get();
  if(!bound || bound.library_id!==block.libraryId || bound.uid!==block.uid || bound.auth_epoch!==block.authEpoch)return deny;
  const items=onlyId===undefined?block.items:block.items.filter(item=>item.id===onlyId);
  const ids=items.map(item=>item.id);
  const live=snapshot(db,ids);
  const rows=new Map(classify(db,ids).map(row=>[row.id,row]));
  const controls=batchControls(db,ids,bound.uid);
  const member=db.prepare(`SELECT 1 FROM source_members m LEFT JOIN membership_removals r USING(source_id,work_id)
    WHERE m.source_id=? AND m.work_id=? AND coalesce(r.version,0)=?
    AND (m.source_id='total' OR EXISTS(SELECT 1 FROM read_sources s
      WHERE s.source_id=m.source_id AND s.uid=? AND s.added=1 AND s.missing=0))`);
  const ctx={db,controls,rows,tracking,uid:bound.uid,authEpoch:bound.auth_epoch,sessionKey:bound.session_key,
    member:(key,id,version)=>member.get(key,id,version,bound.uid)};
  return {state:'preview',paused:!!bound.paused,
    items:items.map(item=>decide(live.get(item.id),item,authority.items.get(item.id),ctx))};
}

// Internal block commit only. Ledger methods must use the same connection
// and return synchronously. Dispatch is a separate, post-commit operation.
function syncResult(value){
  if(typeof value?.then==='function'){
    Promise.resolve(value).catch(()=>{});
    throw TypeError('Backup receipts must be synchronous');
  }
  return value;
}
export function stageBackup(db,block,ledger,{classify,account,enqueue}){
  requireMatch(db.isTransaction && Array.isArray(block.items) &&
    block.items.length>0 && block.items.length<=64 && new Set(block.items.map(i=>i.id)).size===block.items.length);
  const saved=syncResult(ledger.lookup(db));
  if(saved){
    requireMatch(saved.state==='staged' && typeof saved.outcomesDigest==='string' &&
      /^[0-9a-f]{64}$/.test(saved.outcomesDigest));
    return previewBackup(db,block,null,saved,classify);
  }
  const active=syncResult(ledger.authority(db));
  const user=account();
  if(user?.uid!==block.uid || !isUuid(user.authEpoch) || user.authEpoch!==active?.sourceEpoch)
    return {state:'unauthorized',items:[]};
  const result=previewBackup(db,block,active,null,classify);
  if(result.state!=='preview')return result;
  if(result.paused)return {state:'paused',items:[]};

  // A caller may handle an error inside a larger transaction. Even then,
  // no partial set of ordinary jobs can survive a failed journal write.
  db.exec('SAVEPOINT scheduled_admission');
  try{
    const items=result.items.map(row=>{
      if(row.action!=='candidate')return row;
      const created=enqueue(db,[row.id],'missing');
      requireMatch(created.queued===1 && created.jobId===row.id && !created.removed);
      const job=db.prepare(`SELECT json_extract(m.body,'$.instanceId') AS instanceId
        FROM download_jobs j JOIN download_manifests m ON m.id=j.id
        WHERE j.id=? AND j.work_id=? AND j.state='queued'`).get(row.id,row.id);
      requireMatch(isUuid(job?.instanceId));
      return {...row,action:'queued',instanceId:job.instanceId};
    });
    const receipt={state:'staged',runId:block.runId,ordinal:block.ordinal,operationId:block.operationId,
      digest:block.digest,outcomesDigest:contentHash(items)};
    const expected=contentHash(receipt);
    syncResult(ledger.record(db,receipt,items));
    const current=account();
    requireMatch(current?.uid===block.uid && current.authEpoch===active.sourceEpoch);
    const stored=syncResult(ledger.lookup(db));
    requireMatch(stored && contentHash(stored)===expected && contentHash(items)===receipt.outcomesDigest);
    db.exec('RELEASE scheduled_admission');
    return {state:'staged',items};
  }catch(error){
    if(db.isTransaction)db.exec('ROLLBACK TO scheduled_admission; RELEASE scheduled_admission');
    throw error;
  }
}

// Record only a freshly checked physical archive in the ordinary completion
// transaction. This cannot settle a read ticket or a scheduled result. The
// dispatcher must still recheck the source, instance, versions and every file.
export function recordFirstBackupArchive(db,job){
  db.prepare(`INSERT INTO archive_state(work_id,revision,completed)
    SELECT w.work_id,1,1
    FROM backup_work_ids w CROSS JOIN backup_items i ON i.identity=w.identity
    CROSS JOIN backup_runs r ON r.id=i.run_id
    CROSS JOIN backup_plans p ON p.id=r.plan_id AND p.authorization=r.authorization
    WHERE w.work_id=? AND w.live=1 AND i.owns_transfer=1 AND i.instance_id=? AND i.state='queued'
      AND r.state IN ('claimed','tracking') AND p.enabled=1 AND p.automatic=1 AND p.recovery_required=0
      AND NOT EXISTS(SELECT 1 FROM archive_retired_revisions WHERE work_id=w.work_id)
      AND NOT EXISTS(SELECT 1 FROM read_finalizers WHERE work_id=w.work_id AND status='pending')
      AND NOT EXISTS(SELECT 1 FROM archive_failures WHERE work_id=w.work_id AND resolution IS NULL)
    ON CONFLICT(work_id) DO NOTHING`).run(job.workId,job.instanceId);
}

// Resolve only the selected work while holding its normal file lock. Each
// read is a short transaction. No media request or DB write is performed.
export async function inspectBackup(context,block,id,access,signal){
  return inspectSelected(context,block,id,signal,db=>{
    const result=previewBackup(db,block,access(db),null,context.classify,id);
    return result.items[0]??{id,action:'excluded',reason:result.state};
  });
}

async function inspectSelected({library,store},block,id,signal,readCurrent,onMissing,publish,readOwner){
  signal.throwIfAborted();
  const selected=block.items.find(item=>item.id===id);
  requireMatch(selected);
  async function inspect(){
    const review=reason=>({id,action:'review',reason});
    const current=()=>{
      signal.throwIfAborted();
      store.layout.assertCurrent();
      return library.read(readCurrent,readOwner);
    };
    const before=current();
    if(before.action!=='verify')return before;
    if(store.cleanupFileCommits(id).length)return review('registration');
    const work=store.work(id);
    if(!work)return review('identity');
    const plan=freeze(work,false);
    if(mediaKey(plan)!==selected.media)return review('media');
    const scan=await inspectInventory({store,layout:store.layout,work,signal,wantedResources});
    const after=current();
    // A registration disappearing during inspection cannot widen a repair
    // to a whole-work transfer, even if the ordinary preview now says unsaved.
    if(after.action==='candidate')return review('changed');
    if(after.action!=='verify')return after;
    if(before.revision!==after.revision || before.instanceId!==after.instanceId ||
       store.cleanupFileCommits(id).length)return review('changed');
    if(scan.issues.some(issue=>issue.code!=='NAS_FILE_MISSING'))return review('files');
    const resources=store.resources(id);
    const missing=[];
    for(const target of plan.expected){
      const rows=resources.filter(r=>r.key===target.key);
      if(rows.length>1)return review('registration');
      const row=rows[0];
      if(row){
        const proof=registeredAssetProof(store.db,id,row);
        if(row.kind!==target.kind || !proof || !matchesSavedTarget(proof,target,plan.candidates[target.key]))
          return review('media');
      }
      if(!row || !scan.resources.has(row.id))missing.push(target.key);
    }
    if(missing.length){
      if(after.repairBlock)return blockedRepair(after);
      const gaps={...after,action:'repair',keys:missing};
      return onMissing?onMissing(gaps):gaps;
    }
    const archive=store.db.prepare('SELECT revision,completed,error FROM archive_state WHERE work_id=?').get(id);
    if(!scan.metadataVerified || !archive || archive.error || archive.revision!==archive.completed)
      return {...after,action:'register'};
    const files=[...scan.resources].sort(([a],[b])=>a<b?-1:a>b?1:0);
    return {...after,action:'verified',archiveRevision:archive.revision,filesDigest:contentHash(files)};
  }
  return withWorkFiles(store.layout,id,async()=>{
    const outcome=await inspect();
    return publish?publish(outcome):outcome;
  });
}

// The admission receipt stays immutable. A follow-up may only reference
// the exact instance and sources accepted there. A later ordinary repair
// for the same work is not evidence that this transfer succeeded.
function committed(db,block,id,ledger){
  const receipt=syncResult(ledger.lookup(db));
  requireMatch(receipt?.state==='staged');
  checkBlock(block,receipt);
  const items=syncResult(ledger.outcomes(db));
  requireMatch(Array.isArray(items) && items.length===block.items.length &&
    items.every((row,i)=>row.id===block.items[i].id) && (outcomeDigests.get(items)??contentHash(items))===receipt.outcomesDigest);
  const row=items.find(item=>item.id===id);
  requireMatch(row);
  return {row,operationId:contentHash(['backup-repair',block.operationId,receipt.outcomesDigest,id])};
}

function recordDigest({digest,...proof}){
  return contentHash(proof);
}

// A second receipt identifies the one bounded repair, independently of
// the original admission. No database lock is held across filesystem I/O.
// The optional proposal is internal, never taken from an HTTP request.
export async function reconcileBackup(context,block,id,ledger,signal,{proposal,save=false,readOwner}={}){
  const {library,classify,account,enqueue}=context;
  signal.throwIfAborted();
  const {row,operationId}=library.read(db=>committed(db,block,id,ledger),readOwner);
  if(['review','excluded'].includes(row.action))return row;
  requireMatch(['queued','link','verify'].includes(row.action) && Array.isArray(row.sources) &&
    (isUuid(row.instanceId)||(row.action==='verify' && row.instanceId===null)));
  const validate=proof=>requireMatch(proof?.id===id && proof.operationId===operationId &&
    proof.action==='repair' && proof.instanceId===row.instanceId &&
    Array.isArray(proof.keys) && proof.keys.length>0 && new Set(proof.keys).size===proof.keys.length &&
    Array.isArray(proof.sources) && proof.sources.length && proof.sources.every(s=>row.sources.includes(s)) &&
    proof.digest===recordDigest(proof));
  if(proposal!==undefined)validate(proposal);
  const approved=proposal?.digest;
  const review=reason=>({id,action:'review',reason});
  let repaired=false,sourceEpoch;
  function current(db){
    signal.throwIfAborted();
    requireMatch(committed(db,block,id,ledger).operationId===operationId);
    const child=syncResult(ledger.repair(db,operationId));
    const tracking={sources:row.sources,instanceId:row.instanceId};
    if(row.action==='link' && row.linkedKeys)tracking.repairKeys=new Set(row.linkedKeys);
    if(child){
      validate(child.proof);
      requireMatch(child.operationId===operationId && isUuid(child.instanceId) && child.instanceId!==row.instanceId &&
        child.digest===contentHash([child.proof.digest,child.instanceId]));
      if(approved){
        requireMatch(child.proof.digest===approved);
        return {id,action:'recorded',instanceId:child.instanceId};
      }
      repaired=true;
      tracking.instanceId=child.instanceId;
      tracking.sources=child.proof.sources;
      tracking.repairKeys=new Set(child.proof.keys);
    }else if(repaired)return review('changed');
    const active=syncResult(ledger.authority(db)),user=account();
    if(user?.uid!==block.uid || !isUuid(user.authEpoch) || active?.sourceEpoch!==user.authEpoch ||
       (sourceEpoch && sourceEpoch!==user.authEpoch))
      return {id,action:'excluded',reason:'unauthorized'};
    sourceEpoch=user.authEpoch;
    const result=previewBackup(db,block,active,null,classify,id,tracking);
    const item=result.items[0];
    if(!item)return {id,action:'excluded',reason:result.state};
    if(item.action==='candidate')return review('changed');
    if(approved && item.action==='verify' && result.paused)return {id,action:'paused'};
    return item;
  }
  function gapsFound(gaps){
    if(repaired)return review('files');
    const proof={...gaps,operationId};
    proof.digest=recordDigest(proof);
    if(!approved)return proof;
    if(approved!==proof.digest)return review('changed');
    // Still holding the work lock. Do not dispatch before the receipt
    // and the exact verify-only mask have committed together.
    return library.write(db=>{
      const live=current(db);
      if(live.action!=='verify')return live;
      if(live.repairBlock)return blockedRepair(live);
      if(live.revision!==proof.revision || live.instanceId!==proof.instanceId ||
         contentHash(live.sources)!==contentHash(proof.sources))return review('changed');
      const keys=new Set(proof.keys);
      const result=enqueue(db,[id],'repair',keys);
      requireMatch(result.queued===1 && result.jobId===id && !result.removed);
      const job=JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body);
      requireMatch(job.state==='queued' && job.workId===id && isUuid(job.instanceId) &&
        job.instanceId!==proof.instanceId && mediaKey(job,keys)===block.items.find(item=>item.id===id).media);
      const receipt={operationId,digest:contentHash([proof.digest,job.instanceId]),proof,instanceId:job.instanceId};
      const seal=contentHash(receipt);
      syncResult(ledger.recordRepair(db,receipt));
      const stored=syncResult(ledger.repair(db,operationId));
      requireMatch(stored && contentHash(stored)===seal && committed(db,block,id,ledger).operationId===operationId);
      const active=syncResult(ledger.authority(db)),user=account();
      requireMatch(user?.uid===block.uid && user.authEpoch===sourceEpoch && sourceEpoch===active?.sourceEpoch);
      signal.throwIfAborted();
      return {id,action:'queued',instanceId:job.instanceId};
    });
  }
  if(!save)return inspectSelected(context,block,id,signal,current,gapsFound,undefined,readOwner);
  requireMatch(!approved);
  const writer=resultPublisher(context,block,id,ledger,signal,row,operationId,current);
  return inspectSelected(context,block,id,signal,writer.read,gapsFound,writer.publish,readOwner);
}

// Bind a verified result to the versions which were observed under the work
// lock. The ledger supplies the run owner and the original connection, never
// an external path. Do not keep a write transaction open while hashing files.
function resultPublisher({library,store},block,id,ledger,signal,admission,operationId,current){
  const item=block.items.find(entry=>entry.id===id);
  const key={runId:block.runId,identity:item.identity,operationId};
  function previous(db){
    requireMatch(syncResult(ledger.ownsRun(db,block))===true);
    const record=syncResult(ledger.readResult(db,key));
    if(record)requireMatch(record.operationId===operationId && record.runId===block.runId &&
      record.identity===item.identity && positive(record.revision) && record.digest===recordDigest(record));
    return record;
  }
  function snapshot(db){
    const live=current(db);
    const repair=syncResult(ledger.repair(db,operationId));
    const versions=db.prepare(`SELECT v.revision files,a.revision archive,a.completed,
        a.error IS NOT NULL failed FROM download_work_versions v LEFT JOIN archive_state a USING(work_id)
        WHERE v.work_id=?`).get(id);
    // An older exclusion may already describe this exact file revision.
    // Record the newly confirmed cancellation once, without changing its reason.
    if(versions && live.action==='excluded' &&
       syncResult(ledger.cancellationSettled?.(db,repair?.instanceId??admission.instanceId))===true)
      versions.cancelled=true;
    return {live,versions:versions??null,repairInstance:repair?.instanceId??null,repairDigest:repair?.digest??null};
  }
  let prior,observed;
  function read(db){
    const last=previous(db);
    if(observed)requireMatch(prior?.digest===last?.digest);
    prior=last;
    const next=snapshot(db);
    if(observed?.live.action==='verify' && next.live.action==='verify' &&
       contentHash(next.versions)!==contentHash(observed.versions))return {id,action:'review',reason:'changed'};
    observed=next;
    return observed.live;
  }
  function publish(outcome){
    if(outcome.reason==='unauthorized' || outcome.reason==='changed')return outcome;
    signal.throwIfAborted();
    const {versions,repairInstance,repairDigest}=observed;
    if(outcome.action==='verified')requireMatch(versions && outcome.revision===versions.files &&
      outcome.archiveRevision===versions.archive && versions.completed===versions.archive && !versions.failed &&
      outcome.instanceId===(repairInstance??admission.instanceId) && !!outcome.filesDigest);
    const body={...key,workId:id,admissionInstance:admission.instanceId,repairInstance,repairDigest,versions,outcome};
    const revision=prior?.revision??0;
    if(prior && recordDigest({...body,revision})===prior.digest)return outcome;
    const record={...body,revision:revision+1};
    const digest=recordDigest(record);
    record.digest=digest;
    const expected=contentHash(observed);
    const recordResult=db=>{
      requireMatch(previous(db)?.digest===prior?.digest && contentHash(snapshot(db))===expected);
      syncResult(ledger.recordResult(db,record));
      requireMatch(previous(db)?.digest===digest && contentHash(snapshot(db))===expected);
      signal.throwIfAborted();
      return outcome;
    };
    // Writes via a second connection force a complete home index rebuild.
    // Only verified evidence uses the already pinned worker, never a repair.
    return outcome.action==='verified' && library.writeBackupResult
      ? library.writeBackupResult(store,recordResult)
      : library.write(recordResult);
  }
  return {read,publish};
}
