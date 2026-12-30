-- Scheduled backup remains disabled until explicit enrollment.
-- Only identity and evidence live here. No provider credentials or URLs.

CREATE TABLE backup_plans (
 id TEXT PRIMARY KEY, library_id TEXT NOT NULL, uid TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0), authorization INTEGER NOT NULL CHECK(authorization>0),
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN(0,1)),
 automatic INTEGER NOT NULL DEFAULT 0 CHECK(automatic IN(0,1)),
 recovery_required INTEGER NOT NULL DEFAULT 1 CHECK(recovery_required IN(0,1)),
 activated_after INTEGER NOT NULL CHECK(activated_after>=0),
 scope TEXT NOT NULL CHECK(scope IN('total','all','folders','selected')),
 timezone TEXT NOT NULL, local_time TEXT NOT NULL, next_at INTEGER, next_local TEXT,
 CHECK((next_at IS NULL)=(next_local IS NULL))
) STRICT;
CREATE TABLE backup_sources (
 plan_id TEXT NOT NULL REFERENCES backup_plans, source_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),
 allowed INTEGER NOT NULL CHECK(allowed IN(0,1)), first_step TEXT REFERENCES read_steps,
 PRIMARY KEY(plan_id,source_id,generation)
) STRICT;
CREATE UNIQUE INDEX one_enabled_source ON backup_sources(plan_id,source_id) WHERE allowed=1;
CREATE TABLE backup_runs (
 id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES backup_plans,
 trigger TEXT NOT NULL CHECK(trigger IN('timer','manual')), logical_time TEXT NOT NULL,
 configuration INTEGER NOT NULL, authorization INTEGER NOT NULL,
 boot TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0), state TEXT NOT NULL,
 release_limit INTEGER CHECK(release_limit>=0),
 UNIQUE(plan_id,trigger,logical_time), UNIQUE(id,plan_id)
) STRICT;
CREATE TABLE backup_timer_claims (
 run_id TEXT PRIMARY KEY REFERENCES backup_runs, timezone TEXT NOT NULL,
 due_at INTEGER NOT NULL, claimed_at INTEGER NOT NULL CHECK(claimed_at>=due_at),
 coalesced INTEGER NOT NULL CHECK(coalesced>=0)
) STRICT;
CREATE TABLE backup_run_sources (
 run_id TEXT NOT NULL, plan_id TEXT NOT NULL, source_id TEXT NOT NULL, generation INTEGER NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 PRIMARY KEY(run_id,source_id), UNIQUE(run_id,ordinal),
 FOREIGN KEY(run_id,plan_id) REFERENCES backup_runs(id,plan_id),
 FOREIGN KEY(plan_id,source_id,generation) REFERENCES backup_sources
) STRICT;
-- The snapshot is immutable. Only the progress of the captured sources changes.
CREATE UNIQUE INDEX backup_active_claim ON backup_runs((1)) WHERE state='claimed';
CREATE TABLE backup_source_progress (
 run_id TEXT NOT NULL, source_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN('waiting','assigned','complete','excluded')),
 PRIMARY KEY(run_id,source_id),
 FOREIGN KEY(run_id,source_id) REFERENCES backup_run_sources
) STRICT;
CREATE TRIGGER backup_source_progress_insert BEFORE INSERT ON backup_source_progress WHEN
 NEW.state<>'waiting' OR EXISTS(SELECT 1 FROM backup_source_progress
   WHERE run_id=NEW.run_id AND source_id=NEW.source_id)
BEGIN SELECT RAISE(ABORT,'duplicate source progress'); END;
CREATE TRIGGER backup_source_progress_fixed BEFORE UPDATE ON backup_source_progress WHEN
 NEW.run_id<>OLD.run_id OR NEW.source_id<>OLD.source_id OR
 (OLD.state IN ('complete','excluded') AND OLD.state<>NEW.state)
BEGIN SELECT RAISE(ABORT,'settled backup source'); END;
CREATE TABLE backup_read_owners (
 batch_id TEXT PRIMARY KEY REFERENCES read_batches, run_id TEXT NOT NULL REFERENCES backup_runs
) STRICT;

-- References survive deletion. A reused numeric ID cannot revive a prior
-- identity, including on SQLite REPLACE with recursive triggers disabled.
CREATE TABLE backup_work_ids (
 identity TEXT PRIMARY KEY, work_id TEXT NOT NULL, live INTEGER NOT NULL DEFAULT 1 CHECK(live IN(0,1))
) STRICT;
CREATE UNIQUE INDEX current_backup_work ON backup_work_ids(work_id) WHERE live=1;
CREATE TRIGGER backup_retire_delete AFTER DELETE ON works BEGIN
 UPDATE backup_work_ids SET live=0 WHERE work_id=OLD.id AND live=1;
