// Detached schema rehearsal only. Freeze the upper bound once per run.
export function freezeRound(db,run){
  db.prepare(`UPDATE backup_runs SET release_limit=coalesce(
    (SELECT max(seq) FROM backup_releases WHERE plan_id=backup_runs.plan_id),0)
    WHERE id=? AND release_limit IS NULL`).run(run);
}
// This is the observation set before applying manual decisions. A retained
// reference to a cancelled work must not become permission to dispatch it.
export function released(db,run,applyDecisions=false){
  return db.prepare(`SELECT o.seq FROM backup_runs r
    JOIN backup_plans p ON p.id=r.plan_id AND p.enabled=1 AND p.automatic=1 AND p.recovery_required=0
      AND p.authorization=r.authorization
    JOIN library_identity l ON l.library_id=p.library_id
    JOIN source_account account ON account.uid=p.uid AND account.profile_id IS NOT NULL
    JOIN backup_releases a ON a.plan_id=p.id AND a.seq<=r.release_limit
    JOIN backup_steps s ON s.plan_id=p.id AND s.step_id=a.step_id AND s.authorization=r.authorization
    JOIN backup_run_sources x ON x.run_id=r.id AND x.source_id=s.source_id AND x.generation=s.generation
    JOIN backup_sources g ON g.plan_id=p.id AND g.source_id=s.source_id AND g.generation=s.generation AND g.allowed=1
    JOIN backup_observations o ON o.plan_id=p.id AND o.step_id=s.step_id
    JOIN backup_work_ids w ON w.identity=o.identity AND w.live=1
    JOIN source_members m ON m.source_id=s.source_id AND m.work_id=w.work_id
    LEFT JOIN membership_removals d ON d.source_id=s.source_id AND d.work_id=w.work_id
    WHERE r.id=? AND r.state NOT IN ('cancelled','stopped','complete','review')
      AND (s.source_id='total' OR EXISTS(SELECT 1 FROM read_sources
        WHERE source_id=s.source_id AND uid=p.uid AND added=1 AND missing=0))
      AND coalesce(d.version,0)=o.removal_version AND s.origin<>'sample' AND o.kind IN ('front','fill','first') AND
      (?=0 OR (SELECT action FROM backup_decisions d WHERE d.uid=p.uid AND d.identity=o.identity
        AND d.scope='ordinary' ORDER BY seq DESC LIMIT 1)='allow') AND
      NOT EXISTS(SELECT 1 FROM backup_item_sources l WHERE l.observation=o.seq)
    ORDER BY x.ordinal,o.seq`).all(run,Number(applyDecisions)).map(row=>row.seq);
}
