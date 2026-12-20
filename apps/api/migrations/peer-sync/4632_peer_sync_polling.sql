-- Live polling of a source that limits the calls of an account per day: the last round, what it cost, the limit and the interval.
ALTER TABLE peer_project_passes ADD COLUMN polling jsonb;
