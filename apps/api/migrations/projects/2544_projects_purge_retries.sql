ALTER TABLE projects
  ADD COLUMN trash_purge_failed_at timestamptz,
  ADD COLUMN trash_purge_retry_at timestamptz,
  ADD CHECK (
    (trash_purge_failed_at IS NULL AND trash_purge_retry_at IS NULL)
    OR (trashed_at IS NOT NULL AND trash_purge_failed_at IS NOT NULL AND trash_purge_retry_at IS NOT NULL)
  );

-- The automation migration follows this one on a fresh installation.
-- PL/pgSQL resolves these statements when the purge worker calls the function.
CREATE FUNCTION purge_project_automation(target_project uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  -- Disallow inserts referencing these rules between explicit cleanup and the
  -- project cascade. The lock lasts until the same purge batch commits.
  PERFORM id FROM automation_rules WHERE project_id=target_project ORDER BY id FOR UPDATE;
  DELETE FROM automation_rotation state USING automation_rules rule
    WHERE rule.project_id=target_project AND state.rule_id=rule.id;
  DELETE FROM automation_runs run USING automation_rules rule
    WHERE rule.project_id=target_project AND run.rule_id=rule.id;
END
$$;
