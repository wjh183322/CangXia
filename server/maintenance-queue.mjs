import { inventoryStatus } from './maintenance-inventory.mjs';
import { sourceStateSql } from './download-resources.mjs';
export function downloadScope(id, workId) {
  if (id === workId) return 'media';
  if (id === 'audio:' + workId) return 'audio';
  if (id === 'hd:' + workId) return 'cover-hd';
  return null;
}
export const unsettled = (state) =>
  ['queued', 'running', 'paused', 'pausing', 'cancelling', 'awaiting-registration'].includes(state);
export function sharedRepairPeers(db, job) {
  return db
    .prepare(
      `SELECT DISTINCT p.job AS id,j.state FROM maintenance_queue_links s
    JOIN maintenance_queue_links p ON p.run=s.run AND p.work_id=s.work_id AND p.job<>s.job
    JOIN download_jobs j ON j.id=p.job WHERE s.job=? AND s.work_id=?`
    )
    .all(job.id, job.workId);
}
export const needsResourceWork = (peer) => unsettled(peer.state) && peer.state !== 'awaiting-registration';
// A scoped retry can repair a missing resource while an archive revision
// is pending. Keep that dependency on the linked job, including after restart.
const archiveIssue = i => i.scope === 'archive' && i.code === 'NAS_REGISTRATION_PENDING';
export function summarizeRepairJobs(result) {
  const jobs = result.jobs;
  const states = [...new Set(jobs.map((j) => j.state))];
  const active = states.some(unsettled);
  const state = result.registration ?? (result.issues?.some(archiveIssue) ? 'pending' : undefined);
  const registration = state === 'pending' && !active ? 'failed' : state;
  const failed = registration === 'failed' || states.some((s) => s !== 'complete' && !unsettled(s));
  return {
    ...result,
    ...(registration && { registration }),
    downloadState: states.length === 1 ? states[0] : 'mixed',
    fileStatus: active ? 'queued' : failed ? 'failed' : (result.verifiedFileStatus ?? 'complete'),
    repairable:
      !active &&
      (failed || result.verifiedFileStatus === 'pending') &&
      result.verifiedFileStatus !== 'blocked' &&
      result.sourceStatus !== 'unavailable' &&
      jobs.some((j) => j.state !== 'unavailable')
  };
}
export const repairScopeChanged='补齐范围或作品状态已变化，请重新检查并确认缺项。';
export const unavailableSourceReason='来源已确认不可用，已保留作品、归属及媒体。';
export function updateRepairJobs(db, job, inventory) {
  let displaced;
  const links = db.prepare('SELECT run,work_id FROM maintenance_queue_links WHERE job=?').all(job.id);
  for (const link of links) {
    const row = db
      .prepare('SELECT result FROM maintenance_items WHERE run=? AND work_id=?')
      .get(link.run, link.work_id);
    if (!row?.result) continue;
    const value = JSON.parse(row.result);
    const jobs = value.jobs ?? [
      { id: job.id, scope: downloadScope(job.id, job.workId), state: value.downloadState }
    ];
    const match = jobs.find((j) => j.id === job.id);
    // A reused queue ID cannot complete the earlier repair, even when
    // both instances are queued. A legacy report has no instance binding.
    const replaced=value.jobInstances && (link.work_id!==job.workId ||
      !job.instanceId || value.jobInstances[job.id]!==job.instanceId);
    if(replaced){
      displaced??=new Set();
      const peers=db.prepare(`SELECT l.job FROM maintenance_queue_links l JOIN download_jobs j ON j.id=l.job
        WHERE l.run=? AND l.work_id=? AND l.job<>? AND j.state='awaiting-registration'`);
      for(const row of peers.iterate(link.run,link.work_id,job.id))displaced.add(row.job);
    }
    if (match && (replaced || match.state !== job.state)) {
      match.state = replaced?'review':job.state;
      if(replaced){
        value.issues=[...(value.issues??[]),{code:'REPAIR_SCOPE_CHANGED',stage:'download',
          jobId:job.id,scope:match.scope,reason:repairScopeChanged}];
      }else if (inventory) {
        const status = inventoryStatus(inventory.issues);
        value.verifiedFileStatus =
          status === 'partial' ? 'pending' : status === 'checking' ? 'blocked' : 'complete';
        value.verified = inventory.verified;
        value.bytes = inventory.bytes;
        value.issues = [
          ...(value.issues ?? []).filter(
            (i) =>
              i.stage !== 'files' &&
              i.code !== 'NAS_MEDIA_SET_REVIEW' &&
              !(i.jobId === job.id && job.state === 'complete')
          ),
          ...inventory.issues
        ];
      }
      // A stopped job alone is not a source verdict. Only update the
      // bound follow-up when the work is still unavailable in this write.
      if (!replaced && job.state === 'unavailable' && value.jobInstances && value.atCheck?.workId === job.workId &&
          db.prepare(`SELECT ${sourceStateSql} AS state FROM works w WHERE w.id=?`).get(job.workId)?.state === 'unavailable') {
        value.sourceStatus = 'unavailable';
        value.issues = [
          ...(value.issues ?? []).filter(i => i.stage !== 'source'),
          { code: 'SOURCE_UNAVAILABLE', stage: 'source', reason: unavailableSourceReason }
        ];
      }
      const archive = value.issues?.some(archiveIssue);
      if (!replaced && inventory && (value.registration || archive)) {
        // A newer change may have arrived after publication but before the
        // final queue transaction. A valid JSON alone cannot close that work.
        const settled = inventory.registrationConfirmed && (!archive ||
          db.prepare(`SELECT 1 FROM archive_state a WHERE a.work_id=? AND a.completed=a.revision
            AND a.error IS NULL AND NOT EXISTS(
              SELECT 1 FROM read_finalizers f WHERE f.work_id=a.work_id AND f.status='pending'
            ) AND NOT EXISTS(
              SELECT 1 FROM archive_failures e WHERE e.work_id=a.work_id AND e.resolution IS NULL
            )`).get(link.work_id));
        value.registration = settled
          ? 'complete'
          : jobs.some((j) => unsettled(j.state))
            ? 'pending'
            : 'failed';
        if (value.registration === 'complete')
          value.issues = value.issues.filter(i => !archiveIssue(i));
      }
      db.prepare('UPDATE maintenance_items SET result=? WHERE run=? AND work_id=?').run(
        JSON.stringify(summarizeRepairJobs({ ...value, jobs, updatedAt:new Date().toISOString() })),
        link.run,
        link.work_id
      );
      db.prepare('UPDATE maintenance_runs SET version=version+1 WHERE id=?').run(link.run);
    }
    if (replaced || !unsettled(job.state))
      db.prepare('DELETE FROM maintenance_queue_links WHERE run=? AND work_id=? AND job=?').run(
        link.run,
        link.work_id,
        job.id
      );
  }
  return displaced;
}
