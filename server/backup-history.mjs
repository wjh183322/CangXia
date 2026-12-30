// A sighting records a manual decision at the time of a committed page.
// Current membership is shown separately and never changes this record.
import {failure} from './service-error.mjs';
import {trackingStatus} from './backup-results.mjs';

const invalid=()=>failure(400,'BACKUP_HISTORY_INVALID','请选择有效的备份记录和页码。');
const absent=()=>failure(404,'BACKUP_HISTORY_UNKNOWN','没有找到当前资料库和账号的这条备份记录。');
const pageSize=50;
function scope(db,libraryId,payload,keys){
  if(!payload || typeof payload!=='object' || Array.isArray(payload) ||
     Object.keys(payload).some(k=>!['planId','page',...keys].includes(k)))throw invalid();
  const {planId,page=1}=payload;
  if(typeof planId!=='string'||!planId||planId.length>64||!Number.isSafeInteger(page)||page<1||
     !Number.isSafeInteger(page*pageSize))throw invalid();
  const bound=db.prepare(`SELECT p.uid FROM backup_plans p JOIN library_identity l ON l.library_id=p.library_id
    JOIN source_account a ON a.uid=p.uid WHERE p.library_id=? AND p.id=?`).get(libraryId,planId);
  if(!bound)throw absent();
  return {planId,page,uid:bound.uid};
}

function requireRun(db,planId,runId){
  if(typeof runId!=='string'||!runId||runId.length>64)throw invalid();
  if(!db.prepare('SELECT 1 FROM backup_runs WHERE plan_id=? AND id=?').get(planId,runId))throw absent();
}

function sightingQuery(db,libraryId,payload){
  const {planId,page,uid}=scope(db,libraryId,payload,['runId','sourceId']);
  const {runId=null,sourceId=null}=payload;
  if(sourceId!==null && sourceId!=='total' && (typeof sourceId!=='string'||!/^folder:\d+$/.test(sourceId)))throw invalid();
  if(runId!==null)requireRun(db,planId,runId);
  const params=[planId],clauses=['r.plan_id=?'];
  if(runId){params.push(runId);clauses.push('r.id=?');}
  if(sourceId){params.push(sourceId);clauses.push('s.source_id=?');}
  const from=`FROM backup_runs r JOIN backup_removed_sightings s ON s.run_id=r.id WHERE ${clauses.join(' AND ')}`;
  return {planId,runId,sourceId,page,uid,params,from};
}

// Keep small and single-run queries on their existing synchronous path.
// The worker receives only validated identifiers and a page number.
export function largeSightingQuery(db,libraryId,payload){
  const {planId,runId,sourceId,page,params,from,uid}=sightingQuery(db,libraryId,payload);
  if(runId || !db.prepare('SELECT 1 '+from+' LIMIT 1 OFFSET 8191').get(...params))return;
  return {uid,input:{planId,sourceId,page}};
}

function rankSightings(db,{uid,runId,params,from,page}){
  const counts=db.prepare(runId?
    `SELECT count(*) total,count(DISTINCT s.identity) works,count(*) occurrences ${from}`:
    `SELECT count(*) total,count(DISTINCT identity) works,coalesce(sum(n),0) occurrences
    FROM (SELECT s.identity,count(*) n ${from} GROUP BY s.source_id,s.identity)`).get(...params);
  // One immutable record per round and source identity. Page the newest
  // records before joining current file identities or looking up membership.
  const ranking=runId?'1 rounds,s.observed_at firstAt,1 pos':`
    count(*) OVER grp rounds,min(s.observed_at) OVER grp firstAt,
    row_number() OVER (grp ORDER BY s.observed_at DESC,s.observation DESC) pos`;
  const keys=db.prepare(`WITH ranked AS (
      SELECT s.run_id,s.source_id,s.identity,s.observed_at,s.observation,${ranking} ${from}
        ${runId?'':'WINDOW grp AS (PARTITION BY s.source_id,s.identity)'}
    )
    SELECT run_id,source_id,identity,rounds,firstAt,CAST(observation AS TEXT) seq
    FROM ranked WHERE pos=1 ORDER BY observed_at DESC,observation DESC LIMIT ? OFFSET ?`)
    .all(...params,pageSize,(page-1)*pageSize);
  return {uid,counts:{...counts},keys};
}

