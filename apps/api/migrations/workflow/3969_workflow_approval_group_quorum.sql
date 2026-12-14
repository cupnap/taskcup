ALTER TABLE workflow_approval_rounds ADD COLUMN source_group_ids uuid[] NOT NULL DEFAULT '{}';
