-- Field IDs are unique within a provider tenant. Keep that identity when the
-- same tenant is connected to two projects or through two source connections.
CREATE TABLE peer_source_global_fields (
  provider text NOT NULL,
  origin text NOT NULL,
  remote_id text NOT NULL,
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  PRIMARY KEY(provider,origin,remote_id)
);
