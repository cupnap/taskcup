-- TQL and issue details share the attachment count introduced in 2410.
-- Apply the same projection when an existing attachment changes its issue.
CREATE FUNCTION issue_attachment_count_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM issues WHERE id IN (OLD.issue_id,NEW.issue_id) ORDER BY id FOR NO KEY UPDATE;
  UPDATE issues SET attachment_count=attachment_count+CASE WHEN id=NEW.issue_id THEN 1 ELSE -1 END
  WHERE id IN (OLD.issue_id,NEW.issue_id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER issue_attachment_count_moved AFTER UPDATE OF issue_id ON issue_attachments
FOR EACH ROW WHEN (OLD.issue_id IS DISTINCT FROM NEW.issue_id) EXECUTE FUNCTION issue_attachment_count_moved();
