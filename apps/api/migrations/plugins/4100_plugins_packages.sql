ALTER TABLE plugin_archives
  ADD COLUMN manifest jsonb,
  ADD COLUMN sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$');

ALTER TABLE plugin_installations
  ADD COLUMN previous_manifest jsonb,
  ADD COLUMN previous_archive_id uuid REFERENCES plugin_archives;

CREATE TABLE plugin_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  revision integer NOT NULL DEFAULT 1,
  decided_at timestamptz,
  decided_by uuid REFERENCES users ON DELETE SET NULL
);
CREATE INDEX plugin_requests_recent ON plugin_requests (created_at DESC, id DESC);
CREATE INDEX plugin_requests_by_requester ON plugin_requests (requester_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX plugin_requests_pending ON plugin_requests (requester_id, lower(name)) WHERE status='pending';
