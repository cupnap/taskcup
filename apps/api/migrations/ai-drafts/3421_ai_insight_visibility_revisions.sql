CREATE TABLE ai_insight_visibility_revisions (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('scope','participants')),
  revision xid8 NOT NULL,
  PRIMARY KEY (project_id,kind)
);

CREATE FUNCTION advance_ai_insight_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_ARGV[0]='participants' AND NOT EXISTS (
    SELECT FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
    WHERE p.id=OLD.project_id AND r.action='issue.view' AND r.principals && ARRAY['author','assignee']
  ) THEN
    RETURN NULL;
  END IF;
  INSERT INTO ai_insight_visibility_revisions(project_id,kind,revision)
  SELECT p.id,TG_ARGV[0],pg_current_xact_id() FROM projects p
  WHERE p.id=OLD.project_id AND NOT EXISTS (
    SELECT FROM ai_insight_visibility_revisions r
    WHERE r.project_id=p.id AND r.kind=TG_ARGV[0] AND r.revision=pg_current_xact_id()
  )
  ON CONFLICT (project_id,kind) DO UPDATE SET revision=excluded.revision;
  RETURN NULL;
END
$$;

CREATE TRIGGER ai_insight_issue_scope AFTER UPDATE OF project_id, security_level_id, deleted_at, archived_at ON issues
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND OLD.archived_at IS NULL AND (
    OLD.project_id IS DISTINCT FROM NEW.project_id OR OLD.security_level_id IS DISTINCT FROM NEW.security_level_id
    OR NEW.deleted_at IS NOT NULL OR NEW.archived_at IS NOT NULL))
  EXECUTE FUNCTION advance_ai_insight_visibility('scope');
CREATE TRIGGER ai_insight_issue_removed AFTER DELETE ON issues
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND OLD.archived_at IS NULL)
  EXECUTE FUNCTION advance_ai_insight_visibility('scope');
CREATE TRIGGER ai_insight_issue_participants AFTER UPDATE OF author_id, assignee_id ON issues
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND OLD.archived_at IS NULL AND (
    OLD.author_id IS DISTINCT FROM NEW.author_id OR OLD.assignee_id IS DISTINCT FROM NEW.assignee_id))
  EXECUTE FUNCTION advance_ai_insight_visibility('participants');
