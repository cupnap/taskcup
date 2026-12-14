-- The overview counters are a projection of the issues: the backfill rebuilds
-- them at any time. Unlogged, an issue edit writes no WAL for them. Crash
-- recovery and a promoted standby start them empty, together with the state
-- row that the backfill writes in its first portion. Without that row the
-- overview reads the issues and the backfill restarts from the beginning.
TRUNCATE board_issue_counts, board_issue_count_initialized;
ALTER TABLE board_issue_counts SET UNLOGGED;
ALTER TABLE board_issue_count_initialized SET UNLOGGED;
CREATE UNLOGGED TABLE board_issue_count_ready (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), complete boolean NOT NULL);

UPDATE core_backfills SET last_id=NULL,updated_at=now(),
  completed_at=CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END
WHERE name='boards.overview_counts';
INSERT INTO board_issue_count_ready(complete)
SELECT true FROM core_backfills WHERE name='boards.overview_counts' AND completed_at IS NOT NULL;

-- An overview with three labels counts their intersection from the issues
-- that carry all of them. Without statistics the planner may scan a whole
-- partial B-tree index instead; only the label index can answer @>.
CREATE FUNCTION board_issues_with_labels(tags text[]) RETURNS SETOF uuid
LANGUAGE sql STABLE SET enable_seqscan=off SET enable_indexscan=off SET enable_indexonlyscan=off AS $$
  SELECT id FROM issues WHERE labels @> tags AND deleted_at IS NULL AND archived_at IS NULL
$$;

-- The sprints that hold a project's counted issues, one index probe each:
-- the overview never reads other projects' or completed sprints' subtotals.
CREATE INDEX board_issue_counts_sprints ON board_issue_counts(project_id,board_sprint_id)
  WHERE person_kind=0 AND person_id IS NULL AND label IS NULL AND second_label IS NULL AND board_sprint_id IS NOT NULL;
CREATE FUNCTION board_counted_sprints(project uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SET enable_seqscan=off SET enable_bitmapscan=off SET enable_sort=off AS $$
  WITH RECURSIVE sprints(id) AS (
    (SELECT board_sprint_id FROM board_issue_counts
     WHERE project_id=project AND person_kind=0 AND person_id IS NULL AND label IS NULL AND second_label IS NULL
       AND board_sprint_id IS NOT NULL
     ORDER BY board_sprint_id LIMIT 1)
    UNION ALL
    SELECT (SELECT b.board_sprint_id FROM board_issue_counts b
      WHERE b.project_id=project AND b.person_kind=0 AND b.person_id IS NULL AND b.label IS NULL
        AND b.second_label IS NULL AND b.board_sprint_id IS NOT NULL AND b.board_sprint_id>s.id
      ORDER BY b.board_sprint_id LIMIT 1)
    FROM sprints s WHERE s.id IS NOT NULL
  )
  SELECT id FROM sprints WHERE id IS NOT NULL
$$;