END;
CREATE TRIGGER backup_retire_replace AFTER INSERT ON works BEGIN
 UPDATE backup_work_ids SET live=0 WHERE work_id=NEW.id AND live=1;
END;
CREATE TRIGGER backup_retire_rekey AFTER UPDATE OF id ON works WHEN OLD.id<>NEW.id BEGIN
 UPDATE backup_work_ids SET live=0 WHERE work_id IN(OLD.id,NEW.id) AND live=1;
END;
CREATE TABLE backup_steps (
 plan_id TEXT NOT NULL, step_id TEXT NOT NULL REFERENCES read_steps,
 source_id TEXT NOT NULL, generation INTEGER NOT NULL, authorization INTEGER NOT NULL,
 origin TEXT NOT NULL CHECK(origin IN('manual','scheduled','sample')),
 PRIMARY KEY(plan_id,step_id),
 FOREIGN KEY(plan_id,source_id,generation) REFERENCES backup_sources
) STRICT;
CREATE TABLE backup_observations (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 plan_id TEXT NOT NULL, step_id TEXT NOT NULL, operation_id TEXT NOT NULL REFERENCES source_page_operations,
 identity TEXT NOT NULL REFERENCES backup_work_ids, position INTEGER NOT NULL CHECK(position>=0),
 kind TEXT NOT NULL CHECK(kind IN('front','fill','first','sample','returned','restored','removed','existing','review')),
 removal_version INTEGER NOT NULL CHECK(removal_version>=0),
 FOREIGN KEY(plan_id,step_id) REFERENCES backup_steps,
 UNIQUE(plan_id,step_id,identity), UNIQUE(seq,identity)
) STRICT;
CREATE INDEX backup_observations_work ON backup_observations(identity,plan_id,seq);
CREATE INDEX backup_observations_by_kind ON backup_observations(plan_id,step_id,kind);
CREATE TABLE backup_removed_sightings (
 run_id TEXT NOT NULL REFERENCES backup_runs, source_id TEXT NOT NULL, identity TEXT NOT NULL,
 observation INTEGER NOT NULL, observed_at TEXT NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL, source_name TEXT NOT NULL,
 page_id TEXT NOT NULL REFERENCES source_page_operations, removal_version INTEGER NOT NULL CHECK(removal_version>0),
 PRIMARY KEY(run_id,source_id,identity),
 FOREIGN KEY(run_id,source_id) REFERENCES backup_run_sources(run_id,source_id),
 FOREIGN KEY(observation,identity) REFERENCES backup_observations(seq,identity)
) STRICT;
-- One monotonic release per source step. A late confirmation remains eligible
-- for the next round even when its observation sequence was much earlier.
CREATE TABLE backup_releases (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT NOT NULL, step_id TEXT NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN('end','matched')), observed INTEGER NOT NULL CHECK(observed>=0),
 digest TEXT NOT NULL, UNIQUE(plan_id,step_id), UNIQUE(seq,plan_id),
 FOREIGN KEY(plan_id,step_id) REFERENCES backup_steps
) STRICT;
CREATE INDEX backup_release_order ON backup_releases(plan_id,seq);
CREATE TABLE backup_baselines (
 plan_id TEXT NOT NULL, source_id TEXT NOT NULL, generation INTEGER NOT NULL, release INTEGER NOT NULL,
 PRIMARY KEY(plan_id,source_id,generation),
 FOREIGN KEY(plan_id,source_id,generation) REFERENCES backup_sources,
 FOREIGN KEY(release,plan_id) REFERENCES backup_releases(seq,plan_id)
) STRICT;
CREATE TABLE backup_blocks (
 run_id TEXT NOT NULL REFERENCES backup_runs, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 operation_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, manifest TEXT NOT NULL CHECK(json_valid(manifest)),
 receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
 PRIMARY KEY(run_id,ordinal)
) STRICT;
CREATE TRIGGER backup_fixed_blocks BEFORE UPDATE ON backup_blocks WHEN
 OLD.run_id<>NEW.run_id OR OLD.ordinal<>NEW.ordinal OR OLD.operation_id<>NEW.operation_id OR
 OLD.digest<>NEW.digest OR OLD.manifest<>NEW.manifest OR (OLD.receipt IS NOT NULL AND NEW.receipt IS NOT OLD.receipt)
