-- A rejected provider request can leave a valid cursor but no live
-- browser identity. Never infer this permission from an old pause message.
CREATE TABLE backup_read_waits (
  batch_id TEXT PRIMARY KEY REFERENCES backup_read_owners(batch_id),
  operation_id TEXT NOT NULL UNIQUE REFERENCES source_page_operations(operation_id),
  profile_digest TEXT NOT NULL CHECK(length(profile_digest)=64 AND profile_digest NOT GLOB '*[^0-9a-f]*'),
  reason TEXT NOT NULL CHECK(reason IN ('login','verification'))
) STRICT;
CREATE TRIGGER backup_wait_end AFTER UPDATE OF status ON read_batches
  WHEN OLD.status='paused' AND NEW.status IN ('running','stopped')
  BEGIN DELETE FROM backup_read_waits WHERE batch_id=OLD.id; END;
