-- Only newly dispatched, untouched batch jobs use this table. Existing
-- manifests remain self-contained. A per-job rewrite folds the plan back in.
CREATE TABLE download_queued_plans(
  job TEXT PRIMARY KEY REFERENCES download_manifests(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TRIGGER download_plan_fold AFTER UPDATE OF body ON download_manifests
WHEN json_type(OLD.body,'$.queuedPlan')='object' AND json_type(NEW.body,'$.queuedPlan') IS NULL
BEGIN
  DELETE FROM download_queued_plans WHERE job=OLD.id;
END;
