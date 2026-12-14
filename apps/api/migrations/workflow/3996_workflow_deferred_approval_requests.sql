ALTER TABLE workflow_approval_rounds ADD COLUMN initial_roster_xid xid8,
  ADD COLUMN source_refresh_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN roster_refresh_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN roster_refresh_actor_id uuid;

CREATE TABLE workflow_deferred_approval_requests (
  round_id uuid NOT NULL REFERENCES workflow_approval_rounds ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('notification','mail','automation')),
  anchor jsonb NOT NULL,
  PRIMARY KEY (round_id,channel)
);
