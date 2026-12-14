ALTER TABLE issues ADD COLUMN checklist_due_dates date[];

-- A separate statement after the row lock gets a fresh READ COMMITTED snapshot,
-- including the items committed by a writer we may have just waited for.
CREATE OR REPLACE FUNCTION refresh_issue_checklist_summary(issue_ids uuid[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM issues WHERE id=ANY(issue_ids) ORDER BY id FOR UPDATE;
  UPDATE issues i SET checklist_progress=s.progress, checklist_due=s.dates[1], checklist_due_dates=s.dates
  FROM (
    SELECT target.id,
      floor(100.0*count(c.issue_id) FILTER (WHERE c.done)/nullif(count(c.issue_id),0))::smallint AS progress,
      array_agg(DISTINCT c.due_date ORDER BY c.due_date) FILTER (WHERE NOT c.done AND c.due_date IS NOT NULL) AS dates
    FROM unnest(issue_ids) target(id) LEFT JOIN issue_checklist_items c ON c.issue_id=target.id
    GROUP BY target.id
  ) s
  WHERE i.id=s.id AND (i.checklist_progress,i.checklist_due,i.checklist_due_dates) IS DISTINCT FROM (s.progress,s.dates[1],s.dates);
END
$$;
