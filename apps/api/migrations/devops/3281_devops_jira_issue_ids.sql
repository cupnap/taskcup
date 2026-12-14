CREATE TABLE devops_jira_issue_ids (
  issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE,
  jira_id bigint GENERATED ALWAYS AS IDENTITY (START WITH 10000) UNIQUE
);

CREATE FUNCTION devops_assign_jira_issue_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO devops_jira_issue_ids(issue_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER devops_assign_jira_issue_id AFTER INSERT ON issues
  FOR EACH ROW EXECUTE FUNCTION devops_assign_jira_issue_id();
