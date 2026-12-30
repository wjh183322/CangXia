import {sha256} from '../shared/content-hash.mjs';
import {isUuid} from './library.mjs';
import {SourceError} from './source-error.mjs';
import {currentHDCover,registeredAssetProof,registerLinkedMetadata} from './files.mjs';
import {matchesSavedTarget} from './download-resources.mjs';
import {downloadScope} from './maintenance-queue.mjs';
import {putJob} from './download-records.mjs';
import {verifyHDRegistration} from './downloads.mjs';

// A failed publication can leave verified bytes in place. The queue state
// alone never proves which instance, soundtrack or video those bytes belong to.
function verifiedTargets(db,workId,job,media){
  const scope=downloadScope(job.id,workId);
  if(!scope || !isUuid(job.instanceId) || job.filesComplete!==true || job.finalizationPending!==true ||
    job.manualHold || job.legacyTask || job.cleanupPending || !Array.isArray(job.completedKeys) ||
    !Array.isArray(job.expected) || !job.expected.length || !!job.hdInputs!==(scope==='cover-hd') ||
    !!job.audioOnly!==(scope==='audio'))return false;
  const done=new Set(job.completedKeys);
  if(done.size!==job.completedKeys.length || done.size!==job.expected.length || job.expected.some(t=>!t || !done.delete(t.key)))return false;
  const rows=new Map(media.map(row=>[row.key,row]));
  if(scope==='cover-hd'){
    if(!job.hdSources)return false;
    try{verifyHDRegistration(db,workId,job);}
    catch{return false;}
    const current=currentHDCover(db,workId);
    return !!current && rows.get(current.key)?.sha256===current.sha256;
  }
  return job.expected.every(target=>{
    if(scope==='audio' ? target.key!=='audio' : !/^(?:video|cover|image-\d{1,6})$/.test(target.key))return false;
    const row=rows.get(target.key);
    const urls=job.candidates?.[target.key];
    if(!row || !Array.isArray(urls))return false;
    const proof=registeredAssetProof(db,workId,row);
    try{return !!proof?.identity && matchesSavedTarget(proof,target,urls);}
    catch{return false;}
  });
}

// Keep the 0.4.61 digest for archives without registration jobs. Check the
// frozen resources at review and commit. Repeated file guards compare only
// the manifest digest, archive revision and registered media identities.
export function archiveStamp(db,workId,pending){
  const revision=db.prepare('SELECT revision FROM archive_state WHERE work_id=?').get(workId)?.revision??0;
  const jobs=db.prepare(`SELECT j.id,j.state,json_extract(m.body,'$.instanceId') instance,
    CASE WHEN j.state='finalization-pending' OR
      (j.state='unavailable' AND json_extract(m.body,'$.finalizationPending')=1) THEN m.body END manifest
    FROM download_jobs j LEFT JOIN download_manifests m ON m.id=j.id AND m.work_id=j.work_id
    WHERE j.work_id=? ORDER BY j.id`).all(workId);
  if(jobs.some(j=>!j.manifest && !['complete','cancelled','unavailable'].includes(j.state)))return;
  const media=db.prepare(`SELECT id,key,size,sha256 FROM archive_resources
    WHERE work_id=? AND key<>'metadata' ORDER BY id`).all(workId);
  if(!media.some(row=>row.key==='video'||row.key.startsWith('image-')))return;
  for(const row of jobs){
    const body=row.manifest;
    delete row.manifest;
    if(!body)continue;
    row.proof=sha256(body);
    if(pending){
      const job=JSON.parse(body);
      if(job?.id!==row.id || job.workId!==workId || job.state!==row.state ||
        !verifiedTargets(db,workId,job,media))return;
      pending.push(job);
    }
  }
  return {revision,digest:sha256(JSON.stringify([jobs,media]))};
}

