-- Preserve the plan boundary under which old sources were authorized.
-- A newly added source starts at its own high-water mark. Neither an edit
-- nor the existence of a sibling folder can redate old observations.
CREATE TABLE backup_source_windows(
  plan_id TEXT NOT NULL, source_id TEXT NOT NULL, generation INTEGER NOT NULL,
  plan_after INTEGER NOT NULL CHECK(plan_after>=0),
  activated_after INTEGER NOT NULL CHECK(activated_after>=plan_after),
  PRIMARY KEY(plan_id,source_id,generation),
  FOREIGN KEY(plan_id,source_id,generation) REFERENCES backup_sources ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
INSERT INTO backup_source_windows
  SELECT a.plan_id,a.source_id,a.generation,p.activated_after,p.activated_after
  FROM backup_sources a JOIN backup_plans p ON p.id=a.plan_id;
CREATE TRIGGER backup_source_enrolled AFTER INSERT ON backup_sources BEGIN
  INSERT INTO backup_source_windows
    SELECT NEW.plan_id,NEW.source_id,NEW.generation,p.activated_after,
      max(p.activated_after,coalesce((SELECT seq FROM sqlite_sequence WHERE name='source_read_runs'),0))
    FROM backup_plans p WHERE p.id=NEW.plan_id;
END;
CREATE TRIGGER backup_source_window_fixed BEFORE UPDATE ON backup_source_windows
  BEGIN SELECT RAISE(ABORT,'fixed source enrollment'); END;
CREATE TRIGGER backup_source_window_once BEFORE INSERT ON backup_source_windows WHEN
  EXISTS(SELECT 1 FROM backup_source_windows WHERE plan_id=NEW.plan_id AND source_id=NEW.source_id AND generation=NEW.generation)
  BEGIN SELECT RAISE(ABORT,'fixed source enrollment'); END;
