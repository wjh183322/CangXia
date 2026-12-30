import {createHash,createHmac} from 'node:crypto';
import {catalogueRevision} from './catalogue.mjs';
import {sourceStateSql} from './download-resources.mjs';
import {downloadScope} from './maintenance-queue.mjs';
import {failure} from './service-error.mjs';

// The old overview and the live list must use the same issue predicates.
// Facts are used only to detect changes. Never send raw manifest data,
// storage errors, paths or cover references to the renderer.
const awaitingRegistration = `EXISTS (SELECT 1 FROM download_manifests m WHERE m.id=download_jobs.id
  AND m.work_id=download_jobs.work_id AND json_extract(m.body,'$.finalizationPending')=1)`;
// A restored source does not reactivate its old job. Mirror jobIssues
// without treating a pending registration as a retryable media download.
const evidence = [
  ['files','work_id','status','maintenance_file_state'],
  ['cover','work_id','version','maintenance_cover_failures'],
  ['source','w.id','NULL',`works w WHERE (${sourceStateSql}) IN ('unavailable','unknown')`],
  ['registration','work_id','json_array(revision,completed,error)',
    'archive_state WHERE error IS NOT NULL AND revision<>completed'],
  ['registration','work_id','json_array(id,revision,stage,code,scope,occurrences,last_at)',
    'archive_failures WHERE resolution IS NULL'],
  ['registration','work_id','id',`download_jobs WHERE (state='finalization-pending' OR
    (state='unavailable' AND ${awaitingRegistration}))`],
  ['download','work_id','json_array(id,state)',`download_jobs WHERE (
    state IN ('failed','waiting-rate','waiting-auth','review') OR
    (state='unavailable' AND id IN (work_id,'audio:'||work_id,'hd:'||work_id)
      AND NOT ${awaitingRegistration} AND EXISTS (SELECT 1 FROM works w
        WHERE w.id=download_jobs.work_id AND (${sourceStateSql})='available')))`],
  ['cleanup','work_id',"json_array(id,json_extract(body,'$.reason.cleanupStep'))",
    "download_manifests WHERE json_extract(body,'$.cleanupPending')=1"]
];
// Keep the work range inside every UNION branch. Manifests are indexed by
// job, so drive their lookup from the indexed jobs in the same work range.
const cleanupSlice=`SELECT m.work_id,'cleanup',json_array(m.id,json_extract(m.body,'$.reason.cleanupStep'))
  FROM download_jobs j CROSS JOIN download_manifests m ON m.id=j.id AND m.work_id=j.work_id
  WHERE j.work_id BETWEEN :low AND :high AND json_extract(m.body,'$.cleanupPending')=1
  UNION ALL SELECT value->>0,'cleanup',value->>1 FROM json_each(:extra)`;
function rows(withFacts,bounded=false) {
  return evidence.map(([stage,id,fact,from])=>{
    if(bounded && stage==='cleanup')return cleanupSlice;
    const range=bounded ? (from.includes(' WHERE ')?' AND ':' WHERE ')+id+' BETWEEN :low AND :high' : '';
    return `SELECT ${id},'${stage}'${withFacts ? ','+fact : ''} FROM ${from}${range}`;
  }).join(withFacts ? ' UNION ALL ' : ' UNION ');
}
const countSql=`WITH issues(work,stage) AS (${rows(false)})
  SELECT stage,count(*) n FROM issues GROUP BY stage`;
export function problemCounts(db) {
  return Object.fromEntries(db.prepare(countSql).all().map(r=>[r.stage,r.n]));
}