export function sightingSnapshot(db,libraryId,input){
  return rankSightings(db,sightingQuery(db,libraryId,input));
}

// Only immutable keys and counts cross the worker boundary. Resolve the
// current membership and the source labels under the live grant on return.
export function removedSightings(db,libraryId,payload,prepared){
  const query=sightingQuery(db,libraryId,payload);
  const {planId,runId,sourceId,page,uid}=query;
  const {counts,keys,uid:owner}=prepared??rankSightings(db,query);
  if(owner!==uid || keys.length>pageSize)throw absent();
  const items=db.prepare(`SELECT s.run_id runId,s.source_id sourceId,w.work_id workId,
      c.value->>'rounds' rounds,c.value->>'firstAt' firstAt,s.observed_at lastAt,
      s.title,s.author,s.source_name sourceName,s.removal_version removalVersion,
      CASE WHEN w.live=0 THEN 'retired' WHEN m.work_id IS NOT NULL THEN 'restored'
        WHEN d.work_id IS NOT NULL THEN 'removed' ELSE 'absent' END currentState,
      d.version currentRemovalVersion
    FROM json_each(?) c CROSS JOIN backup_removed_sightings s ON s.run_id=c.value->>'run_id'
      AND s.source_id=c.value->>'source_id' AND s.identity=c.value->>'identity'
      AND CAST(s.observation AS TEXT)=c.value->>'seq'
    JOIN backup_runs r ON r.id=s.run_id AND r.plan_id=?
    JOIN backup_work_ids w ON w.identity=s.identity
    LEFT JOIN source_members m ON w.live=1 AND m.source_id=s.source_id AND m.work_id=w.work_id
    LEFT JOIN membership_removals d ON w.live=1 AND d.source_id=s.source_id AND d.work_id=w.work_id
    ORDER BY c.key`).all(JSON.stringify(keys),planId);
  if(items.length!==keys.length)throw absent();
  return {planId,runId,sourceId,page,pageSize,...counts,items};
}

// A row is an execution, not a download batch. A completed read can
// legitimately have zero candidates and still contain removed sightings.
export function backupRuns(db,libraryId,payload){
  const {planId,page}=scope(db,libraryId,payload,[]);
  const total=db.prepare('SELECT count(*) n FROM backup_runs WHERE plan_id=?').get(planId).n;
  const items=db.prepare(`WITH chosen AS MATERIALIZED (
      SELECT rowid seq,id runId,logical_time local,trigger,configuration,generation,state FROM backup_runs
        WHERE plan_id=? ORDER BY rowid DESC LIMIT ? OFFSET ?
    ) SELECT c.runId,c.local,c.trigger,c.configuration,c.generation,c.state,
      t.timezone timeZone,t.due_at dueAt,t.claimed_at claimedAt,t.coalesced,
      (SELECT count(*) FROM backup_run_sources x WHERE x.run_id=c.runId) sources,
      (SELECT count(*) FROM backup_source_progress p WHERE p.run_id=c.runId AND p.state='complete') finished,
      (SELECT count(*) FROM backup_source_progress p WHERE p.run_id=c.runId AND p.state='excluded') excluded,
      (SELECT count(*) FROM backup_removed_sightings s WHERE s.run_id=c.runId) sightings,
      (SELECT count(DISTINCT s.identity) FROM backup_removed_sightings s WHERE s.run_id=c.runId) removedWorks,
      b.items candidates
    FROM chosen c LEFT JOIN backup_timer_claims t ON t.run_id=c.runId
    LEFT JOIN backup_scope_sets b ON b.run_id=c.runId ORDER BY c.seq DESC`)
    .all(planId,pageSize,(page-1)*pageSize);
  return {planId,page,pageSize,total,items};
}

function runPage(db,libraryId,payload){
  const {planId,page}=scope(db,libraryId,payload,['runId']);
  const {runId}=payload;
  requireRun(db,planId,runId);
  return {planId,runId,page,pageSize};
}

