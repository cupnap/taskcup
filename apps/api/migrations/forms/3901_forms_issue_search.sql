ALTER TABLE issues
  ADD COLUMN form_count integer,
  ADD COLUMN open_form_count integer,
  ADD COLUMN submitted_form_count integer,
  ADD COLUMN locked_form_count integer;

CREATE FUNCTION refresh_issue_form_counts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected_sql text;
BEGIN
  affected_sql := CASE TG_OP
    WHEN 'INSERT' THEN 'SELECT DISTINCT issue_id AS id FROM new_forms'
    WHEN 'DELETE' THEN 'SELECT DISTINCT issue_id AS id FROM old_forms'
    ELSE 'SELECT issue_id AS id FROM new_forms UNION SELECT issue_id AS id FROM old_forms'
  END;
  EXECUTE 'WITH affected AS MATERIALIZED (' || affected_sql || '),
    counts AS (
      SELECT target.id,nullif(count(f.id),0)::int AS total,
             nullif(count(f.id) FILTER (WHERE f.status=''open''),0)::int AS open,
             nullif(count(f.id) FILTER (WHERE f.status=''submitted''),0)::int AS submitted,
             nullif(count(f.id) FILTER (WHERE f.status=''locked''),0)::int AS locked
      FROM affected target LEFT JOIN issue_forms f ON f.issue_id=target.id GROUP BY target.id
    )
    UPDATE issues i SET form_count=c.total,open_form_count=c.open,submitted_form_count=c.submitted,locked_form_count=c.locked
    FROM counts c WHERE i.id=c.id AND (i.form_count,i.open_form_count,i.submitted_form_count,i.locked_form_count)
      IS DISTINCT FROM (c.total,c.open,c.submitted,c.locked)';
  RETURN NULL;
END;
$$;

CREATE TRIGGER issue_forms_count_added AFTER INSERT ON issue_forms
REFERENCING NEW TABLE AS new_forms FOR EACH STATEMENT EXECUTE FUNCTION refresh_issue_form_counts();
CREATE TRIGGER issue_forms_count_changed AFTER UPDATE ON issue_forms
REFERENCING OLD TABLE AS old_forms NEW TABLE AS new_forms FOR EACH STATEMENT EXECUTE FUNCTION refresh_issue_form_counts();
CREATE TRIGGER issue_forms_count_removed AFTER DELETE ON issue_forms
REFERENCING OLD TABLE AS old_forms FOR EACH STATEMENT EXECUTE FUNCTION refresh_issue_form_counts();
