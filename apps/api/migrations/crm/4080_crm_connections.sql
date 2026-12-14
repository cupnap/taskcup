CREATE TABLE crm_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('salesforce','zendesk','hubspot','servicenow')),
  base_url text NOT NULL,
  portal_id text,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  type_id uuid REFERENCES issue_types ON DELETE SET NULL,
  status_map jsonb NOT NULL,
  export_comments boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  delivery_revision integer NOT NULL DEFAULT 1,
  CHECK ((provider='hubspot')=(portal_id IS NOT NULL)),
  CHECK (deleted_at IS NULL OR NOT enabled),
  UNIQUE (id,project_id)
);

CREATE UNIQUE INDEX crm_connections_name ON crm_connections(project_id,lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX crm_connections_page ON crm_connections(project_id,name,id) WHERE deleted_at IS NULL;
CREATE INDEX crm_connections_retention ON crm_connections(deleted_at,id) WHERE deleted_at IS NOT NULL;

CREATE TABLE crm_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  project_id uuid NOT NULL,
  record_id text NOT NULL,
  issue_id uuid REFERENCES issues ON DELETE CASCADE,
  requested_by uuid REFERENCES users ON DELETE SET NULL,
  token_id uuid,
  oauth_client_id uuid,
  request_id uuid NOT NULL DEFAULT gen_random_uuid(),
  delivery_revision integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','linked','source-missing','access-revoked','failed')),
  last_sent_status text,
  FOREIGN KEY (connection_id,project_id) REFERENCES crm_connections(id,project_id) ON DELETE CASCADE,
  UNIQUE (connection_id,record_id),
  CHECK ((issue_id IS NOT NULL)=(state='linked'))
);

CREATE INDEX crm_records_issue ON crm_records(issue_id,project_id) WHERE issue_id IS NOT NULL;
CREATE INDEX crm_records_page ON crm_records(project_id,created_at DESC,id DESC);
CREATE INDEX crm_records_retention ON crm_records(created_at,id) WHERE state IN ('source-missing','access-revoked','failed');

CREATE TABLE crm_deliveries (
  record_id uuid NOT NULL REFERENCES crm_records(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  comment_id uuid,
  delivery_revision integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (record_id,event_id)
);

CREATE INDEX crm_deliveries_retention ON crm_deliveries(created_at,record_id,event_id);
