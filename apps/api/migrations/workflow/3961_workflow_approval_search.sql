CREATE TABLE workflow_approval_search (
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  round_id uuid NOT NULL UNIQUE REFERENCES workflow_approval_rounds ON DELETE CASCADE,
  state text NOT NULL CHECK (state IN ('pending','approved','declined','cancelled')),
  approver_ids uuid[] NOT NULL,
  PRIMARY KEY (project_id,issue_id)
);

INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
SELECT r.project_id,r.issue_id,r.id,r.state,
  coalesce(array_agg(a.user_id ORDER BY a.user_id) FILTER (WHERE a.user_id IS NOT NULL),'{}'::uuid[])
FROM workflow_approval_rounds r
LEFT JOIN workflow_approval_people a ON a.round_id=r.id AND a.removed_at IS NULL
WHERE r.latest GROUP BY r.id;
