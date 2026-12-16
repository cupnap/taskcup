ALTER TABLE board_sprints ADD COLUMN imported_completion boolean NOT NULL DEFAULT false;
ALTER TABLE board_sprint_history ADD COLUMN imported_interval boolean NOT NULL DEFAULT false;

CREATE TABLE peer_project_rank_positions (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  source_rank text COLLATE "C" NOT NULL,
  local_rank varchar(24) NOT NULL,
  PRIMARY KEY(site_id,issue_id)
);
CREATE INDEX peer_project_rank_order ON peer_project_rank_positions(site_id,source_rank,issue_id);

CREATE TABLE peer_project_sprint_changes (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  event_id text NOT NULL,
  field text NOT NULL,
  happened_at timestamptz NOT NULL,
  previous text,
  following text,
  PRIMARY KEY(binding_id,field,event_id)
);
CREATE TABLE peer_project_sprint_intervals (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  sprint_id uuid NOT NULL REFERENCES board_sprints ON DELETE CASCADE,
  entered_at timestamptz NOT NULL,
  history_id uuid NOT NULL REFERENCES board_sprint_history ON DELETE CASCADE,
  PRIMARY KEY(binding_id,sprint_id,entered_at)
);

-- A visible source field establishes that the issue belonged to the sprint,
-- even when no historical entry time or completion outcome is available.
CREATE TABLE board_imported_sprint_members (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  sprint_id uuid NOT NULL REFERENCES board_sprints ON DELETE CASCADE,
  PRIMARY KEY(issue_id,sprint_id)
);
CREATE INDEX board_imported_sprint_members_scope ON board_imported_sprint_members(sprint_id,issue_id);