BEGIN SELECT RAISE(ABORT,'immutable backup block'); END;
CREATE TABLE backup_items (
 run_id TEXT NOT NULL REFERENCES backup_runs, identity TEXT NOT NULL REFERENCES backup_work_ids,
 block_ordinal INTEGER, media_digest TEXT, state TEXT NOT NULL,
 owns_transfer INTEGER NOT NULL DEFAULT 0 CHECK(owns_transfer IN(0,1)),
 instance_id TEXT, batch_id TEXT, archive_revision INTEGER, reason TEXT,
 CHECK(media_digest IS NOT NULL OR
   (state IN ('review','excluded') AND owns_transfer=0 AND instance_id IS NULL AND batch_id IS NULL)),
 PRIMARY KEY(run_id,identity), FOREIGN KEY(run_id,block_ordinal) REFERENCES backup_blocks
) STRICT;
CREATE UNIQUE INDEX backup_transfer_owner ON backup_items(identity) WHERE owns_transfer=1;
CREATE TABLE backup_item_sources (
 run_id TEXT NOT NULL, identity TEXT NOT NULL, observation INTEGER NOT NULL UNIQUE,
 PRIMARY KEY(run_id,identity,observation),
 FOREIGN KEY(run_id,identity) REFERENCES backup_items,
 FOREIGN KEY(observation,identity) REFERENCES backup_observations(seq,identity)
) STRICT;
CREATE TABLE backup_decisions (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, identity TEXT NOT NULL REFERENCES backup_work_ids,
 scope TEXT NOT NULL, operation_id TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN('cancel','allow','review')),
 UNIQUE(operation_id,identity,scope)
) STRICT;
CREATE INDEX backup_last_decision ON backup_decisions(uid,identity,scope,seq DESC);

-- These checks are independent of PRAGMA recursive_triggers. A uniqueness
-- collision under INSERT OR REPLACE is not an UPDATE, and can bypass an
-- implicit delete trigger. Replays must look up a committed receipt first.
CREATE TRIGGER backup_run_no_replace BEFORE INSERT ON backup_runs WHEN
 NEW.release_limit IS NOT NULL OR NOT EXISTS(
   SELECT 1 FROM backup_plans p JOIN library_identity l ON l.library_id=p.library_id
   JOIN source_account a ON a.uid=p.uid WHERE p.id=NEW.plan_id AND p.enabled=1 AND p.recovery_required=0
     AND p.authorization=NEW.authorization AND p.revision=NEW.configuration)
 OR EXISTS(SELECT 1 FROM backup_runs WHERE id=NEW.id OR
   (plan_id=NEW.plan_id AND trigger=NEW.trigger AND logical_time=NEW.logical_time))
BEGIN SELECT RAISE(ABORT,'duplicate backup slot'); END;
CREATE TRIGGER backup_run_fixed BEFORE UPDATE ON backup_runs WHEN
 (OLD.id,OLD.plan_id,OLD.trigger,OLD.logical_time,OLD.configuration,OLD.authorization)
 IS NOT (NEW.id,NEW.plan_id,NEW.trigger,NEW.logical_time,NEW.configuration,NEW.authorization)
 OR (OLD.release_limit IS NOT NULL AND NEW.release_limit IS NOT OLD.release_limit)
 OR (OLD.release_limit IS NULL AND NEW.release_limit IS NOT NULL AND
   NEW.release_limit<>coalesce((SELECT max(seq) FROM backup_releases WHERE plan_id=NEW.plan_id),0))
 OR NEW.generation<OLD.generation OR (NEW.boot<>OLD.boot AND NEW.generation<=OLD.generation)
BEGIN SELECT RAISE(ABORT,'invalid backup run change'); END;
CREATE TRIGGER backup_block_no_replace BEFORE INSERT ON backup_blocks WHEN
 EXISTS(SELECT 1 FROM backup_blocks WHERE operation_id=NEW.operation_id OR
   (run_id=NEW.run_id AND ordinal=NEW.ordinal))
BEGIN SELECT RAISE(ABORT,'duplicate backup block'); END;
CREATE TRIGGER backup_receipt_keep BEFORE DELETE ON backup_blocks WHEN OLD.receipt IS NOT NULL
BEGIN SELECT RAISE(ABORT,'committed backup block'); END;

CREATE TRIGGER backup_work_no_replace BEFORE INSERT ON backup_work_ids WHEN
 EXISTS(SELECT 1 FROM backup_work_ids WHERE identity=NEW.identity OR (work_id=NEW.work_id AND live=1 AND NEW.live=1))
 OR (NEW.live=1 AND NOT EXISTS(SELECT 1 FROM works WHERE id=NEW.work_id))
