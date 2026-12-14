INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for) VALUES
  ('schema.issues.creator_required','issues','issues_creator_backfill_nn','creator_id','issue-extras.creator'),
  ('schema.issues.creator_fk','issues','issues_creator_id_fkey',NULL,'issue-extras.creator'),
  ('schema.issues.epic_color','issues','issues_epic_color_check',NULL,'issue-extras.creator'),
  ('schema.issues.epic_status','issues','issues_epic_status_check',NULL,'issue-extras.creator'),
  ('schema.issues.votes_required','issues','issues_votes_backfill_nn','votes_count','issue-extras.participation'),
  ('schema.issues.watchers_required','issues','issues_watchers_backfill_nn','watchers_count','issue-extras.participation');
