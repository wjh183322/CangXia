-- The authority for a limited repair is captured with the original target.
-- Legacy rows have no inferred scope. Retiring a target preserves its evidence.
ALTER TABLE maintenance_items ADD COLUMN repair_scope TEXT CHECK (
  repair_scope IS NULL OR (
    target_version IS NOT NULL AND json_valid(repair_scope)
    AND json_type(repair_scope,'$.version') IS 'integer' AND json_extract(repair_scope,'$.version')=1
  )
);
CREATE TRIGGER immutable_maintenance_scope BEFORE UPDATE OF repair_scope ON maintenance_items
WHEN NEW.repair_scope IS NOT OLD.repair_scope BEGIN
  SELECT RAISE(ABORT,'Repair scope is immutable.');
END;