export function backupRunSources(db,libraryId,payload){
  const range=runPage(db,libraryId,payload);
  const {runId,page}=range;
  const total=db.prepare('SELECT count(*) n FROM backup_run_sources WHERE run_id=?').get(runId).n;
  const items=db.prepare(`WITH steps AS MATERIALIZED (
      SELECT s.source_id,max(s.rowid) lastStep FROM backup_read_owners o
      JOIN read_steps s ON s.batch_id=o.batch_id WHERE o.run_id=? GROUP BY s.source_id
    )
    SELECT x.source_id sourceId,x.ordinal,p.state,coalesce(s.name,
      CASE WHEN x.source_id='total' THEN '总收藏' ELSE f.name END,x.source_id) name,
      b.started,s.mode,s.status readStatus,r.received,a.observed,
      (SELECT count(*) FROM backup_removed_sightings h WHERE h.run_id=x.run_id AND h.source_id=x.source_id) sightings
    FROM backup_run_sources x JOIN backup_source_progress p USING(run_id,source_id)
    JOIN backup_plans plan ON plan.id=x.plan_id
    LEFT JOIN read_sources f ON f.source_id=x.source_id AND f.uid=plan.uid
    LEFT JOIN steps ON steps.source_id=x.source_id LEFT JOIN read_steps s ON s.rowid=steps.lastStep
    LEFT JOIN read_batches b ON b.id=s.batch_id
    LEFT JOIN source_read_runs r ON r.job_id=s.id
    LEFT JOIN backup_releases a ON a.plan_id=x.plan_id AND a.step_id=s.id
    WHERE x.run_id=? ORDER BY x.ordinal LIMIT ? OFFSET ?`).all(runId,runId,pageSize,(page-1)*pageSize);
  return {...range,total,items};
}

const reasons=new Set(['cancelled','identity','removed','scope','decision','unavailable','media','batch',
  'removal','instance','manifest','authorization','registration','checking','status','changed','files','unauthorized']);
const states=new Set(['queued','link','review','excluded','verify','verified','register','repair','repairing']);
const queueStates=new Set(['queued','running','paused','pausing','awaiting-registration','failed','unavailable',
  'cancelled','cancelling','complete']);

// The frozen ordinal, including unsubmitted positions, is stable across
// transfers. Only the same live work AND matching job instance can link to
// the ordinary queue. Never return the manifest, receipt or instance token.
export function backupRunWorks(db,libraryId,payload){
  const range=runPage(db,libraryId,payload);
  const {runId,page}=range;
  const snapshot=db.prepare('SELECT items FROM backup_scope_sets WHERE run_id=?').get(runId);
  if(!snapshot)return {...range,frozen:false,total:0,items:[],counts:null};
  const {total:submitted,verified,excluded,review,pending,unsubmitted}=trackingStatus(db,runId);
  const counts={submitted,verified,excluded,review,pending,unsubmitted};
  const rows=db.prepare(`WITH chosen AS MATERIALIZED (
      SELECT t.position,o.identity,count(*) evidence FROM backup_scope_refs t
      JOIN backup_observations o ON o.seq=t.observation
      WHERE t.run_id=? AND t.position>=? AND t.position<? GROUP BY t.position,o.identity
    )
    SELECT c.position,c.evidence,w.work_id workId,v.title,i.state,i.reason,
      CASE WHEN w.live=1 AND m.work_id=w.work_id AND json_extract(m.body,'$.workId')=w.work_id
        AND json_extract(m.body,'$.instanceId')=coalesce(r.instance,i.instance_id)
        THEN j.state END queueState
    FROM chosen c JOIN backup_work_ids w ON w.identity=c.identity
    LEFT JOIN works v ON w.live=1 AND v.id=w.work_id
    LEFT JOIN backup_items i ON i.run_id=? AND i.identity=c.identity
    LEFT JOIN backup_repairs r ON r.run_id=i.run_id AND r.identity=i.identity
    LEFT JOIN download_jobs j ON j.id=v.id AND j.work_id=v.id
    LEFT JOIN download_manifests m ON m.id=j.id
    ORDER BY c.position`).all(runId,(page-1)*pageSize,page*pageSize,runId);
  const items=rows.map(({state,reason,queueState,...item})=>({...item,
    state:state===null?'unsubmitted':states.has(state)?state:'unknown',
    reason:reason===null?null:reasons.has(reason)?reason:'unknown',
    queueState:queueStates.has(queueState)?queueState:null}));
  return {...range,frozen:true,total:snapshot.items,counts,items};
}
