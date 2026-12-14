-- Custom field contexts depend on the issue type. Keep it on the compact rows
-- so field filters and sorts can avoid the full issue heap as well.
DROP TRIGGER query_sync_document_issue_row ON issues;

ALTER TABLE query_document_issue_rows ADD COLUMN type_id uuid;

CREATE OR REPLACE FUNCTION query_sync_document_issue_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE query_document_issue_rows;
  ELSIF TG_OP='DELETE' THEN
    DELETE FROM query_document_issue_rows WHERE id=OLD.id;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO query_document_issue_rows(id,project_id,author_id,assignee_id,security_level_id,created_at,deleted_at,type_id)
      VALUES(NEW.id,NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.deleted_at,NEW.type_id);
  ELSIF (OLD.project_id,OLD.author_id,OLD.assignee_id,OLD.security_level_id,OLD.created_at,OLD.deleted_at,OLD.type_id)
    IS DISTINCT FROM (NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.deleted_at,NEW.type_id) THEN
    UPDATE query_document_issue_rows SET project_id=NEW.project_id,author_id=NEW.author_id,
      assignee_id=NEW.assignee_id,security_level_id=NEW.security_level_id,created_at=NEW.created_at,
      deleted_at=NEW.deleted_at,type_id=NEW.type_id WHERE id=OLD.id;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER query_sync_document_issue_row
AFTER INSERT OR UPDATE OF project_id,author_id,assignee_id,security_level_id,created_at,deleted_at,type_id OR DELETE ON issues
FOR EACH ROW EXECUTE FUNCTION query_sync_document_issue_row();
