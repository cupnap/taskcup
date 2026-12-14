-- Checklist search filters and sorts by one summary per issue instead of aggregating items.
ALTER TABLE issues ADD COLUMN checklist_progress smallint, ADD COLUMN checklist_due date;

CREATE FUNCTION refresh_issue_checklist_summary(issue_ids uuid[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM issues WHERE id=ANY(issue_ids) ORDER BY id FOR UPDATE;
  UPDATE issues i SET checklist_progress=s.progress, checklist_due=s.due
  FROM (
    SELECT target.id,
      floor(100.0*count(c.issue_id) FILTER (WHERE c.done)/nullif(count(c.issue_id),0))::smallint AS progress,
      min(c.due_date) FILTER (WHERE NOT c.done) AS due
    FROM unnest(issue_ids) target(id) LEFT JOIN issue_checklist_items c ON c.issue_id=target.id
    GROUP BY target.id
  ) s
  WHERE i.id=s.id AND (i.checklist_progress,i.checklist_due) IS DISTINCT FROM (s.progress,s.due);
END
$$;

-- Text saved before mentions were checked keeps the mark for good, also after edits and
-- conversion to a document: its mentions show names only of people who may view the issue.
ALTER TABLE issues ADD COLUMN unchecked_mentions boolean NOT NULL DEFAULT true;
ALTER TABLE issues ALTER COLUMN unchecked_mentions SET DEFAULT false;
ALTER TABLE issue_comments ADD COLUMN unchecked_mentions boolean NOT NULL DEFAULT true;
ALTER TABLE issue_comments ALTER COLUMN unchecked_mentions SET DEFAULT false;
