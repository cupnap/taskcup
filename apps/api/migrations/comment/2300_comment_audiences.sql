ALTER TABLE issue_comments
  ADD COLUMN visibility_kind text NOT NULL DEFAULT 'public',
  ADD COLUMN visibility_target text,
  ADD COLUMN visibility_project_id uuid,
  ADD COLUMN pinned_at timestamptz,
  ADD CONSTRAINT issue_comment_audience CHECK (
    (visibility_kind='public' AND visibility_target IS NULL AND visibility_project_id IS NULL) OR
    (visibility_kind='internal' AND visibility_target IS NULL AND visibility_project_id IS NOT NULL) OR
    (visibility_kind IN ('role','group') AND visibility_target IS NOT NULL AND visibility_project_id IS NOT NULL)
  ) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('comment.validate_audience','issue_comments','issue_comment_audience');

CREATE TABLE issue_comment_reactions (
  comment_id uuid NOT NULL REFERENCES issue_comments ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  reaction text NOT NULL CHECK (reaction IN ('thumbs-up','heart','laugh','celebrate','eyes','thinking')),
  PRIMARY KEY (comment_id,user_id,reaction)
);

-- Retain the audience if an issue moves. Missing source configuration fails closed.
CREATE FUNCTION comment_visible(kind text, target text, project uuid, person uuid) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN kind='public' THEN true
    WHEN person IS NULL OR NOT EXISTS (SELECT FROM projects p WHERE p.id=project) THEN false
    WHEN kind='internal' THEN NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=person)
      AND coalesce(permission_subjects(person,project,false) && ARRAY['role:admin','role:member'],false)
    WHEN kind IN ('role','group') THEN coalesce(kind || ':' || target = ANY(permission_subjects(person,project,false)),false)
    ELSE false END
$$;

ALTER TABLE issue_history
  ADD COLUMN visibility_kind text NOT NULL DEFAULT 'public',
  ADD COLUMN visibility_target text,
  ADD COLUMN visibility_project_id uuid;

CREATE TABLE comment_activity_audiences (
  comment_id uuid NOT NULL,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('created','edited','deleted')),
  visibility_kind text NOT NULL,
  visibility_target text,
  visibility_project_id uuid NOT NULL,
  PRIMARY KEY (comment_id,kind)
);
CREATE INDEX comment_activity_audiences_issue ON comment_activity_audiences(issue_id);

-- This also covers text revisions produced by a background renderer conversion.
CREATE FUNCTION snapshot_comment_history_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT c.visibility_kind,c.visibility_target,c.visibility_project_id
    INTO NEW.visibility_kind,NEW.visibility_target,NEW.visibility_project_id
    FROM issue_comments c WHERE c.id=substr(NEW.field,strpos(NEW.field,'.')+1)::uuid AND c.issue_id=NEW.issue_id;
  IF NOT FOUND THEN
    NEW.visibility_kind := 'missing';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER snapshot_comment_history_audience BEFORE INSERT ON issue_history FOR EACH ROW
  WHEN (NEW.field ~ '^comment(Body|Visibility|Pin)[.][0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
  EXECUTE FUNCTION snapshot_comment_history_audience();