// The file journal can change without changing the work version. Bind it
// separately from the job and media stamp, which must survive registration.
function pendingMetadata(db,workId,job){
  const rows=db.prepare(`SELECT id,resource_id,revision,stage,body FROM file_commits WHERE work_id=?
    AND (stage NOT IN ('registered','cancelled','cleaned') OR
      (stage='registered' AND json_type(body,'$.discardPrevious') IS NOT NULL)) LIMIT 2`).all(workId);
  if(rows.length!==1)return;
  const [row]=rows;
  if(!isUuid(row.id) || row.resource_id!==workId+':metadata')return;
  const body=JSON.parse(row.body);
  if(body?.kind!=='metadata' || body.key!=='metadata' ||
     body.jobId!==job.id || body.jobInstanceId!==job.instanceId)return;
  const old=body.previous;
  if(old===null){
    if(!['verified','placed'].includes(row.stage) || body.exchange)return;
  }else{
    const registered=row.stage==='registered';
    if(!old || old.missing!==false || old.superseded || !body.exchange ||
       (registered ? body.recoveredExchange!==true || body.discardPrevious!==true :
        !['swapping','placed'].includes(row.stage)))return;
    const asset=db.prepare("SELECT * FROM archive_resources WHERE id=? AND work_id=? AND key='metadata'")
      .get(row.resource_id,workId);
    const prior=asset && registeredAssetProof(db,workId,asset);
    const expected=registered?body:old;
    if(!prior?.identity || !expected.identity || asset.kind!=='metadata' || asset.mime!=='application/json' ||
       asset.relative_path!==old.relative || old.relative!==body.relative ||
       asset.revision!==(registered?row.revision:old.revision) || asset.size!==expected.size ||
       asset.sha256!==expected.sha256 || prior.mtimeNs!==expected.mtimeNs ||
       prior.identity.dev!==expected.identity.dev || prior.identity.ino!==expected.identity.ino)return;
  }
  return {digest:sha256(JSON.stringify(row)),commit:{
    id:row.id,workId,resourceId:row.resource_id,stage:row.stage,revision:row.revision,body
  }};
}

function pendingDisposal(db,workId){
  return db.prepare(`SELECT 1 FROM file_commits WHERE work_id=? AND stage='registered'
    AND json_type(body,'$.discardPrevious') IS NOT NULL LIMIT 1`).get(workId);
}

export function localArchive(db,result){
  const missing=result.issues.some(i=>i.code==='NAS_FILE_MISSING'&&i.key==='metadata');
  const pending=result.issues.some(i=>i.code==='NAS_REGISTRATION_PENDING');
  if(!pending && !missing)return null;
  const conflict=i=>i.stage==='files' && i.code==='NAS_FILE_REVIEW' && i.key==='metadata';
  if(result.issues.some(i=>i.stage==='cleanup'||i.stage==='download'||
    (i.stage==='registration'&&i.code!=='NAS_REGISTRATION_PENDING')||
    (i.stage==='files' && !conflict(i) && !(i.code==='NAS_FILE_MISSING'&&i.key==='metadata'))))return null;
  const jobs=[];
  const stamp=archiveStamp(db,result.workId,jobs);
  if(!stamp)return null;
  const journal=!missing && jobs.length===1 && pendingMetadata(db,result.workId,jobs[0]);
  // A swapped file conflicts with its old registration by design. No other
  // conflict, missing target or outstanding disposal gets this exception.
  const retiring=journal && journal.commit.stage==='registered';
  if(result.issues.some(conflict)!==!!(journal && !retiring && journal.commit.body.exchange))return null;
  if(!retiring && jobs.length && pendingDisposal(db,result.workId))return null;
  return {...stamp,missing,...(journal && {journal:journal.digest})};
}

// Called under the existing work lock. Recheck the original instance and
// the exact commit before removing a staging name and inside the write.
export function resumeLinkedMetadata(store,workId,proof,guard){
  function checked(db){
    guard(db);
    const jobs=[];
    const stamp=archiveStamp(db,workId,jobs);
    const journal=stamp && jobs.length===1 && pendingMetadata(db,workId,jobs[0]);
    if(!journal || journal.digest!==proof.journal || stamp.revision!==proof.revision ||
       stamp.digest!==proof.digest)throw new SourceError('NAS_ARCHIVE_STALE','原任务的归档登记已变化，请重新检查。');
    return journal.commit;
  }
  return registerLinkedMetadata({store,workId,commit:checked(store.db),guard:checked,afterRegistration:guard});
}

// Run only inside the final maintenance write, after fresh file and JSON
// verification. A mismatch rolls back every queue update for the work.
export function settleRegistration(db,result,proof){
  const jobs=[];
  const stamp=archiveStamp(db,result.workId,jobs);
  if(!stamp || stamp.revision!==proof.revision || stamp.digest!==proof.digest)return false;
  if(jobs.length && pendingDisposal(db,result.workId))return false;
  const ids=new Set(jobs.map(job=>job.id));
  if(result.issues.some(i=>i.stage==='registration'&&!ids.has(i.jobId)))return false;
  for(const job of jobs){
    job.finalizationPending=false;
    job.state='complete';
    job.reason=null;
    putJob(db,job);
  }
  result.issues=result.issues.filter(i=>i.stage!=='registration');
  result.fileStatus='complete';
  result.repairable=false;
  return true;
}
