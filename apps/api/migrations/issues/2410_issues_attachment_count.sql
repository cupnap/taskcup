ALTER TABLE issues ADD COLUMN attachment_count integer;
ALTER TABLE issues ALTER COLUMN attachment_count SET DEFAULT 0,
  ADD CONSTRAINT issue_attachment_count_nonnegative CHECK (attachment_count >= 0) NOT VALID;

INSERT INTO core_backfills(name,completed_at)
SELECT 'issues.attachment_count',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;

-- Lock and update the issue counters before checking the attachment FK. A
-- competing insert otherwise holds a key-share lock while waiting for us.
-- Validate at the end of the statement, keeping the original FK error timing.
ALTER TABLE issue_attachments
  ALTER CONSTRAINT issue_attachments_issue_id_fkey DEFERRABLE INITIALLY IMMEDIATE;
CREATE FUNCTION issue_attachment_count_defer_fk() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SET CONSTRAINTS issue_attachments_issue_id_fkey DEFERRED;
  RETURN NULL;
END;
$$;

CREATE FUNCTION issue_attachment_count_added() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM i.id FROM issues i WHERE i.id IN (SELECT issue_id FROM added)
  ORDER BY i.id FOR NO KEY UPDATE;
  UPDATE issues i SET attachment_count=i.attachment_count+a.count
  FROM (SELECT issue_id,count(*)::int AS count FROM added GROUP BY issue_id) a
  WHERE i.id=a.issue_id;
  SET CONSTRAINTS issue_attachments_issue_id_fkey IMMEDIATE;
  RETURN NULL;
END;
$$;

CREATE FUNCTION issue_attachment_count_removed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM i.id FROM issues i WHERE i.id IN (SELECT issue_id FROM removed)
  ORDER BY i.id FOR NO KEY UPDATE;
  UPDATE issues i SET attachment_count=i.attachment_count-a.count
  FROM (SELECT issue_id,count(*)::int AS count FROM removed GROUP BY issue_id) a
  WHERE i.id=a.issue_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER issue_attachment_count_defer_fk BEFORE INSERT ON issue_attachments
FOR EACH STATEMENT EXECUTE FUNCTION issue_attachment_count_defer_fk();
CREATE TRIGGER issue_attachment_count_added AFTER INSERT ON issue_attachments
REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION issue_attachment_count_added();
CREATE TRIGGER issue_attachment_count_removed AFTER DELETE ON issue_attachments
REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION issue_attachment_count_removed();
