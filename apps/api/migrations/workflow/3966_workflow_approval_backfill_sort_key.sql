-- taskcup:batched
DO $$
DECLARE
  last_project uuid := '00000000-0000-0000-0000-000000000000';
  last_issue uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtext('workflow.approval.roster.names'));
    WITH batch AS MATERIALIZED (
      SELECT project_id,issue_id,approver_ids FROM workflow_approval_search
      WHERE (project_id,issue_id)>(last_project,last_issue) AND approver_name IS NULL AND cardinality(approver_ids)>0
      ORDER BY project_id,issue_id LIMIT 512
    ), keys AS (
      SELECT b.project_id,b.issue_id,b.approver_ids,min(lower(u.name)) AS sort_name
      FROM batch b JOIN LATERAL unnest(b.approver_ids) a(id) ON true JOIN users u USING (id)
      GROUP BY b.project_id,b.issue_id,b.approver_ids
    ), written AS (
      UPDATE workflow_approval_search s SET approver_name=k.sort_name FROM keys k
      WHERE (s.project_id,s.issue_id)=(k.project_id,k.issue_id)
        AND s.approver_ids=k.approver_ids AND s.approver_name IS NULL
    )
    SELECT project_id,issue_id INTO last_project,last_issue FROM batch ORDER BY project_id DESC,issue_id DESC LIMIT 1;
    EXIT WHEN NOT FOUND;
    COMMIT;
  END LOOP;
END
$$;
