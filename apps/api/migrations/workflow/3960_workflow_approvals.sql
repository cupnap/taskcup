CREATE TABLE workflow_approval_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  workflow_id uuid NOT NULL,
  status_id uuid NOT NULL,
  approved_status_id uuid NOT NULL,
  declined_status_id uuid NOT NULL,
  name text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','declined','cancelled')),
  version integer NOT NULL DEFAULT 1,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  completed_xid xid8,
  latest boolean NOT NULL DEFAULT true,
  CHECK ((state='pending')=(completed_at IS NULL))
);
CREATE UNIQUE INDEX workflow_approval_open_issue ON workflow_approval_rounds(issue_id) WHERE state='pending';
CREATE INDEX workflow_approval_by_issue ON workflow_approval_rounds(issue_id,project_id,requested_at DESC,id DESC);
CREATE UNIQUE INDEX workflow_approval_latest ON workflow_approval_rounds(project_id,issue_id) INCLUDE(id,state) WHERE latest;
CREATE INDEX workflow_approval_by_project ON workflow_approval_rounds(project_id,requested_at DESC,id DESC);
CREATE INDEX workflow_approval_pending_project ON workflow_approval_rounds(project_id,requested_at DESC,id DESC) WHERE state='pending';
CREATE INDEX workflow_approval_retention ON workflow_approval_rounds(completed_at,id) WHERE completed_at IS NOT NULL;

CREATE TABLE workflow_approval_people (
  round_id uuid NOT NULL REFERENCES workflow_approval_rounds ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users,
  decision text CHECK (decision IN ('approve','decline')),
  decided_at timestamptz,
  removed_at timestamptz,
  added_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CHECK ((decision IS NULL)=(decided_at IS NULL)),
  PRIMARY KEY(round_id,user_id)
);
CREATE INDEX workflow_approval_people_user ON workflow_approval_people(user_id,round_id) WHERE removed_at IS NULL AND decision IS NULL;
