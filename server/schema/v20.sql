-- NULL: legacy row, no inferred authorization. Positive: version observed
-- at admission. Zero: this identity was retired; never adopt a replacement.
ALTER TABLE maintenance_items ADD COLUMN target_version INTEGER CHECK(target_version>=0);

-- The work ID can be reused. INSERT OR REPLACE need not run a DELETE
-- trigger, so cover the insert as well. Ordinary metadata edits and queue
-- progress keep the original target. Rollback restores all markers.
CREATE TRIGGER maintenance_retire_deleted AFTER DELETE ON works BEGIN
  UPDATE maintenance_items SET target_version=0
    WHERE work_id=OLD.id AND target_version IS NOT 0;
END;
CREATE TRIGGER maintenance_retire_replaced AFTER INSERT ON works BEGIN
  UPDATE maintenance_items SET target_version=0
    WHERE work_id=NEW.id AND target_version IS NOT 0;
END;
CREATE TRIGGER maintenance_retire_rekeyed AFTER UPDATE OF id ON works WHEN OLD.id<>NEW.id BEGIN
  UPDATE maintenance_items SET target_version=0
    WHERE work_id IN (OLD.id,NEW.id) AND target_version IS NOT 0;
END;

-- Only the routing link expires. The result, original observation and
-- download job stay intact. Cached report counts are keyed by run version.
CREATE TRIGGER maintenance_retire_links AFTER UPDATE OF target_version ON maintenance_items
WHEN NEW.target_version=0 AND OLD.target_version IS NOT 0 BEGIN
  DELETE FROM maintenance_queue_links WHERE run=NEW.run AND work_id=NEW.work_id;
  UPDATE maintenance_runs SET version=version+1 WHERE id=NEW.run;
END;
