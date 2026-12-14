ALTER TABLE issues
  ADD COLUMN worklog_original integer,
  ADD COLUMN worklog_remaining integer,
  ADD COLUMN worklog_spent bigint,
  ADD COLUMN worklog_ratio bigint,
  ADD COLUMN worklog_spent_initialized boolean NOT NULL DEFAULT false;

-- Existing issues are initialized in the worker. An issue created after the
-- migration has no historical entries and can receive deltas immediately.
ALTER TABLE issues ALTER COLUMN worklog_spent_initialized SET DEFAULT true;

ALTER TABLE issue_history ADD COLUMN worklog_restriction text;

ALTER TABLE worklog_entries ADD COLUMN project_id uuid;

-- The totals track all work, regardless of worklog visibility. Issue visibility
-- is resolved on read before including any child contribution.
INSERT INTO core_backfills(name,completed_at) VALUES
  ('worklog.entry_projects',CASE WHEN EXISTS (SELECT FROM worklog_entries) THEN NULL ELSE now() END),
  ('worklog.issue_totals',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END);

-- Separate parent rows keep a logging transaction from locking the parent
-- issue itself in the opposite order to a hierarchy change.
CREATE TABLE worklog_subtask_totals (
  issue_id uuid PRIMARY KEY,
  child_count bigint NOT NULL,
  original_count bigint NOT NULL,
  remaining_count bigint NOT NULL,
  spent_count bigint NOT NULL,
  original_seconds bigint NOT NULL,
  remaining_seconds bigint NOT NULL,
  spent_seconds bigint NOT NULL
);
CREATE INDEX worklog_subtask_spent ON worklog_subtask_totals(spent_seconds,issue_id) WHERE spent_count>0;
CREATE INDEX worklog_subtask_original ON worklog_subtask_totals(original_seconds,issue_id) WHERE original_count>0;
CREATE INDEX worklog_subtask_remaining ON worklog_subtask_totals(remaining_seconds,issue_id) WHERE remaining_count>0;

CREATE FUNCTION worklog_set_issue_ratio() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.worklog_ratio := coalesce(NEW.worklog_spent,0)*100/nullif(NEW.worklog_original,0);
  RETURN NEW;
END;
$$;
CREATE TRIGGER worklog_set_issue_ratio BEFORE INSERT OR UPDATE OF worklog_original,worklog_spent ON issues
FOR EACH ROW EXECUTE FUNCTION worklog_set_issue_ratio();

CREATE FUNCTION worklog_entry_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT project_id INTO NEW.project_id FROM issues WHERE id=NEW.issue_id FOR KEY SHARE;
  RETURN NEW;
END
$$;
CREATE TRIGGER worklog_entry_project BEFORE INSERT OR UPDATE OF issue_id ON worklog_entries
FOR EACH ROW EXECUTE FUNCTION worklog_entry_project();

CREATE FUNCTION worklog_refresh_issue_spent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entries text;
BEGIN
  IF TG_OP='INSERT' THEN
    entries := 'SELECT issue_id,seconds::bigint AS delta FROM new_entries';
  ELSIF TG_OP='DELETE' THEN
    entries := 'SELECT issue_id,-seconds::bigint AS delta FROM old_entries';
  ELSE
    entries := 'SELECT issue_id,seconds::bigint AS delta FROM new_entries
                UNION ALL SELECT issue_id,-seconds::bigint AS delta FROM old_entries';
  END IF;
  EXECUTE 'WITH deltas AS (
    SELECT issue_id,sum(delta)::bigint AS delta FROM (' || entries || ') entries GROUP BY issue_id HAVING sum(delta)<>0
  )
  UPDATE issues i SET worklog_spent=CASE WHEN i.worklog_spent_initialized
    THEN nullif(coalesce(i.worklog_spent,0)+d.delta,0) ELSE i.worklog_spent END
  FROM deltas d WHERE i.id=d.issue_id';
  RETURN NULL;
END
$$;
CREATE TRIGGER worklog_issue_spent_insert AFTER INSERT ON worklog_entries
REFERENCING NEW TABLE AS new_entries FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_spent();
CREATE TRIGGER worklog_issue_spent_update AFTER UPDATE ON worklog_entries
REFERENCING OLD TABLE AS old_entries NEW TABLE AS new_entries
FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_spent();
CREATE TRIGGER worklog_issue_spent_delete AFTER DELETE ON worklog_entries
REFERENCING OLD TABLE AS old_entries FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_spent();

