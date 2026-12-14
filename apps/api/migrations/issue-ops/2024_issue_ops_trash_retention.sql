ALTER TABLE issues ADD COLUMN trash_parent_id uuid;

ALTER TABLE issue_ops_attachment_cleanup ADD COLUMN purge_batch_id uuid;
CREATE INDEX issue_ops_attachment_purge_batch ON issue_ops_attachment_cleanup(purge_batch_id,attachment_id)
  WHERE purge_batch_id IS NOT NULL;
