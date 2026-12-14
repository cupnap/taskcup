ALTER TABLE workflow_approval_publications
  ADD COLUMN roster_budget integer NOT NULL DEFAULT 16000,
  ADD COLUMN roster_ceiling integer NOT NULL DEFAULT 64000,
  ADD COLUMN roster_round uuid,
  ADD COLUMN roster_after uuid;