BEGIN SELECT RAISE(ABORT,'invalid work identity'); END;
CREATE TRIGGER backup_work_fixed BEFORE UPDATE ON backup_work_ids WHEN
 NEW.work_id<>OLD.work_id OR NEW.identity<>OLD.identity OR NEW.live>OLD.live
BEGIN SELECT RAISE(ABORT,'retired work identity'); END;
CREATE TRIGGER backup_decision_no_replace BEFORE INSERT ON backup_decisions WHEN
 EXISTS(SELECT 1 FROM backup_decisions WHERE seq=NEW.seq OR
   (operation_id=NEW.operation_id AND identity=NEW.identity AND scope=NEW.scope))
BEGIN SELECT RAISE(ABORT,'duplicate decision'); END;
CREATE TRIGGER backup_decision_fixed BEFORE UPDATE ON backup_decisions
BEGIN SELECT RAISE(ABORT,'fixed decision'); END;
CREATE TRIGGER backup_decision_keep BEFORE DELETE ON backup_decisions
BEGIN SELECT RAISE(ABORT,'retained decision'); END;

CREATE TRIGGER backup_step_scope BEFORE INSERT ON backup_steps WHEN
 EXISTS(SELECT 1 FROM backup_steps WHERE plan_id=NEW.plan_id AND step_id=NEW.step_id)
 OR NOT EXISTS(
   SELECT 1 FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
   JOIN backup_plans p ON p.id=NEW.plan_id AND p.uid=b.uid
   JOIN backup_sources a ON a.plan_id=p.id AND a.source_id=s.source_id AND a.generation=NEW.generation AND a.allowed=1
   LEFT JOIN backup_read_owners o ON o.batch_id=b.id
   LEFT JOIN backup_run_sources x ON x.run_id=o.run_id AND x.source_id=s.source_id
   WHERE s.id=NEW.step_id AND s.source_id=NEW.source_id AND p.authorization=NEW.authorization
     AND (s.source_id='total' OR s.source_id LIKE 'folder:%')
     AND ((s.mode='sample' AND NEW.origin='sample' AND o.batch_id IS NULL)
       OR (s.mode IN ('quick','full') AND ((NEW.origin='manual' AND o.batch_id IS NULL) OR
         (NEW.origin='scheduled' AND x.plan_id=p.id AND x.generation=NEW.generation)))))
BEGIN SELECT RAISE(ABORT,'unbound source step'); END;
CREATE TRIGGER backup_step_fixed BEFORE UPDATE ON backup_steps
BEGIN SELECT RAISE(ABORT,'fixed step owner'); END;

CREATE TRIGGER backup_observation_scope BEFORE INSERT ON backup_observations WHEN
 EXISTS(SELECT 1 FROM backup_observations WHERE seq=NEW.seq OR
   (plan_id=NEW.plan_id AND step_id=NEW.step_id AND identity=NEW.identity))
 OR EXISTS(SELECT 1 FROM backup_releases WHERE plan_id=NEW.plan_id AND step_id=NEW.step_id)
 OR NOT EXISTS(
   SELECT 1 FROM backup_steps s JOIN backup_sources a USING(plan_id,source_id,generation)
   JOIN backup_plans p ON p.id=s.plan_id AND p.authorization=s.authorization
   JOIN source_read_runs r ON r.job_id=s.step_id AND r.source_id=s.source_id AND r.uid=p.uid
   JOIN source_page_operations op ON op.job_id=r.job_id AND op.operation_id=NEW.operation_id
   JOIN backup_work_ids w ON w.identity=NEW.identity AND w.live=1
   JOIN source_read_items i ON i.job_id=r.job_id AND i.work_id=w.work_id AND i.observed=NEW.position
   LEFT JOIN membership_removals m ON m.source_id=s.source_id AND m.work_id=w.work_id
   WHERE s.plan_id=NEW.plan_id AND s.step_id=NEW.step_id AND a.allowed=1
     AND op.abandoned=0 AND op.result IS NOT NULL AND op.digest IS NOT NULL
     AND EXISTS(SELECT 1 FROM json_each(op.ordered_refs) WHERE json_extract(value,'$.workId')=w.work_id)
     AND (s.origin='sample')=(NEW.kind='sample')
     AND (NEW.kind<>'first' OR (s.source_id LIKE 'folder:%' AND a.first_step=s.step_id))
     AND coalesce(m.version,0)=NEW.removal_version
     AND (NEW.kind<>'removed' OR (s.origin='scheduled' AND m.work_id IS NOT NULL AND
       NOT EXISTS(SELECT 1 FROM source_members WHERE source_id=s.source_id AND work_id=w.work_id))))