const issueQuery=bounded=>`WITH evidence(work,stage,fact) AS (${rows(true,bounded)}),
  grouped AS (
    SELECT work,group_concat(DISTINCT stage ORDER BY stage) AS stages,
      json_group_array(json_array(stage,fact) ORDER BY stage,fact) AS proof
    FROM evidence GROUP BY work
  )
  SELECT g.work AS workId,g.stages,g.proof,v.revision AS workVersion,
    coalesce(f.status,'unrecorded') AS fileStatus,(${sourceStateSql}) AS sourceStatus,
    a.revision AS archiveRevision,a.completed AS archiveCompleted
  FROM grouped g CROSS JOIN works w ON w.id=g.work
  LEFT JOIN download_work_versions v ON v.work_id=g.work
  LEFT JOIN maintenance_file_state f ON f.work_id=g.work
  LEFT JOIN archive_state a ON a.work_id=g.work
  ORDER BY g.work`;
const currentSql=issueQuery(false),rangeSql=issueQuery(true);

const stages=['files','source','download','registration','cleanup','cover'];
const states=new Set(['queued','running','paused','pausing','cancelling','cancelled','awaiting-registration',
  'finalization-pending','failed','complete','review','waiting-rate','waiting-auth','unavailable']);
const fields=new Set(['page','stage','sourceStatus','fileStatus','version','revision','follow']);
const invalid=()=>failure(400,'INVALID_CHECK','检查范围或参数无效。');
const stale=()=>failure(409,'CHECK_CHANGED','当前问题已变化，请刷新并重新选择。');
const size=50;

function filters(input){
  if(!input || typeof input!=='object' || Array.isArray(input) ||
    Object.keys(input).some(k=>!fields.has(k)))throw invalid();
  const {page=1,stage='all',sourceStatus='all',fileStatus='all',follow=false}=input;
  if(!Number.isSafeInteger(page) || page<1 || page>10000000 || typeof follow!=='boolean' ||
    (stage!=='all' && !stages.includes(stage)) ||
    !['all','available','unavailable','unknown','unchecked'].includes(sourceStatus) ||
    !['all','partial','checking','unrecorded'].includes(fileStatus))throw invalid();
  return {page,stage,fileStatus,sourceStatus,follow};
}

function describePage(db,rows){
  const jobs=db.prepare('SELECT id,state FROM download_jobs WHERE work_id=? ORDER BY id');
  const details=db.prepare(`SELECT json_extract(w.body,'$.sourceStatus.method') method,
    json_extract(w.body,'$.sourceStatus.checkedAt') checkedAt,
    json_extract(w.body,'$.sourceAttempt.method') attemptMethod,
    json_extract(w.body,'$.sourceAttempt.checkedAt') attemptTime,
    EXISTS(SELECT 1 FROM archive_state WHERE work_id=w.id AND revision<>completed AND error IS NOT NULL)
      OR EXISTS(SELECT 1 FROM archive_failures WHERE work_id=w.id AND resolution IS NULL) AS failed
    FROM works w WHERE w.id=?`);
  return rows.map(row=>{
    const {workId,fileStatus,sourceStatus,workVersion,archiveRevision,archiveCompleted}=row;
    const codes={
      files:fileStatus==='partial'?'NAS_FILE_MISSING':'NAS_FILE_CHECK_REQUIRED',
      source:sourceStatus==='unavailable'?'SOURCE_UNAVAILABLE':'SOURCE_UNKNOWN',
      download:'NAS_DOWNLOAD_FAILED',registration:'NAS_REGISTRATION_PENDING',
      cleanup:'NAS_CLEANUP_PENDING',cover:'COVER_DISPLAY_FAILED'
    };
    const issues=stages.filter(s=>row.stages.includes(s)).map(stage=>({code:codes[stage],stage}));
    const detail=details.get(workId);
    const attempted=sourceStatus==='unknown' && detail.attemptMethod;
    const method=attempted?detail.attemptMethod:detail.method;
    const checkedAt=attempted?detail.attemptTime:detail.checkedAt;
    const archiveState=detail.failed?'failed':archiveRevision==null?'none':archiveRevision===archiveCompleted?'complete':'pending';
    return {
      workId,workVersion,fileStatus,sourceStatus,issues,archiveState,archiveRevision,
      sourceMethod:['manual','platform'].includes(method)?method:null,
      checkedAt:typeof checkedAt==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(checkedAt)?checkedAt:null,
      jobs:jobs.all(workId).flatMap(({id,state})=>{
        const scope=downloadScope(id,workId);
        return scope && states.has(state)?[{id,state,scope}]:[];
      })
    };
  });
}

