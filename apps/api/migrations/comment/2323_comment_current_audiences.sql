-- Resolve comment grants from the same principals as other project permissions.
-- A deleted group falls back to project administrators without rewriting threads.
CREATE FUNCTION comment_subjects(person uuid, project uuid) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH subject AS MATERIALIZED (SELECT permission_subjects(person,project,false) AS tokens)
  SELECT coalesce(tokens,'{}'::text[]) || ARRAY['public:']
    || CASE WHEN tokens && ARRAY['role:admin','role:member']
      AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=person)
      THEN ARRAY['internal:'] ELSE '{}'::text[] END
    || CASE WHEN 'role:admin'=ANY(tokens) THEN ARRAY['orphaned-group:'] ELSE '{}'::text[] END
  FROM subject
$$;

-- The worker projects the current project for existing restricted comments.
-- Comments and event snapshots retain their original audience provenance.
INSERT INTO core_backfills(name,completed_at)
SELECT 'comment.search_audiences',CASE WHEN NOT EXISTS (SELECT FROM issue_comments) THEN now() END;

CREATE FUNCTION comment_rebind_search_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE query_documents SET visibility_project_id=NEW.project_id
  WHERE issue_id=NEW.id AND is_comment AND visibility_kind<>'public';
  RETURN NULL;
END
$$;

CREATE TRIGGER comment_rebind_search_project AFTER UPDATE OF project_id ON issues
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION comment_rebind_search_project();

CREATE OR REPLACE FUNCTION query_sync_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  comment_source boolean := TG_TABLE_NAME = 'issue_comments';
  issue uuid;
  audience text := 'public';
  target text;
  project uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM query_documents WHERE is_comment=comment_source AND source_id=OLD.id;
  ELSE
    IF comment_source THEN
      issue := NEW.issue_id;
      audience := NEW.visibility_kind;
      target := NEW.visibility_target;
      IF audience<>'public' THEN
        SELECT project_id INTO project FROM issues WHERE id=issue;
      END IF;
    ELSE
      issue := NEW.id;
    END IF;
    INSERT INTO query_documents(is_comment,source_id,issue_id,terms,visibility_kind,visibility_target,visibility_project_id)
      VALUES(comment_source,NEW.id,issue,strip(NEW.query_document),audience,target,project)
      ON CONFLICT(is_comment,source_id) DO UPDATE SET issue_id=excluded.issue_id,terms=excluded.terms,
        visibility_kind=excluded.visibility_kind,visibility_target=excluded.visibility_target,visibility_project_id=excluded.visibility_project_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION comment_restrictions(person uuid) RETURNS TABLE(project_id uuid,restriction text)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH candidates AS MATERIALIZED (
    SELECT p.id FROM projects p WHERE (
      SELECT true FROM query_documents d
      WHERE d.visibility_project_id=p.id AND d.is_comment AND d.visibility_kind<>'public' LIMIT 1
    ) IS TRUE
  ), audiences AS MATERIALIZED (
    SELECT id,comment_subjects(person,id) AS keys FROM candidates
  )
  SELECT id,restriction FROM audiences CROSS JOIN LATERAL unnest(keys) AS selected(restriction)
  WHERE restriction IN ('internal:','orphaned-group:') OR restriction LIKE 'role:%' OR restriction LIKE 'group:%'
$$;

DROP FUNCTION comment_visible(text,text,uuid,uuid);

