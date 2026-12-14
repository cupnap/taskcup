CREATE SEQUENCE workflow_approval_dispatch;
CREATE TABLE workflow_approval_owners (
  actor_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  last_dispatch bigint NOT NULL
);
DROP INDEX workflow_approval_reconciliation_ready;
ALTER TABLE workflow_approval_reconciliations DROP COLUMN last_batch_at;
CREATE INDEX workflow_approval_reconciliation_ready ON workflow_approval_reconciliations(ready_at,created_at,id)
  WHERE state IN ('queued','running');