function issueRows(db,sql,...params){
  const statement=db.prepare(sql);
  statement.setReturnArrays(true);
  return statement.iterate(...params);
}

function aggregate(db,input,selection,collect){
  const preflight=selection?selectionRange(input):null;
  // Only the private admission path may request IDs. A public preflight
  // returns a count, even when the selection spans every result page.
  const targets=preflight && collect ? [] : undefined;
  // Only a complete block of equally versioned, selected rows can skip
  // the second lookup. Keep the per-work version in the signed digest.
  const commonVersions=targets && [];
  let shared;
  const {page,stage,fileStatus,sourceStatus,follow}=filters(preflight?.range??input);
  const revision=catalogueRevision(db);
  if(input.revision!==undefined && input.revision!==revision)throw stale();
  const pendingArchive=db.prepare('SELECT count(*) n FROM archive_state WHERE revision<>completed').get().n;
  const hash=createHash('sha256');
  hash.update(JSON.stringify(['current',revision,pendingArchive,stage,fileStatus,sourceStatus]));
  const stageCounts={};
  let total=0,count=0,last=[],requested;
  function consume(rows){
    // Preserve the exact issueQuery field names and order in the signed
    // snapshot. Only the private SQLite-to-JS representation is positional.
    for(const [workId,stages,proof,workVersion,file,source,archiveRevision,archiveCompleted] of rows){
      hash.update(JSON.stringify({workId,stages,proof,workVersion,fileStatus:file,sourceStatus:source,archiveRevision,archiveCompleted}));
      total++;
      const present=stages.includes(',')?stages.split(','):[stages];
      for(const name of present)stageCounts[name]=(stageCounts[name]||0)+1;
      if((stage!=='all' && !present.includes(stage)) ||
        (fileStatus!=='all' && file!==fileStatus) ||
        (sourceStatus!=='all' && source!==sourceStatus))continue;
      if(preflight){
        const listed=preflight.selected.delete(workId);
        if(preflight.all!==listed){
          if(++count>preflight.confirmedCount)throw stale();
          if(targets){
            if(!/^\d{1,40}$/.test(workId) || !Number.isSafeInteger(workVersion) || workVersion<1)throw stale();
            if (targets.length % 512 === 0) shared=workVersion;
            else if (shared!==workVersion) shared=null;
            targets.push(workId);
            if (targets.length % 512 === 0) commonVersions.push(shared);
          }
        }
        continue;
      }
      if(count%size===0){
        last=[];
        if(count/size+1===page)requested=last;
      }
      // Do not retain native failure details while awaiting the next slice.
      last.push({workId,stages:present,workVersion,fileStatus:file,sourceStatus:source,archiveRevision,archiveCompleted});
      count++;
    }
  }
  function finish(db){
    const version=hash.digest('hex');
    if(preflight){
      if(preflight.selected.size || count!==preflight.confirmedCount)throw stale();
      return {revision,version,count,...(targets && {targets,commonVersions})};
    }
    const pages=Math.max(1,Math.ceil(count/size));
    if(!follow && page>pages)throw invalid();
    return {view:'current',revision,version,total,count,stageCounts,pendingArchive,
      page:Math.min(page,pages),pages,items:describePage(db,requested??last)};
  }
  return {consume,finish};
}

