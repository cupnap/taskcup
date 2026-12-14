ALTER TABLE shared_workflow_migrations
  ADD COLUMN roster_budget integer NOT NULL DEFAULT 2000,
  ADD COLUMN roster_round uuid,
  ADD COLUMN roster_after uuid;
