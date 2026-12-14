CREATE TABLE ai_insight_visibility_changes (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('scope','participants')),
  revision xid8 NOT NULL,
  purge_after timestamptz,
  PRIMARY KEY (project_id,kind,revision)
);

CREATE INDEX ai_insight_changes_unmarked ON ai_insight_visibility_changes(revision)
  WHERE purge_after IS NULL;
CREATE INDEX ai_insight_changes_expiry ON ai_insight_visibility_changes(purge_after,revision)
  WHERE purge_after IS NOT NULL;

CREATE OR REPLACE FUNCTION advance_ai_insight_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_ARGV[0]='participants' AND NOT EXISTS (
    SELECT FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
    WHERE p.id=OLD.project_id AND r.action='issue.view' AND r.principals && ARRAY['author','assignee']
  ) THEN
    RETURN NULL;
  END IF;
  -- A bulk write records one change per project and kind for its entire transaction.
  INSERT INTO ai_insight_visibility_changes(project_id,kind,revision)
  SELECT p.id,TG_ARGV[0],pg_current_xact_id() FROM projects p WHERE p.id=OLD.project_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

DROP TABLE ai_insight_visibility_revisions;