// This read-only preflight is deliberately separate from historical runs.
// A later command must resolve the selection again in its own transaction.
function selectionRange(input){
  if(!input || input.view!=='current' || typeof input.all!=='boolean' ||
    !Number.isSafeInteger(input.revision) || !Number.isSafeInteger(input.confirmedCount) || input.confirmedCount<1 ||
    typeof input.version!=='string' || !/^[0-9a-f]{64}$/.test(input.version) ||
    !Array.isArray(input.ids) || input.ids.length>10000 ||
    input.ids.some(id=>typeof id!=='string' || !/^\d{1,40}$/.test(id)))throw invalid();
  const {view,all,ids,confirmedCount,...range}=input;
  if('page' in range || 'follow' in range)throw invalid();
  const selected=new Set(ids);
  if(selected.size!==ids.length)throw invalid();
  return {range,selected,all,confirmedCount};
}

// Only plain, bounded query arguments are dispatched. The worker neither
// receives a lease proof nor signs data on behalf of the interactive user.
export function validateCurrentInput(input,selection){
  const range=selection?selectionRange(input).range:input;
  filters(range);
  if(range.revision!==undefined && !Number.isSafeInteger(range.revision))throw invalid();
  if(range.version!==undefined && (typeof range.version!=='string'||!/^[0-9a-f]{64}$/.test(range.version)))throw invalid();
}

export function currentSnapshot(db,input,selection,collect=false){
  validateCurrentInput(input,selection);
  const result=aggregate(db,input,selection,collect);
  result.consume(issueRows(db,currentSql));
  return result.finish(db);
}

// A short read transaction per range lets requests and renewals proceed.
// The caller must keep one data_version observer around the entire attempt.
export async function slicedCurrentSnapshot(read,input,selection,collect=false){
  validateCurrentInput(input,selection);
  const result=read(db=>aggregate(db,input,selection,collect));
  async function slices(table,visit){
    let cursor;
    do{
      await new Promise(resolve=>setImmediate(resolve));
      cursor=read(db=>{
        const where=cursor===undefined?'':'WHERE id>?';
        const ids=db.prepare(`SELECT id FROM ${table} ${where} ORDER BY id LIMIT 1024`)
          .all(...(cursor===undefined?[]:[cursor]));
        if(!ids.length)return;
        const high=ids.at(-1).id;
        visit(db,ids[0].id,high,ids);
        return ids.length===1024?high:undefined;
      });
    }while(cursor!==undefined);
  }

  // A historical manifest can refer to another work than its linked job.
  // Keep the original manifest attribution without building a map of every
  // ordinary cleanup item. Stop instead of silently truncating an anomaly.
  const extras=new Map();
  let exceptional=0,units=0;
  await slices('download_manifests',(db,low,high)=>{
    const rows=db.prepare(`SELECT m.work_id work,json_array(m.id,json_extract(m.body,'$.reason.cleanupStep')) fact
      FROM download_manifests m LEFT JOIN download_jobs j ON j.id=m.id
      WHERE m.id BETWEEN ? AND ? AND m.work_id IS NOT j.work_id
        AND json_extract(m.body,'$.cleanupPending')=1`).iterate(low,high);
    for(const {work,fact} of rows){
      units+=work.length+fact.length;
      if(++exceptional>512 || units>131072)
        throw failure(409,'CHECK_BUSY','清理记录的作品归属需要核对，请稍后重试。');
      if(!extras.has(work))extras.set(work,[]);
      extras.get(work).push([work,fact]);
    }
  });
  await slices('works',(db,low,high,ids)=>{
    const extra=extras.size ? JSON.stringify(ids.flatMap(({id})=>extras.get(id)??[])) : '[]';
    result.consume(issueRows(db,rangeSql,{low,high,extra}));
  });
  return read(result.finish);
}

export function finishCurrent(snapshot,input,owner,issue){
  const version=createHmac('sha256',owner.grant.proof)
    .update(JSON.stringify(['current',owner.who.accountId,snapshot.version])).digest('hex');
  if(input.version!==undefined && input.version!==version)throw stale();
  if(input.view==='current')return {count:snapshot.count};
  const items=snapshot.items.map(item=>({...item,issues:item.issues.map(i=>issue(i.code,i.stage))}));
  return {...snapshot,version,items};
}
