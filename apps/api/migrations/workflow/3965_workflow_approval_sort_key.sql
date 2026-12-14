ALTER TABLE workflow_approval_search ADD COLUMN approver_name text;

-- Serialize name edits with roster changes before either statement locks rows.
-- Concurrent roster writes keep sharing the lock with each other.
CREATE FUNCTION workflow_approval_lock_roster_names() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='users' THEN
    PERFORM pg_advisory_xact_lock(hashtext('workflow.approval.roster.names'));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtext('workflow.approval.roster.names'));
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER workflow_approval_lock_roster_names
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_approval_search
  FOR EACH STATEMENT EXECUTE FUNCTION workflow_approval_lock_roster_names();
CREATE TRIGGER workflow_approval_lock_roster_names
  BEFORE UPDATE OF name ON users
  FOR EACH STATEMENT EXECUTE FUNCTION workflow_approval_lock_roster_names();

CREATE FUNCTION workflow_approval_sort_roster() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT min(lower(name)) INTO NEW.approver_name FROM users WHERE id=ANY(NEW.approver_ids);
  RETURN NEW;
END
$$;
CREATE TRIGGER workflow_approval_sort_roster
  BEFORE INSERT OR UPDATE OF approver_ids ON workflow_approval_search
  FOR EACH ROW EXECUTE FUNCTION workflow_approval_sort_roster();

CREATE FUNCTION workflow_approval_sort_on_rename() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH changed AS MATERIALIZED (
    SELECT project_id,issue_id,approver_ids FROM workflow_approval_search
    WHERE approver_ids @> ARRAY[NEW.id] AND (approver_name=lower(OLD.name) OR approver_name>lower(NEW.name))
  ), keys AS (
    SELECT c.project_id,c.issue_id,min(lower(u.name)) AS name
    FROM changed c JOIN LATERAL unnest(c.approver_ids) a(id) ON true JOIN users u USING (id)
    GROUP BY c.project_id,c.issue_id
  )
  UPDATE workflow_approval_search s SET approver_name=k.name FROM keys k
  WHERE (s.project_id,s.issue_id)=(k.project_id,k.issue_id);
  RETURN NULL;
END
$$;
CREATE TRIGGER workflow_approval_sort_on_rename AFTER UPDATE OF name ON users
  FOR EACH ROW WHEN (lower(OLD.name) IS DISTINCT FROM lower(NEW.name)) EXECUTE FUNCTION workflow_approval_sort_on_rename();
