ALTER TABLE external_links
  ADD COLUMN preview jsonb,
  ADD COLUMN preview_url text,
  ADD COLUMN preview_expires_at timestamptz,
  ADD COLUMN preview_request_version integer,
  ADD COLUMN preview_credential jsonb;

CREATE TABLE external_link_preview_owners (
  owner_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_served_at timestamptz,
  next_ready_at timestamptz NOT NULL DEFAULT 'infinity',
  lease uuid,
  lease_until timestamptz NOT NULL DEFAULT '-infinity'
);

CREATE TABLE external_link_preview_jobs (
  id uuid PRIMARY KEY REFERENCES external_links(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES external_link_preview_owners(owner_id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  version integer NOT NULL,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts smallint NOT NULL DEFAULT 0
);

CREATE INDEX external_link_preview_ready ON external_link_preview_jobs(owner_id,ready_at,id);
CREATE INDEX external_link_preview_owner_ready ON external_link_preview_owners(next_ready_at)
  WHERE next_ready_at<'infinity';
