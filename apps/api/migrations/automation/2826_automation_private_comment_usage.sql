ALTER TABLE automation_project_usage ADD COLUMN private_comment_executions bigint NOT NULL DEFAULT 0;

CREATE FUNCTION automation_count_private_comment_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.context->'commentSource' ?| ARRAY['commentAccess','commentNextAccess','commentRunAccess'] THEN
    UPDATE automation_project_usage SET private_comment_executions=private_comment_executions+1
      WHERE queue_owner=NEW.project_id AND month=date_trunc('month',transaction_timestamp() AT TIME ZONE 'UTC')::date;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER automation_private_comment_execution AFTER UPDATE OF steps,context ON automation_runs
  FOR EACH ROW WHEN (OLD.steps=0 AND NEW.steps>0 AND NEW.project_id IS NOT NULL)
  EXECUTE FUNCTION automation_count_private_comment_execution();
