INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for) VALUES
  ('schema.issues.attachment_count','issues','issue_attachment_count_nonnegative',NULL,'issues.attachment_count'),
  ('schema.issues.attachment_required','issues','issues_attachment_backfill_nn','attachment_count','issues.attachment_count');
