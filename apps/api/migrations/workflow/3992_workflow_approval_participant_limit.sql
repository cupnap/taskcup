ALTER TABLE workflow_approval_rounds
  ADD COLUMN approver_limit_exceeded boolean NOT NULL DEFAULT false,
  ADD COLUMN roster_building boolean;
ALTER TABLE workflow_approval_reconciliations ADD COLUMN round_budget integer NOT NULL DEFAULT 16;
ALTER TABLE shared_workflow_migrations ADD COLUMN roster_ceiling integer NOT NULL DEFAULT 5000;