BEGIN SELECT RAISE(ABORT,'invalid page observation'); END;
CREATE TRIGGER backup_observation_fixed BEFORE UPDATE ON backup_observations
BEGIN SELECT RAISE(ABORT,'fixed observation'); END;
CREATE TRIGGER backup_removed_scope BEFORE INSERT ON backup_removed_sightings WHEN
 EXISTS(SELECT 1 FROM backup_removed_sightings WHERE run_id=NEW.run_id AND source_id=NEW.source_id AND identity=NEW.identity)
 OR NOT EXISTS(
 SELECT 1 FROM backup_observations o JOIN backup_steps s USING(plan_id,step_id)
 JOIN read_steps r ON r.id=s.step_id JOIN backup_read_owners a ON a.batch_id=r.batch_id
 JOIN backup_run_sources x ON x.run_id=a.run_id AND x.plan_id=s.plan_id
   AND x.source_id=s.source_id AND x.generation=s.generation
 JOIN backup_work_ids w ON w.identity=o.identity AND w.live=1
 JOIN source_page_operations op ON op.job_id=s.step_id AND op.operation_id=NEW.page_id
 JOIN membership_removals m ON m.work_id=w.work_id AND m.source_id=s.source_id AND m.version=NEW.removal_version
 WHERE o.seq=NEW.observation AND o.identity=NEW.identity AND s.origin='scheduled'
   AND x.run_id=NEW.run_id AND x.source_id=NEW.source_id AND op.abandoned=0
   AND NOT EXISTS(SELECT 1 FROM source_members WHERE source_id=s.source_id AND work_id=w.work_id)
   AND EXISTS(SELECT 1 FROM json_each(op.ordered_refs) WHERE json_extract(value,'$.workId')=w.work_id)
   AND EXISTS(SELECT 1 FROM json_each(op.result,'$.removed')
     WHERE json_extract(value,'$.workId')=w.work_id AND json_extract(value,'$.removalVersion')=NEW.removal_version
       AND json_extract(value,'$.observedAt')=NEW.observed_at AND json_extract(value,'$.title')=NEW.title
       AND json_extract(value,'$.author')=NEW.author))
BEGIN SELECT RAISE(ABORT,'unrelated removal observation'); END;

CREATE TRIGGER backup_release_scope BEFORE INSERT ON backup_releases WHEN
 EXISTS(SELECT 1 FROM backup_releases WHERE seq=NEW.seq OR (plan_id=NEW.plan_id AND step_id=NEW.step_id))
 OR NOT EXISTS(
   SELECT 1 FROM backup_steps b JOIN read_steps s ON s.id=b.step_id
   WHERE b.plan_id=NEW.plan_id AND b.step_id=NEW.step_id AND b.origin<>'sample' AND s.superseded=0
     AND s.status IN ('complete','finalizing','running') AND s.outcome=NEW.outcome
     AND NEW.observed=(SELECT count(*) FROM backup_observations WHERE plan_id=b.plan_id AND step_id=b.step_id)
     AND NEW.observed=(SELECT count(observed) FROM source_read_items WHERE job_id=b.step_id))
BEGIN SELECT RAISE(ABORT,'incomplete source release'); END;
CREATE TRIGGER backup_release_fixed BEFORE UPDATE ON backup_releases
BEGIN SELECT RAISE(ABORT,'fixed release'); END;
CREATE VIEW backup_source_releases AS
 SELECT a.seq,b.plan_id,b.source_id,b.generation FROM backup_releases a JOIN backup_steps b USING(plan_id,step_id);
CREATE TRIGGER backup_baseline_scope BEFORE INSERT ON backup_baselines WHEN
 EXISTS(SELECT 1 FROM backup_baselines WHERE plan_id=NEW.plan_id AND source_id=NEW.source_id
   AND generation=NEW.generation AND release>NEW.release)
 OR NOT EXISTS(
 SELECT 1 FROM backup_source_releases WHERE seq=NEW.release AND plan_id=NEW.plan_id
   AND source_id=NEW.source_id AND generation=NEW.generation)
BEGIN SELECT RAISE(ABORT,'unrelated baseline'); END;
CREATE TRIGGER backup_baseline_fixed BEFORE UPDATE ON backup_baselines WHEN
 (OLD.plan_id,OLD.source_id,OLD.generation) IS NOT (NEW.plan_id,NEW.source_id,NEW.generation)
 OR NEW.release<OLD.release OR NOT EXISTS(
 SELECT 1 FROM backup_source_releases WHERE seq=NEW.release AND plan_id=NEW.plan_id
   AND source_id=NEW.source_id AND generation=NEW.generation)
