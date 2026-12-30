-- A platform cooldown belongs to the source account, not to an individual
-- job that may be cancelled, cleared, or replaced before the deadline.
CREATE TABLE media_limits(
  uid TEXT PRIMARY KEY,
  resume_at INTEGER NOT NULL CHECK(resume_at>=0),
  manual INTEGER NOT NULL CHECK(manual IN (0,1))
) STRICT;
