import { needsResourceWork, sharedRepairPeers, unsettled, updateRepairJobs } from './maintenance-queue.mjs';
import { saveInventoryState } from './maintenance-inventory.mjs';
import {sha256} from '../shared/content-hash.mjs';
import {failure} from './service-error.mjs';

// The queue may move between paused and queued many times before the first
// transfer. Resolve the exact approved resources, never the current work URLs.
export function decodeJob(db,id,body){
  const job=JSON.parse(body);
  if(!Object.hasOwn(job,'queuedPlan'))return job;
  const data=db.prepare('SELECT body FROM download_queued_plans WHERE job=?').get(id)?.body;
  const ref=job.queuedPlan;
  const plan=data && sha256(data)===ref?.digest ? JSON.parse(data) : null;
  if(!plan || job.id!==id || job.workId!==id || plan.id!==id || !job.instanceId ||
    plan.instanceId!==job.instanceId || !Array.isArray(plan.expected) || !plan.expected.length ||
    plan.expected.length!==ref.count || !plan.candidates || job.expected || job.candidates)
    throw failure(409,'NAS_QUEUE_PLAN_INVALID','下载清单与待处理任务不符，请核对任务。');
  delete job.queuedPlan;
  job.expected=plan.expected;
  job.candidates=plan.candidates;
  return job;
}

export function getJob(db, id) {
  const row = db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id);
  return row ? decodeJob(db,id,row.body) : null;
}

// Only a fresh admission may replace an already cancelled, unstarted job.
// It needs the old fence, never the former URLs or a fabricated fallback plan.
export function priorJob(db,id){
  try{return getJob(db,id);}
  catch(error){
    if(error.code!=='NAS_QUEUE_PLAN_INVALID')throw error;
    const row=db.prepare(`SELECT m.body FROM download_jobs j JOIN download_manifests m USING(id)
      WHERE j.id=? AND j.work_id=j.id AND m.work_id=j.id AND j.state='cancelled'`).get(id);
    const job=row&&JSON.parse(row.body);
    if(job?.state!=='cancelled'||job.cleanupPending||job.id!==id||job.workId!==id)throw error;
    return job;
  }
}
function writeJob(db, job, inventory, pendingBatch) {
  if (!['paused', 'pausing'].includes(job.state)) {
    delete job.manualHold;
    delete job.resumeAfterPause;
  }
  if (job.state !== 'awaiting-registration') delete job.registrationAssets;
  const statements=pendingBatch??{};
  statements.upsertJob??=db.prepare(
    'INSERT INTO download_jobs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state WHERE state<>excluded.state'
  );
  const jobChanged=statements.upsertJob.run(job.id, job.workId, job.state).changes;
  let body,plan;
  if(pendingBatch){
    // The caller has already frozen and validated all URLs. Both rows are
    // written inside this item's savepoint, including on disk-full errors.
    const {id,instanceId,expected,candidates}=job;
    plan=JSON.stringify({id,instanceId,expected,candidates});
    body=JSON.stringify({...job,expected:undefined,candidates:undefined,
      queuedPlan:{digest:sha256(plan),count:expected.length}});
  }else body=JSON.stringify(job);
  if(!jobChanged){
    // State changes already advance the work version via SQLite. Same-state manifest edits
    // can still alter legacy completion proof or whether this job can be reused.
    db.prepare(`UPDATE download_work_versions SET revision=revision+1 WHERE work_id=? AND (
      NOT EXISTS(SELECT 1 FROM download_manifests WHERE id=?) OR EXISTS(
        SELECT 1 FROM download_manifests WHERE id=? AND (
          (json_extract(body,'$.legacyTask') IS NOT NULL)<>? OR coalesce(json_extract(body,'$.cleanupPending'),0)<>?
          OR json_extract(body,'$.instanceId') IS NOT json_extract(?,'$.instanceId') OR (?='complete' AND body<>?))))`).run(job.workId,job.id,job.id,Number(!!job.legacyTask),Number(!!job.cleanupPending),body,job.state,body);
  }
  statements.upsertManifest??=db.prepare(
    'INSERT INTO download_manifests(id,work_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,hidden=0'
  );
  statements.upsertManifest.run(job.id, job.workId, body);
  if(plan){
    statements.insertPlan??=db.prepare('INSERT INTO download_queued_plans(job,body) VALUES(?,?)');
    statements.insertPlan.run(job.id,plan);
  }
  if (inventory) saveInventoryState(db, job.workId, inventory.issues);
  const displaced=updateRepairJobs(db, job, inventory);
  db.exec('UPDATE download_options SET revision=revision+1');
  return displaced;
}
export function putJob(db, job, inventory, pendingBatch) {
  // Capture the original approved group before recording this terminal transition removes its link.
  const waiting = unsettled(job.state)
    ? []
    : sharedRepairPeers(db, job).filter((peer) => peer.state === 'awaiting-registration');
  const displaced=writeJob(db, job, inventory, pendingBatch);
  if(displaced)for(const id of displaced)if(!waiting.some(row=>row.id===id))waiting.push({id});
  for (const { id } of waiting) {
    const peer = getJob(db, id);
    if (peer?.state !== 'awaiting-registration' || sharedRepairPeers(db, peer).some(needsResourceWork))
      continue;
    const verified =
      !displaced?.has(id) && inventory?.registrationConfirmed &&
      peer.registrationAssets?.length &&
      peer.registrationAssets.every((asset) => {
        const observed = inventory.resources.get(asset.id);
        return (
          observed?.sha256 === asset.sha256 &&
          observed.identity.dev === asset.identity.dev &&
          observed.identity.ino === asset.identity.ino
        );
      });
    peer.state = verified ? 'complete' : 'finalization-pending';
    peer.finalizationPending = !verified;
    peer.reason = verified
      ? null
      : {
          code: 'NAS_REGISTRATION_PENDING',
          message: '此范围的字节已保存；同一作品的归档登记尚未全部核实，请核对其他范围后重试。'
        };
    writeJob(db, peer, displaced?.has(id) ? undefined : inventory);
  }
}
export function fenceUnavailable(db, workId) {
  const entries = db
    .prepare(
      "SELECT m.id,m.body FROM download_manifests m JOIN download_jobs j ON j.id=m.id WHERE j.work_id=? AND j.state NOT IN ('complete','cancelled','cancelling','unavailable')"
    )
    .all(workId);
  for (const row of entries) {
    const job = decodeJob(db,row.id,row.body);
    job.state = 'unavailable';
    job.sourceFence = (job.sourceFence ?? 0) + 1;
    job.reason = {
      code: 'NAS_SOURCE_UNAVAILABLE',
      message: '来源不可用，已保留文件。重新核验为可访问后可手动重试。'
    };
    // All affected scopes are being fenced in this same transaction.
    writeJob(db, job);
  }
}
