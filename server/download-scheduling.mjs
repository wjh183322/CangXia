// Only cache a lower bound for potentially runnable rows. The actual tasks,
// peer dependencies and active exclusions are always read from this snapshot.
const eligible = `(j.state IN ('pausing','cancelling') OR
  (:paused=0 AND j.state IN ('queued','running') AND
    (:matching=0 OR j.id NOT GLOB 'hd:*' OR json_extract(m.body,'$.finalizationPending') IS 1)))
  AND j.work_id NOT IN (SELECT value FROM json_each(:active))`;
const beginning = -9223372036854775808n;
const end = 9223372036854775807n;

// data_version covers other connections. Local transitions that can introduce
// an earlier candidate advance this connection's rollback-safe TEMP counter.
// Completing a task or writing its byte progress needs no invalidation.
function observeQueue(db) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS cx_queue_epoch (id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL);
    INSERT OR IGNORE INTO cx_queue_epoch VALUES(1,0);
    CREATE TEMP TRIGGER IF NOT EXISTS cx_queue_add AFTER INSERT ON main.download_jobs
      BEGIN UPDATE cx_queue_epoch SET epoch=epoch+1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS cx_queue_change AFTER UPDATE OF id,work_id,state ON main.download_jobs
      WHEN NEW.id IS NOT OLD.id OR NEW.work_id IS NOT OLD.work_id
        OR NEW.state IN ('pausing','cancelling')
        OR (NEW.state IN ('queued','running') AND OLD.state NOT IN ('queued','running'))
      BEGIN UPDATE cx_queue_epoch SET epoch=epoch+1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS cx_queue_manifest_add AFTER INSERT ON main.download_manifests
      BEGIN UPDATE cx_queue_epoch SET epoch=epoch+1; END;
    CREATE TEMP TRIGGER IF NOT EXISTS cx_queue_manifest_move AFTER UPDATE ON main.download_manifests
      WHEN NEW.rowid<>OLD.rowid OR NEW.id IS NOT OLD.id
        OR (NEW.id GLOB 'hd:*' AND json_extract(NEW.body,'$.finalizationPending') IS 1
          AND json_extract(OLD.body,'$.finalizationPending') IS NOT 1)
      BEGIN UPDATE cx_queue_epoch SET epoch=epoch+1; END;
  `);
  // Touch main in this statement so its read snapshot is pinned before
  // checking data_version, even when the queue is empty in WAL mode.
  return db.prepare(`SELECT e.epoch,(SELECT data_version FROM pragma_data_version) AS version
    FROM temp.cx_queue_epoch e CROSS JOIN main.sqlite_schema s
    WHERE e.id=1 AND s.name='download_jobs' AND s.type='table'`);
}

export function createDownloadScheduler(db) {
  const stamp = db.isTransaction ? null : observeQueue(db);
  const first = db.prepare(`SELECT m.rowid AS position
    FROM download_manifests m CROSS JOIN download_jobs j ON j.id=m.id
    WHERE m.rowid>=:floor AND ${eligible} ORDER BY m.rowid LIMIT 1`);
  const sparse = db.prepare(`SELECT min(m.rowid) AS position
    FROM download_jobs j CROSS JOIN download_manifests m ON m.id=j.id WHERE ${eligible}`);
  const returning = db.prepare(`SELECT min(m.rowid) AS position
    FROM json_each(:prior) p CROSS JOIN download_jobs j ON j.work_id=p.value
    CROSS JOIN download_manifests m ON m.id=j.id WHERE ${eligible}`);
  for (const query of [first,sparse,returning]) query.setReadBigInts(true);
  const candidates = db.prepare(`
    SELECT j.id,j.work_id,
      m.rowid > (SELECT max(rowid) FROM download_manifests)/3 AS deep_queue,
      j.state IN ('queued','running') AND json_extract(m.body,'$.finalizationPending') IS 1 AS registration_only
    FROM download_manifests m CROSS JOIN download_jobs j ON j.id=m.id
    WHERE m.rowid >= :floor AND ${eligible}
    AND NOT (json_extract(m.body,'$.finalizationPending') IS 1 AND j.state IN ('queued','running') AND EXISTS (
      SELECT 1 FROM download_jobs p JOIN download_manifests pm ON pm.id=p.id
      WHERE p.work_id=j.work_id AND p.id<>j.id AND p.state IN ('queued','running')
        AND json_extract(pm.body,'$.finalizationPending') IS NOT 1
    ))
    -- A waiting HD repair must not let a later writer for the same work pass it.
    AND (:matching=0 OR j.state IN ('pausing','cancelling') OR NOT EXISTS (
      SELECT 1 FROM download_jobs h JOIN download_manifests hm ON hm.id=h.id
      WHERE h.id='hd:'||j.work_id AND h.work_id=j.work_id AND hm.rowid<m.rowid
        AND h.state IN ('queued','running') AND json_extract(hm.body,'$.finalizationPending') IS NOT 1
    ))
    ORDER BY m.rowid LIMIT 32
  `);

  // The cursor skipping waiting repairs must never hide them once the
  // single matcher becomes free. Keep the two lower bounds independent.
  const cursors = [];
  return (paused, activeWorkIds, matcherBusy=false) => {
    const matching=Number(matcherBusy);
    const previous=cursors[matching];
    const args = {paused,matching,active:JSON.stringify(activeWorkIds)};
    // A caller's uncommitted changes could still roll back. Do not publish
    // a cursor derived from such a transaction or interfere with its owner.
    if (!stamp || db.isTransaction) return candidates.all({...args,floor:beginning});
    db.exec('BEGIN');
    try {
      const {epoch,version} = stamp.get();
      const same = previous?.epoch===epoch && previous.version===version && previous.paused===paused;
      let floor = same ? previous.floor : beginning;
      // A formerly active work can become eligible without a database write.
      if (same && previous.active!==args.active && previous.active!=='[]') {
        const earlier=returning.get({...args,prior:previous.active}).position;
        if (earlier!=null && earlier<floor) floor=earlier;
      }
      // Do not exclude registration-only rows here: another task finishing
      // or changing its manifest can make them runnable again.
      const position = !same && (paused || previous?.deep)
        ? sparse.get(args).position : first.get({...args,floor})?.position;
      const rows = position==null ? [] : candidates.all({...args,floor:position});
      db.exec('COMMIT');
      cursors[matching] = {epoch,version,paused,active:args.active,floor:position ?? end,
        deep:rows.length===0 || !!rows[0].deep_queue};
      return rows;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  };
}