CREATE FUNCTION worklog_refresh_issue_estimates() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE issues i SET worklog_original=NULL,worklog_remaining=NULL FROM old_estimates e WHERE i.id=e.issue_id;
  ELSE
    UPDATE issues i SET worklog_original=e.original_seconds,worklog_remaining=e.remaining_seconds FROM new_estimates e
      WHERE i.id=e.issue_id AND (i.worklog_original,i.worklog_remaining) IS DISTINCT FROM (e.original_seconds,e.remaining_seconds);
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER worklog_issue_estimates_insert AFTER INSERT ON worklog_estimates
REFERENCING NEW TABLE AS new_estimates FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_estimates();
CREATE TRIGGER worklog_issue_estimates_update AFTER UPDATE ON worklog_estimates
REFERENCING NEW TABLE AS new_estimates FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_estimates();
CREATE TRIGGER worklog_issue_estimates_delete AFTER DELETE ON worklog_estimates
REFERENCING OLD TABLE AS old_estimates FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_issue_estimates();

CREATE FUNCTION worklog_refresh_subtask_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  columns constant text := 'parent_id,type_id,deleted_at,worklog_original,worklog_remaining,worklog_spent';
  children text := 'SELECT ' || columns || ',-1 AS sign FROM old_issues WHERE parent_id IS NOT NULL';
BEGIN
  IF TG_OP='UPDATE' THEN
    children := children || ' UNION ALL SELECT ' || columns || ',1 AS sign FROM new_issues WHERE parent_id IS NOT NULL';
  END IF;
  EXECUTE 'WITH deltas AS (
    SELECT i.parent_id AS issue_id,sum(sign) AS child_count,
      coalesce(sum(sign) FILTER (WHERE worklog_original IS NOT NULL),0) AS original_count,
      coalesce(sum(sign) FILTER (WHERE worklog_remaining IS NOT NULL),0) AS remaining_count,
      coalesce(sum(sign) FILTER (WHERE worklog_spent IS NOT NULL),0) AS spent_count,
      sum(sign*coalesce(worklog_original,0)::bigint) AS original_seconds,
      sum(sign*coalesce(worklog_remaining,0)::bigint) AS remaining_seconds,
      sum(sign*coalesce(worklog_spent,0)) AS spent_seconds
    FROM (' || children || ') i JOIN issue_types t ON t.id=i.type_id AND t.subtask
    WHERE i.parent_id IS NOT NULL AND i.deleted_at IS NULL AND
      (worklog_original IS NOT NULL OR worklog_remaining IS NOT NULL OR worklog_spent IS NOT NULL)
    GROUP BY i.parent_id
  )
  INSERT INTO worklog_subtask_totals
    SELECT * FROM deltas
    WHERE (child_count,original_count,remaining_count,spent_count,original_seconds,remaining_seconds,spent_seconds)
      <> (0,0,0,0,0,0,0)
    ORDER BY issue_id
    ON CONFLICT (issue_id) DO UPDATE SET
      child_count=worklog_subtask_totals.child_count+excluded.child_count,
      original_count=worklog_subtask_totals.original_count+excluded.original_count,
      remaining_count=worklog_subtask_totals.remaining_count+excluded.remaining_count,
      spent_count=worklog_subtask_totals.spent_count+excluded.spent_count,
      original_seconds=worklog_subtask_totals.original_seconds+excluded.original_seconds,
      remaining_seconds=worklog_subtask_totals.remaining_seconds+excluded.remaining_seconds,
      spent_seconds=worklog_subtask_totals.spent_seconds+excluded.spent_seconds';
  IF TG_OP='DELETE' THEN
    DELETE FROM worklog_subtask_totals s USING old_issues o WHERE s.issue_id=o.id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER worklog_subtask_totals_update AFTER UPDATE ON issues
REFERENCING OLD TABLE AS old_issues NEW TABLE AS new_issues
FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_subtask_totals();
CREATE TRIGGER worklog_subtask_totals_delete AFTER DELETE ON issues
REFERENCING OLD TABLE AS old_issues FOR EACH STATEMENT EXECUTE FUNCTION worklog_refresh_subtask_totals();

CREATE FUNCTION worklog_move_entry_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE worklog_entries SET project_id=NEW.project_id WHERE issue_id=NEW.id;
  RETURN NULL;
END
$$;
CREATE TRIGGER worklog_move_entry_project AFTER UPDATE OF project_id ON issues
FOR EACH ROW WHEN (NEW.project_id<>OLD.project_id) EXECUTE FUNCTION worklog_move_entry_project();