BEGIN SELECT RAISE(ABORT,'unrelated baseline'); END;

CREATE TRIGGER backup_item_no_replace BEFORE INSERT ON backup_items WHEN
 EXISTS(SELECT 1 FROM backup_items WHERE identity=NEW.identity AND
   (run_id=NEW.run_id OR (owns_transfer=1 AND NEW.owns_transfer=1)))
BEGIN SELECT RAISE(ABORT,'existing work owner'); END;
CREATE TRIGGER backup_item_link_scope BEFORE INSERT ON backup_item_sources WHEN
 EXISTS(SELECT 1 FROM backup_item_sources WHERE observation=NEW.observation)
 OR NOT EXISTS(
   SELECT 1 FROM backup_runs r JOIN backup_run_sources x ON x.run_id=r.id
   JOIN backup_steps s ON s.plan_id=x.plan_id AND s.source_id=x.source_id AND s.generation=x.generation
   JOIN backup_releases a ON a.plan_id=s.plan_id AND a.step_id=s.step_id AND a.seq<=r.release_limit
   JOIN backup_observations o ON o.plan_id=s.plan_id AND o.step_id=s.step_id
   JOIN backup_work_ids w ON w.identity=o.identity AND w.live=1
   WHERE r.id=NEW.run_id AND o.seq=NEW.observation AND o.identity=NEW.identity
     AND o.kind IN ('front','fill','first') AND r.authorization=s.authorization)
BEGIN SELECT RAISE(ABORT,'ineligible item evidence'); END;
CREATE TRIGGER backup_item_link_fixed BEFORE UPDATE ON backup_item_sources
BEGIN SELECT RAISE(ABORT,'fixed item evidence'); END;

CREATE TRIGGER backup_scope_fixed BEFORE UPDATE ON backup_run_sources
BEGIN SELECT RAISE(ABORT,'fixed source snapshot'); END;
CREATE TRIGGER backup_scope_insert BEFORE INSERT ON backup_run_sources WHEN
 EXISTS(SELECT 1 FROM backup_run_sources WHERE run_id=NEW.run_id AND
   (source_id=NEW.source_id OR ordinal=NEW.ordinal))
 OR NOT EXISTS(SELECT 1 FROM backup_runs r JOIN backup_sources s ON s.plan_id=r.plan_id
   WHERE r.id=NEW.run_id AND r.release_limit IS NULL AND s.source_id=NEW.source_id
     AND s.generation=NEW.generation AND s.allowed=1)
BEGIN SELECT RAISE(ABORT,'unavailable source or frozen snapshot'); END;
CREATE TRIGGER backup_read_owner_fixed BEFORE UPDATE ON backup_read_owners
BEGIN SELECT RAISE(ABORT,'fixed read owner'); END;
CREATE TRIGGER backup_read_owner_insert BEFORE INSERT ON backup_read_owners WHEN
 EXISTS(SELECT 1 FROM backup_read_owners WHERE batch_id=NEW.batch_id)
 OR NOT EXISTS(SELECT 1 FROM backup_runs r JOIN backup_plans p ON p.id=r.plan_id
   JOIN read_batches b ON b.uid=p.uid WHERE r.id=NEW.run_id AND b.id=NEW.batch_id AND r.release_limit IS NULL)
BEGIN SELECT RAISE(ABORT,'invalid read owner'); END;
CREATE TRIGGER backup_removed_fixed BEFORE UPDATE ON backup_removed_sightings
BEGIN SELECT RAISE(ABORT,'fixed removal observation'); END;
CREATE TRIGGER backup_item_fixed BEFORE UPDATE ON backup_items WHEN
 OLD.identity<>NEW.identity OR OLD.run_id<>NEW.run_id OR OLD.media_digest IS NOT NEW.media_digest
 OR (OLD.block_ordinal IS NOT NULL AND NEW.block_ordinal IS NOT OLD.block_ordinal)
 OR (OLD.instance_id IS NOT NULL AND NEW.instance_id IS NOT OLD.instance_id)
 OR (OLD.owns_transfer=0 AND NEW.owns_transfer=1 AND
   EXISTS(SELECT 1 FROM backup_items WHERE identity=NEW.identity AND owns_transfer=1))
BEGIN SELECT RAISE(ABORT,'invalid transfer reassignment'); END;

