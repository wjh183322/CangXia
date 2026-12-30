import {serverSourceState} from '../shared/source-state.mjs';
import {knownKey} from './maintenance-inventory.mjs';
import {downloadScope} from './maintenance-queue.mjs';

const jobStates=new Set(['queued','paused','pausing','running','cancelling','cancelled','complete',
  'failed','review','waiting-auth','waiting-rate','finalization-pending','awaiting-registration','unavailable']);
const stages=new Set(['files','source','download','registration','cleanup','cover']);
const storageCodes=new Set(['ENOSPC','EDQUOT','EROFS','EIO','EMFILE','ENFILE','EACCES','EPERM',
  'EBUSY','NAS_FILE_MOVE_UNSUPPORTED','NAS_FILE_EXCHANGE_UNSUPPORTED','NAS_PATH_TOO_LONG','NAS_ARCHIVE_STALE',
  'NAS_REMOVAL_BUSY','CLEANUP_PENDING','LEGACY']);
const transferCodes=new Set(['NAS_MEDIA_FORMAT','NAS_MEDIA_UNAVAILABLE','NAS_MEDIA_TARGET','NAS_MEDIA_REDIRECTS',
  'NAS_HASH_MISMATCH','NAS_SOURCE_UNAVAILABLE','NAS_COVER_REJECTED','NAS_DOWNLOAD_STOP']);
const transient=new Set(['SOURCE_AUTH','SOURCE_ACCESS_DENIED','SOURCE_RATE_LIMITED','SOURCE_TIMEOUT','SOURCE_UNKNOWN']);
const natural=n=>Number.isSafeInteger(n) && n>=0;
const iso=value=>typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value ? value : null;
const known=(value,choices)=>choices.includes(value)?value:'unknown';
const list=value=>Array.isArray(value)?value:[];

// Conditions describe what must be checked. They do not grant retry authority.
function retryWhen(code,stage,state,step){
  if(state==='waiting-rate'||code==='SOURCE_RATE_LIMITED')return '等待平台限流解除后再核对。';
  if(state==='waiting-auth'||code==='SOURCE_AUTH'||code==='SOURCE_ACCESS_DENIED')return '核对资料库绑定账号并完成登录或人工验证。';
  if(stage==='registration' && (state==='unavailable'||code==='NAS_SOURCE_UNAVAILABLE'))
    return '先复查本地原件。文件和原任务身份相符时可离线登记。';
  if(state==='unavailable'||code==='SOURCE_UNAVAILABLE'||code==='NAS_SOURCE_UNAVAILABLE')return '保留本地文件，来源恢复可访问后再重试下载。';
  if(state==='review'||code==='NAS_HASH_MISMATCH'||code==='NAS_MEDIA_SET_REVIEW'||code==='NAS_FILE_REVIEW'||['CHECK_TARGET_CHANGED','REPAIR_SCOPE_CHANGED','SOURCE_CHANGED'].includes(code))
    return '重新检查并确认范围，不能沿用原选择。';
  if(['ENOSPC','EDQUOT'].includes(code))return '确认资料卷有足够可用空间后再整理。';
  if(code==='UNKNOWN'||code==='LEGACY')return '原因未确认，先重新检查当前问题。';
  if(stage==='cleanup')return step==='unowned'?'先核对陌生文件的归属，保留无法确认的文件。':'核对暂存目录、原任务和文件归属后再处理。';
  if(stage==='registration')return '核对资料卷、媒体和任务身份后再整理该件归档。';
  if(stage==='cover')return '重新加载同一版本的封面，仍失败时检查原文件。';
  if(stage==='source')return '确认来源账号及网络可用后重新核验。';
  if(stage==='download')return '核对原失败任务与来源状态，确认后重试。';
  if(code==='NAS_FILE_MISSING')return '重新检查缺项并确认资源范围。';
  return '先核对资料卷和文件身份，避免覆盖原文件。';
}

