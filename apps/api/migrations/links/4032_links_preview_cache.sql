-- Public page metadata shared by every link to the same normalized URL (key = SHA-256 of that URL).
CREATE TABLE link_previews (
  key text PRIMARY KEY CHECK (key ~ '^[0-9a-f]{64}$'),
  preview jsonb,
  expires_at timestamptz NOT NULL
);
CREATE INDEX link_previews_expiry ON link_previews(expires_at);

CREATE TABLE link_preview_owners (
  owner_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last_served_at timestamptz,
  next_ready_at timestamptz NOT NULL DEFAULT 'infinity',
  lease uuid,
  lease_until timestamptz NOT NULL DEFAULT '-infinity'
);
CREATE INDEX link_preview_owners_ready ON link_preview_owners(next_ready_at) WHERE next_ready_at<'infinity';

CREATE TABLE link_preview_jobs (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  owner_id uuid NOT NULL REFERENCES link_preview_owners(owner_id) ON DELETE CASCADE,
  url text NOT NULL CHECK (length(url) <= 16384),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts smallint NOT NULL DEFAULT 0
);
CREATE INDEX link_preview_jobs_ready ON link_preview_jobs(owner_id,ready_at,id);

CREATE TABLE link_preview_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  internal_hosts text[] NOT NULL DEFAULT '{}' CHECK (cardinality(internal_hosts) <= 100),
  fetches_per_minute integer DEFAULT 120 CHECK (fetches_per_minute BETWEEN 1 AND 100000)
);
INSERT INTO link_preview_settings DEFAULT VALUES;

CREATE TABLE link_preview_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  window_start timestamptz NOT NULL DEFAULT '-infinity',
  used integer NOT NULL DEFAULT 0
);
INSERT INTO link_preview_budget DEFAULT VALUES;
