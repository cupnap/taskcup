ALTER TABLE workflow_approval_rounds ADD COLUMN required_approvals smallint,
  ADD CONSTRAINT workflow_approval_round_threshold CHECK (required_approvals BETWEEN 1 AND 100) NOT VALID;
