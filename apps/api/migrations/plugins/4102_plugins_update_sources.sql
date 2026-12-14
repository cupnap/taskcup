CREATE TABLE plugin_update_sources (
  id uuid PRIMARY KEY REFERENCES plugin_installations ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  url text NOT NULL,
  public_key text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  enabled boolean NOT NULL DEFAULT false,
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_checked_at timestamptz,
  error_code text
);
CREATE INDEX plugin_update_sources_due ON plugin_update_sources(next_check_at,id) WHERE enabled;
