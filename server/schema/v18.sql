-- Only outstanding requests need cross-source lookup. Keep completed history intact.
CREATE INDEX pending_archive_work ON read_finalizers(work_id,run_id) WHERE status='pending';

-- Work metadata and new observations can clear archive_state.error. Retain
-- unresolved evidence independently until a verified revision is committed.
CREATE TABLE archive_failures (
  id INTEGER PRIMARY KEY,
  work_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  stage TEXT NOT NULL,
  code TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('storage','work','deferred','unknown')),
  tickets TEXT NOT NULL CHECK(json_valid(tickets) AND json_type(tickets)='array'),
  occurrences INTEGER NOT NULL CHECK(occurrences>=0),
  first_at INTEGER, last_at INTEGER,
  resolution TEXT CHECK(resolution IN ('verified','retired')),
  resolved_revision INTEGER, closed_at INTEGER
) STRICT;
CREATE UNIQUE INDEX open_archive_failure ON archive_failures(work_id,revision,stage,code)
  WHERE resolution IS NULL;

-- Do not infer the cause, time, number of failures, or ticket from old text.
INSERT INTO archive_failures(work_id,revision,stage,code,scope,tickets,occurrences)
  SELECT work_id,revision,'legacy','LEGACY','unknown','[]',0 FROM archive_state
  WHERE error IS NOT NULL AND revision<>completed;

-- A later object with the same ID must not resolve an old object's failure.
CREATE TABLE archive_retired_revisions(work_id TEXT PRIMARY KEY, revision INTEGER NOT NULL) STRICT;
CREATE TRIGGER archive_retire_failures AFTER DELETE ON archive_state BEGIN
  INSERT INTO archive_retired_revisions VALUES(OLD.work_id,OLD.revision)
    ON CONFLICT(work_id) DO UPDATE SET revision=max(revision,excluded.revision);
  UPDATE archive_failures SET resolution='retired',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE work_id=OLD.work_id AND resolution IS NULL;
END;
CREATE TRIGGER archive_restore_revision AFTER INSERT ON archive_state
WHEN EXISTS(SELECT 1 FROM archive_retired_revisions WHERE work_id=NEW.work_id AND revision>=NEW.revision) BEGIN
  UPDATE archive_state SET
    completed=CASE WHEN NEW.completed=NEW.revision THEN (SELECT revision+1 FROM archive_retired_revisions WHERE work_id=NEW.work_id) ELSE 0 END,
    revision=(SELECT revision+1 FROM archive_retired_revisions WHERE work_id=NEW.work_id)
    WHERE work_id=NEW.work_id;
END;
-- INSERT OR REPLACE of a work can retain its dependent archive_state row.
-- A normal ON CONFLICT DO UPDATE is not a replacement.
CREATE TRIGGER archive_replace_work AFTER INSERT ON works
WHEN EXISTS(SELECT 1 FROM archive_state WHERE work_id=NEW.id) BEGIN
  UPDATE archive_failures SET resolution='retired',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE work_id=NEW.id AND resolution IS NULL;
  UPDATE archive_state SET revision=revision+1,completed=CASE WHEN completed=revision THEN revision+1 ELSE completed END,error=NULL
    WHERE work_id=NEW.id;
END;