function archiveInfo(db,id,reasons){
  const state=db.prepare('SELECT revision,completed,error IS NOT NULL failed FROM archive_state WHERE work_id=?').get(id);
  const failures=db.prepare(`SELECT revision,stage,code,scope,occurrences,last_at FROM archive_failures
    WHERE work_id=? AND resolution IS NULL ORDER BY last_at DESC,id DESC LIMIT 21`).all(id);
  const pending=state && state.revision!==state.completed;
  return {
    state:failures.length || (pending && state.failed)?'failed':pending?'pending':state?'complete':'none',
    revision:state?.revision??null,completed:state?.completed??null,hasMore:failures.length>20,
    failures:failures.slice(0,20).map(row=>{
      const code=storageCodes.has(row.code)||Object.hasOwn(reasons,row.code)?row.code:'UNKNOWN';
      return {revision:row.revision,stage:known(row.stage,['guard','preparation','publication','recovery',
        'cleanup','verification','registration','legacy']),scope:known(row.scope,['storage','deferred','work']),
        code,occurrences:row.occurrences,lastAt:natural(row.last_at)?row.last_at:null,
        retryWhen:retryWhen(code,'registration')};
    })
  };
}

export function workDiagnostic(db,workId,account,work,{issue,cleanupIssue,describeJobs,reasons}){
  // Rebuild all levels from typed fields. In particular never spread a stored
  // check, original issue, task manifest or provider error into the export.
  function safeIssue(raw){
    const stage=stages.has(raw?.stage)?raw.stage:'files';
    const code=typeof raw?.code==='string' && Object.hasOwn(reasons,raw.code)?raw.code:'UNKNOWN';
    const key=typeof raw?.key==='string'?knownKey(raw.key):undefined;
    const item=code==='UNKNOWN'?{code,stage,reason:'未能识别该问题，请重新检查。'}:
      stage==='cleanup' && code==='NAS_CLEANUP_PENDING'?cleanupIssue(raw.cleanupStep):issue(code,stage,key);
    const scope=downloadScope(raw?.jobId,workId);
    if(scope){
      item.jobId=raw.jobId;
      item.scope=scope;
      if(jobStates.has(raw.jobState))item.jobState=raw.jobState;
      if(stage==='cleanup'&&raw.retryCleanup===true)item.retryCleanup=true;
    }else if(stage==='registration' && raw?.scope==='archive')item.scope='archive';
    item.retryWhen=retryWhen(code,stage,item.jobState,item.cleanupStep);
    return item;
  }
  function snapshot(value){
    const jobs=list(value?.jobs).flatMap(job=>{
      const scope=downloadScope(job?.id,workId);
      if(!scope)return [];
      return [{id:job.id,scope,state:jobStates.has(job.state)?job.state:'unknown'}];
    });
    return {
      issues:list(value?.issues).map(safeIssue),
      ...(jobs.length && {jobs}),
      ...(['pending','complete','failed'].includes(value?.registration) && {registration:value.registration}),
      fileStatus:known(value?.fileStatus,['complete','pending','blocked','failed','queued']),
      sourceStatus:known(value?.sourceStatus,['available','unavailable','unknown','unchecked']),
      ...(natural(value?.verified) && {verified:value.verified}),
      ...(natural(value?.bytes) && {bytes:value.bytes})
    };
  }
  const rows=db.prepare(`SELECT r.kind,r.created,r.version,r.state,i.result,i.target_version FROM maintenance_items i
    JOIN maintenance_runs r ON r.id=i.run WHERE i.work_id=? AND r.account=? AND i.result IS NOT NULL
    ORDER BY r.rowid DESC LIMIT 51`).all(workId,account);
  // Legacy snapshots can omit the ID. An explicit mismatch cannot supply
  // this work's evidence or the time of its original observation.
  const matches=value=>value?.workId===undefined || value.workId===workId;
  const checks=rows.slice(0,50).map(row=>{
      const stored=JSON.parse(row.result);
      const value=matches(stored)?stored:null;
      const observedAt=matches(value?.atCheck)?iso(value?.observedAt):null;
      const original=observedAt && value.atCheck && typeof value.atCheck==='object' && !Array.isArray(value.atCheck);
      return {
        kind:['files','source','repair','reconcile'].includes(row.kind)?row.kind:'check',
        time:row.created,version:row.version,state:known(row.state,['running','complete','paused','failed']),
        retired:row.target_version===0,observedAt,phase:original?'follow-up':observedAt?'observed':'legacy',
        ...(original && {atCheck:snapshot(value.atCheck),updatedAt:iso(value.updatedAt)}),
        ...snapshot(value)
      };
    });
  const assets=db.prepare(`SELECT a.key,m.size,m.sha256 FROM media_files m LEFT JOIN archive_assets a ON a.id=m.id
    WHERE m.work_id=?`).all(workId).map(a=>({key:knownKey(a.key),size:a.size,sha256:a.sha256}));
  const sourceStatus=serverSourceState(work);
  // Keep the job even when its manifest belongs elsewhere. Legacy flags
  // may lack identity fields, but a cause requires all three exact matches.
  const tasks=db.prepare(`SELECT j.id,j.state,
      json_extract(m.body,'$.finalizationPending')=1 AS register,
      json_extract(m.body,'$.cleanupPending')=1 AS cleanup,
      json_extract(m.body,'$.reason.cleanupStep') AS cleanupStep,
      CASE WHEN json_extract(m.body,'$.state')=j.state AND json_extract(m.body,'$.workId')=j.work_id
        AND json_extract(m.body,'$.id')=j.id THEN json_extract(m.body,'$.reason.code') END AS code
    FROM download_jobs j LEFT JOIN download_manifests m ON m.id=j.id AND m.work_id=j.work_id
      AND (json_type(m.body,'$.workId') IS NULL OR
        (json_type(m.body,'$.workId')='text' AND json_extract(m.body,'$.workId')=j.work_id))
      AND (json_type(m.body,'$.id') IS NULL OR
        (json_type(m.body,'$.id')='text' AND json_extract(m.body,'$.id')=j.id))
      AND (json_type(m.body,'$.state') IS NULL OR
        (json_type(m.body,'$.state')='text' AND json_extract(m.body,'$.state')=j.state))
    WHERE j.work_id=?`).all(workId);
  const causes=new Map(tasks.map(row=>[row.id,row.code]));
  const current=describeJobs(db,workId,tasks);
  const file=db.prepare('SELECT status FROM maintenance_file_state WHERE work_id=?').get(workId);
  if(file)current.push(issue(file.status==='partial'?'NAS_FILE_MISSING':'NAS_FILE_CHECK_REQUIRED','files'));
  if(['unknown','unavailable'].includes(sourceStatus))current.push(issue(sourceStatus==='unknown'?'SOURCE_UNKNOWN':'SOURCE_UNAVAILABLE','source'));
  const archive=archiveInfo(db,workId,reasons);
  if(archive.state==='failed'&&!current.some(i=>i.scope==='archive'))
    current.push({...issue('NAS_REGISTRATION_PENDING','registration'),scope:'archive'});
  const attempt=work.sourceAttempt;
  const checkedAt=iso(attempt?.checkedAt);
  const sourceAttempt=checkedAt && attempt.state==='unknown' ? {
    ...safeIssue({stage:'source',code:transient.has(attempt.code)?attempt.code:'SOURCE_UNKNOWN'}),checkedAt
  }:null;
  const live=current.map(raw=>{
    const item=safeIssue(raw);
    const cause=causes.get(item.jobId);
    if(typeof cause==='string' && (transferCodes.has(cause)||storageCodes.has(cause)||Object.hasOwn(reasons,cause))){
      item.causeCode=cause;
      item.retryWhen=retryWhen(cause,item.stage,item.jobState,item.cleanupStep);
    }
    if(sourceStatus==='available' && item.code==='NAS_DOWNLOAD_FAILED' && item.jobState==='unavailable')
      item.retryWhen='当前来源正常，原任务仍已停止。请在下载管理的“已失效”页核对并单独重试。';
    return item;
  });
  const sourceCheck=work.sourceStatus;
  const sourceEvidence=['platform','manual'].includes(sourceCheck?.method) && iso(sourceCheck.checkedAt)
    && ['available','unavailable'].includes(sourceCheck.state)
    ? {state:sourceCheck.state,method:sourceCheck.method,checkedAt:iso(sourceCheck.checkedAt)}:null;
  return {format:1,workId,sourceStatus,sourceEvidence,sourceAttempt,archive,assets,checks,hasMoreChecks:rows.length>50,stages:live};
}
