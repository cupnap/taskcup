-- Keep the issue row type used by CRM functions intact.
CREATE TABLE taskcup_smoke_issue_channel (
  issue_id uuid PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  channel text NOT NULL DEFAULT 'previous-release'
);

CREATE FUNCTION taskcup_smoke_record_issue_channel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO taskcup_smoke_issue_channel (issue_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER taskcup_smoke_record_issue_channel AFTER INSERT ON issues
FOR EACH ROW EXECUTE FUNCTION taskcup_smoke_record_issue_channel();

INSERT INTO taskcup_smoke_issue_channel (issue_id) SELECT id FROM issues;