-- Legacy queue controls
CREATE TABLE backup_control_import(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  library_id TEXT NOT NULL, uid TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '',
  processed INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0 CHECK(complete IN(0,1))
) STRICT;
CREATE TABLE backup_prior_controls(
  identity TEXT PRIMARY KEY REFERENCES backup_work_ids, batch TEXT, job TEXT, instance_id TEXT,
  CHECK(batch IS NOT NULL OR job IS NOT NULL)
) STRICT;
CREATE TRIGGER prior_controls_fixed BEFORE UPDATE ON backup_prior_controls
  BEGIN SELECT RAISE(ABORT,'original controls'); END;
CREATE TRIGGER prior_controls_retained BEFORE DELETE ON backup_prior_controls
  BEGIN SELECT RAISE(ABORT,'original controls'); END;
CREATE TRIGGER prior_controls_once BEFORE INSERT ON backup_prior_controls WHEN
  EXISTS(SELECT 1 FROM backup_prior_controls WHERE identity=NEW.identity)
  OR EXISTS(SELECT 1 FROM backup_control_import WHERE complete=1)
  BEGIN SELECT RAISE(ABORT,'sealed controls'); END;
CREATE TRIGGER control_import_once BEFORE INSERT ON backup_control_import WHEN
  EXISTS(SELECT 1 FROM backup_control_import)
  BEGIN SELECT RAISE(ABORT,'fixed import'); END;
CREATE TRIGGER control_import_keep BEFORE DELETE ON backup_control_import
  BEGIN SELECT RAISE(ABORT,'fixed import'); END;
CREATE TRIGGER control_import_owner BEFORE UPDATE ON backup_control_import WHEN
  OLD.complete=1 OR OLD.library_id<>NEW.library_id OR OLD.uid<>NEW.uid OR
  NEW.cursor<OLD.cursor OR NEW.processed<OLD.processed OR NEW.processed-OLD.processed>256 OR
  (NEW.cursor<>OLD.cursor AND NOT EXISTS(SELECT 1 FROM works WHERE id=NEW.cursor)) OR
  NEW.processed-OLD.processed<>(SELECT count(*) FROM works WHERE id>OLD.cursor AND id<=NEW.cursor) OR
  EXISTS(SELECT 1 FROM works w WHERE w.id>OLD.cursor AND w.id<=NEW.cursor AND
    NOT EXISTS(SELECT 1 FROM backup_work_ids k WHERE k.work_id=w.id AND k.live=1)) OR
  (NEW.complete=1 AND EXISTS(SELECT 1 FROM works WHERE id>NEW.cursor))
  BEGIN SELECT RAISE(ABORT,'fixed import'); END;
CREATE TRIGGER control_import_blocks_plan BEFORE INSERT ON backup_plans
  WHEN NOT EXISTS(SELECT 1 FROM backup_control_import
    WHERE complete=1 AND uid=NEW.uid AND library_id=NEW.library_id)
  BEGIN SELECT RAISE(ABORT,'import not ready'); END;

