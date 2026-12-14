-- A text-only query needs the issue visibility columns and its creation order.
-- Keep that scan independent of the width and update churn of the issue heap.

CREATE TABLE query_document_issue_rows (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  author_id uuid NOT NULL,
  assignee_id uuid,
  security_level_id uuid,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz
) WITH (fillfactor=90);

-- Existing issues are copied in portions by the query module's background backfill (3616).

CREATE FUNCTION query_sync_document_issue_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE query_document_issue_rows;
  ELSIF TG_OP='DELETE' THEN
    DELETE FROM query_document_issue_rows WHERE id=OLD.id;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO query_document_issue_rows
      VALUES(NEW.id,NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.deleted_at);
  ELSIF (OLD.project_id,OLD.author_id,OLD.assignee_id,OLD.security_level_id,OLD.created_at,OLD.deleted_at)
    IS DISTINCT FROM (NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.deleted_at) THEN
    UPDATE query_document_issue_rows SET project_id=NEW.project_id,author_id=NEW.author_id,
      assignee_id=NEW.assignee_id,security_level_id=NEW.security_level_id,created_at=NEW.created_at,
      deleted_at=NEW.deleted_at WHERE id=OLD.id;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER query_sync_document_issue_row
AFTER INSERT OR UPDATE OF project_id,author_id,assignee_id,security_level_id,created_at,deleted_at OR DELETE ON issues
FOR EACH ROW EXECUTE FUNCTION query_sync_document_issue_row();

CREATE TRIGGER query_truncate_document_issue_rows
AFTER TRUNCATE ON issues FOR EACH STATEMENT EXECUTE FUNCTION query_sync_document_issue_row();
