ALTER TABLE workflow_approval_reconciliations ADD COLUMN rescan boolean NOT NULL DEFAULT false;
ALTER TABLE workflow_approval_reconciliations ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE issue_history ALTER COLUMN actor_id DROP NOT NULL;
