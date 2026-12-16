CREATE TABLE peer_project_passes (
  site_id uuid PRIMARY KEY REFERENCES peer_sync_configurations(site_id) ON DELETE CASCADE,
  source_site_id uuid NOT NULL REFERENCES peer_sync_configurations(site_id) ON DELETE CASCADE,
  remote_project text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  direction text NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound','both')),
  state text NOT NULL DEFAULT 'running' CHECK (state IN ('running','paused','disconnected','authorization','failed')),
  phase text NOT NULL DEFAULT 'snapshot' CHECK (phase IN ('snapshot','changes')),
  checkpoint jsonb NOT NULL DEFAULT '{"page":null,"watermark":null}',
  mapping jsonb NOT NULL DEFAULT '{}',
  processed bigint NOT NULL DEFAULT 0,
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  lease uuid,
  lease_until timestamptz,
  failures integer NOT NULL DEFAULT 0,
  last_problem text,
  UNIQUE(source_site_id,remote_project),
  CHECK ((lease IS NULL) = (lease_until IS NULL))
);
CREATE INDEX peer_project_passes_ready ON peer_project_passes(ready_at,site_id) WHERE state='running';

CREATE TABLE peer_project_reports (
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_id text NOT NULL,
  reason text NOT NULL,
  PRIMARY KEY(site_id,remote_id,reason)
);
CREATE TABLE peer_project_issue_versions (
  binding_id uuid PRIMARY KEY REFERENCES peer_sync_bindings ON DELETE CASCADE,
  remote_hash text NOT NULL,
  local_hash text NOT NULL,
  source_author jsonb,
  source_assignee jsonb
);
CREATE TABLE peer_project_detail_pages (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comment','attachment','worklog')),
  cursor text,
  PRIMARY KEY(binding_id,kind)
);
