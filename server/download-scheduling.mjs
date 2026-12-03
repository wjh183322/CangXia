export function createDownloadScheduler(db) {
  const candidates = db.prepare(`
    WITH ready AS NOT MATERIALIZED (
      SELECT id,work_id,state FROM download_jobs
      WHERE (state IN ('pausing','cancelling') OR
        (:paused=0 AND state IN ('queued','running')))
        AND work_id NOT IN (SELECT value FROM json_each(:active))
    )
    SELECT j.id,j.work_id,
      m.rowid > (SELECT max(rowid) FROM download_manifests)/3 AS deep_queue,
      j.state IN ('queued','running') AND json_extract(m.body,'$.finalizationPending') IS 1 AS registration_only
    FROM download_manifests m CROSS JOIN ready j ON j.id=m.id
    WHERE m.rowid >= CASE WHEN :seek THEN (
      SELECT min(e.rowid) FROM ready r CROSS JOIN download_manifests e ON e.id=r.id
    ) ELSE (SELECT min(rowid) FROM download_manifests) END
    AND NOT (json_extract(m.body,'$.finalizationPending') IS 1 AND j.state IN ('queued','running') AND EXISTS (
      SELECT 1 FROM download_jobs p JOIN download_manifests pm ON pm.id=p.id
      WHERE p.work_id=j.work_id AND p.id<>j.id AND p.state IN ('queued','running')
        AND json_extract(pm.body,'$.finalizationPending') IS NOT 1
    ))
    ORDER BY m.rowid LIMIT 32
  `);
  // Near the head, the ordered scan can stop immediately. After roughly a third of
  // the queue, finding the first ready row via the compact ID index costs less.
  // This hint only selects a query plan. Both bounds come from this read's snapshot.
  let seek = false;
  return (paused, activeWorkIds) => {
    const rows = candidates.all({ paused, active: JSON.stringify(activeWorkIds), seek: Number(seek || paused) });
    seek = rows.length === 0 || !!rows[0].deep_queue;
    return rows;
  };
}
