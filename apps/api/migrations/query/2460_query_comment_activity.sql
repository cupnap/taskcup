CREATE TABLE query_comment_activity (
  comment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('created','edited','deleted')),
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (comment_id,kind)
);

INSERT INTO core_backfills(name,completed_at)
SELECT 'query.comment_activity',CASE WHEN EXISTS (SELECT FROM issue_comments) THEN NULL ELSE now() END;

CREATE FUNCTION query_project_comment_creation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at)
  SELECT id,'created',issue_id,author_id,created_at FROM new_comments
  ON CONFLICT (comment_id,kind) DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER query_project_comment_creation AFTER INSERT ON issue_comments
  REFERENCING NEW TABLE AS new_comments FOR EACH STATEMENT EXECUTE FUNCTION query_project_comment_creation();

CREATE INDEX query_comment_activity_by_actor ON query_comment_activity(actor_id,created_at,issue_id);
CREATE INDEX query_comment_activity_by_issue ON query_comment_activity(issue_id);