-- Only an accepted step is eligible, including a late confirmation.
CREATE TABLE backup_pending_refs(
  plan_id TEXT NOT NULL REFERENCES backup_plans,
  observation INTEGER NOT NULL REFERENCES backup_observations,
  PRIMARY KEY(plan_id,observation)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER backup_pending_add AFTER INSERT ON backup_releases BEGIN
  INSERT INTO backup_pending_refs
    SELECT NEW.plan_id,o.seq FROM backup_observations o
    WHERE o.plan_id=NEW.plan_id AND o.step_id=NEW.step_id
      AND o.kind IN ('front','fill','first')
      AND NOT EXISTS(SELECT 1 FROM backup_item_sources l WHERE l.observation=o.seq);
END;
CREATE TRIGGER backup_disposition_guard BEFORE DELETE ON backup_item_sources
BEGIN SELECT RAISE(ABORT,'retained disposition'); END;
CREATE TRIGGER backup_pending_settle AFTER INSERT ON backup_item_sources BEGIN
  DELETE FROM backup_pending_refs WHERE plan_id=(SELECT plan_id FROM backup_observations WHERE seq=NEW.observation)
    AND observation=NEW.observation;
END;

-- Frozen evidence and positions
CREATE TABLE backup_scope_sets(
  run_id TEXT PRIMARY KEY REFERENCES backup_runs,
  items INTEGER NOT NULL CHECK(items>=0), refs INTEGER NOT NULL CHECK(refs>=items)
) STRICT;
CREATE TABLE backup_scope_refs(
  run_id TEXT NOT NULL REFERENCES backup_runs,
  position INTEGER NOT NULL CHECK(position>=0),
  ordinal INTEGER NOT NULL CHECK(ordinal>=0),
  observation INTEGER NOT NULL REFERENCES backup_observations,
  PRIMARY KEY(run_id,position,ordinal,observation), UNIQUE(run_id,observation),
  FOREIGN KEY(run_id,ordinal) REFERENCES backup_run_sources(run_id,ordinal)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER scope_seal_insert BEFORE INSERT ON backup_scope_sets WHEN
  EXISTS(SELECT 1 FROM backup_scope_sets WHERE run_id=NEW.run_id) OR
  NEW.refs<>(SELECT count(*) FROM backup_scope_refs WHERE run_id=NEW.run_id) OR
  NEW.items<>coalesce((SELECT 1+max(position) FROM backup_scope_refs WHERE run_id=NEW.run_id),0)
BEGIN SELECT RAISE(ABORT,'invalid frozen scope'); END;
CREATE TRIGGER scope_seal_update BEFORE UPDATE ON backup_scope_sets
BEGIN SELECT RAISE(ABORT,'immutable frozen scope'); END;
CREATE TRIGGER scope_seal_delete BEFORE DELETE ON backup_scope_sets
BEGIN SELECT RAISE(ABORT,'immutable frozen scope'); END;
CREATE TRIGGER scope_ref_insert BEFORE INSERT ON backup_scope_refs WHEN
  EXISTS(SELECT 1 FROM backup_scope_sets WHERE run_id=NEW.run_id)
BEGIN SELECT RAISE(ABORT,'sealed source list'); END;
CREATE TRIGGER scope_ref_update BEFORE UPDATE ON backup_scope_refs
BEGIN SELECT RAISE(ABORT,'immutable source reference'); END;
CREATE TRIGGER scope_ref_delete BEFORE DELETE ON backup_scope_refs
BEGIN SELECT RAISE(ABORT,'immutable source reference'); END;

-- Per-work results and bounded repair receipts
CREATE TABLE backup_repairs(
  run_id TEXT NOT NULL,identity TEXT NOT NULL,operation_id TEXT NOT NULL UNIQUE,
  instance TEXT NOT NULL UNIQUE,body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(run_id,identity), FOREIGN KEY(run_id,identity) REFERENCES backup_items,
  CHECK(json_extract(body,'$.operationId') IS operation_id AND json_extract(body,'$.instanceId') IS instance)
) STRICT;
CREATE TRIGGER repair_once BEFORE INSERT ON backup_repairs WHEN
  EXISTS(SELECT 1 FROM backup_repairs WHERE operation_id=NEW.operation_id OR instance=NEW.instance
    OR (run_id=NEW.run_id AND identity=NEW.identity)) OR
  NOT EXISTS(SELECT 1 FROM backup_items i JOIN backup_work_ids w USING(identity)
    JOIN backup_blocks b ON b.run_id=i.run_id AND b.ordinal=i.block_ordinal
    WHERE i.run_id=NEW.run_id AND i.identity=NEW.identity AND w.live=1 AND b.receipt IS NOT NULL
      AND w.work_id=json_extract(NEW.body,'$.proof.id') AND i.instance_id IS json_extract(NEW.body,'$.proof.instanceId')
      AND i.instance_id IS NOT NEW.instance AND i.media_digest IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'unbound repair receipt'); END;
CREATE TRIGGER repair_fixed BEFORE UPDATE ON backup_repairs
BEGIN SELECT RAISE(ABORT,'fixed repair'); END;
CREATE TRIGGER repair_retained BEFORE DELETE ON backup_repairs
BEGIN SELECT RAISE(ABORT,'retained repair'); END;
CREATE TABLE backup_latest(
  run_id TEXT NOT NULL,identity TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
  body TEXT NOT NULL CHECK(json_valid(body)), PRIMARY KEY(run_id,identity),
  FOREIGN KEY(run_id,identity) REFERENCES backup_items,
  CHECK(json_extract(body,'$.runId') IS run_id AND json_extract(body,'$.identity') IS identity
    AND json_extract(body,'$.revision') IS revision)
) STRICT;
CREATE TRIGGER latest_once BEFORE INSERT ON backup_latest WHEN NEW.revision<>1 OR
  EXISTS(SELECT 1 FROM backup_latest WHERE run_id=NEW.run_id AND identity=NEW.identity)
BEGIN SELECT RAISE(ABORT,'duplicate result'); END;
CREATE TRIGGER latest_order BEFORE UPDATE ON backup_latest WHEN
  OLD.run_id<>NEW.run_id OR OLD.identity<>NEW.identity OR NEW.revision<>OLD.revision+1
BEGIN SELECT RAISE(ABORT,'stale result'); END;
CREATE TRIGGER latest_retained BEFORE DELETE ON backup_latest
BEGIN SELECT RAISE(ABORT,'retained result'); END;
