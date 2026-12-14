DROP INDEX incident_zoom_one_active;

ALTER TABLE incident_zoom_meetings DROP CONSTRAINT incident_zoom_meetings_state_check;
ALTER TABLE incident_zoom_meetings
  ADD CONSTRAINT incident_zoom_meetings_state_check
    CHECK (state IN ('queued','scheduled','rescheduling','cancelling','cancelled','failed','uncertain','expired')),
  ADD COLUMN pending_starts_at timestamptz,
  ADD COLUMN recording_url text,
  ADD COLUMN recording_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN user_hosted boolean NOT NULL DEFAULT false;

ALTER TABLE incident_zoom_settings
  ADD COLUMN authorization_mode text NOT NULL DEFAULT 'account' CHECK (authorization_mode IN ('account','user')),
  ALTER COLUMN account_id DROP NOT NULL,
  ALTER COLUMN host DROP NOT NULL,
  ADD CHECK (authorization_mode='user' OR (account_id IS NOT NULL AND host IS NOT NULL));

CREATE TABLE incident_zoom_authorizations (
  project_id uuid NOT NULL REFERENCES incident_zoom_settings(project_id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL UNIQUE,
  session_id uuid NOT NULL,
  state_hash text UNIQUE,
  configuration_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  issue_key text NOT NULL,
  PRIMARY KEY (project_id,user_id)
);
