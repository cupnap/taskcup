-- The project administering a rule can differ from the project of its trigger issue.
-- Keep the ordering index scoped by the former even for scheduled runs without an issue.
ALTER TABLE automation_runs ADD COLUMN rule_project_id uuid;
UPDATE automation_runs r SET rule_project_id=d.project_id FROM automation_rules d
WHERE d.id=r.rule_id AND d.project_id IS NOT NULL;
CREATE FUNCTION automation_run_rule_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT project_id INTO NEW.rule_project_id FROM automation_rules WHERE id=NEW.rule_id;
  RETURN NEW;
END $$;
CREATE TRIGGER automation_run_scope BEFORE INSERT OR UPDATE OF rule_id,rule_project_id ON automation_runs
FOR EACH ROW EXECUTE FUNCTION automation_run_rule_scope();
CREATE INDEX automation_runs_project_order ON automation_runs(rule_project_id,created_at DESC,id DESC);
