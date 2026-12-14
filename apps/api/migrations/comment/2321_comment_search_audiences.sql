ALTER TABLE query_documents
  ADD COLUMN visibility_kind text NOT NULL DEFAULT 'public',
  ADD COLUMN visibility_target text,
  ADD COLUMN visibility_project_id uuid;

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
      project := NEW.visibility_project_id;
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

DROP TRIGGER query_sync_comment ON issue_comments;
CREATE TRIGGER query_sync_comment AFTER INSERT OR UPDATE OF body,issue_id,visibility_kind,visibility_target,visibility_project_id OR DELETE ON issue_comments
  FOR EACH ROW EXECUTE FUNCTION query_sync_document();


ALTER TABLE issue_history
  ADD COLUMN next_visibility_kind text NOT NULL DEFAULT 'public',
  ADD COLUMN next_visibility_target text,
  ADD COLUMN next_visibility_project_id uuid;
ALTER TABLE comment_activity_audiences
  ADD COLUMN next_visibility_kind text NOT NULL DEFAULT 'public',
  ADD COLUMN next_visibility_target text,
  ADD COLUMN next_visibility_project_id uuid;

-- A search computes the audience keys once. Each candidate does a membership
-- test against this set after its full-text document matches.
CREATE FUNCTION comment_restrictions(person uuid) RETURNS TABLE(project_id uuid,restriction text)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT p.id,selected.restriction
  FROM projects p
  CROSS JOIN LATERAL (SELECT permission_subjects(person,p.id,false) AS tokens OFFSET 0) subject
  CROSS JOIN LATERAL unnest(subject.tokens || CASE WHEN subject.tokens && ARRAY['role:admin','role:member']
    AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=person) THEN ARRAY['internal:'] ELSE '{}'::text[] END) AS selected(restriction)
  WHERE selected.restriction='internal:' OR selected.restriction LIKE 'role:%' OR selected.restriction LIKE 'group:%'
$$;
