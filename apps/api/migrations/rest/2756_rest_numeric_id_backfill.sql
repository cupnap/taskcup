-- The insert defaults assign IDs to new rows. Existing rows get a resumable cursor per table.
INSERT INTO core_backfills(name,completed_at) VALUES
  ('rest.numeric_ids.projects',CASE WHEN NOT EXISTS (SELECT FROM projects) THEN now() END),
  ('rest.numeric_ids.boards',CASE WHEN NOT EXISTS (SELECT FROM boards) THEN now() END),
  ('rest.numeric_ids.board_sprints',CASE WHEN NOT EXISTS (SELECT FROM board_sprints) THEN now() END),
  ('rest.numeric_ids.project_components',CASE WHEN NOT EXISTS (SELECT FROM project_components) THEN now() END),
  ('rest.numeric_ids.release_versions',CASE WHEN NOT EXISTS (SELECT FROM release_versions) THEN now() END),
  ('rest.numeric_ids.issues',CASE WHEN NOT EXISTS (SELECT FROM issues) THEN now() END),
  ('rest.numeric_ids.issue_comments',CASE WHEN NOT EXISTS (SELECT FROM issue_comments) THEN now() END),
  ('rest.numeric_ids.worklog_entries',CASE WHEN NOT EXISTS (SELECT FROM worklog_entries) THEN now() END),
  ('rest.numeric_ids.issue_links',CASE WHEN NOT EXISTS (SELECT FROM issue_links) THEN now() END);
