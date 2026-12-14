CREATE TABLE incident_zoom_settings (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  account_id text NOT NULL,
  client_id text NOT NULL,
  host text NOT NULL,
  enabled boolean NOT NULL,
  version integer NOT NULL DEFAULT 1
);

CREATE TABLE incident_zoom_meetings (
  id uuid PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  token_id uuid,
  token_oauth_client_id uuid,
  cancellation_actor_id uuid REFERENCES users ON DELETE SET NULL,
  cancellation_token_id uuid,
  cancellation_oauth_client_id uuid,
  request_id uuid NOT NULL,
  topic text NOT NULL,
  starts_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  duration integer NOT NULL CHECK (duration BETWEEN 1 AND 1440),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL CHECK (state IN ('queued','scheduled','cancelling','cancelled','failed','uncertain','expired')),
  remote_id text,
  join_url text,
  post_started boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  UNIQUE (issue_id, request_id),
  CHECK (state <> 'scheduled' OR (remote_id IS NOT NULL AND join_url IS NOT NULL))
);

CREATE INDEX incident_zoom_issue_recent ON incident_zoom_meetings(issue_id,created_at DESC,id DESC);
CREATE INDEX incident_zoom_projects ON incident_zoom_meetings(project_id,state,starts_at);
CREATE INDEX incident_zoom_history_retention ON incident_zoom_meetings(starts_at,id)
  WHERE state IN ('expired','cancelled','failed','scheduled');
CREATE UNIQUE INDEX incident_zoom_one_active ON incident_zoom_meetings(issue_id)
  WHERE state IN ('queued','scheduled','cancelling','uncertain') OR (state='failed' AND remote_id IS NOT NULL);
