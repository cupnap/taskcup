CREATE TABLE plugin_query_precomputations (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  manifest_version text NOT NULL,
  function_key text NOT NULL,
  argument_hash bytea NOT NULL,
  arguments jsonb NOT NULL,
  issue_ids uuid[] NOT NULL,
  issue_count integer GENERATED ALWAYS AS (cardinality(issue_ids)) STORED,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (installation_id,manifest_version,function_key,argument_hash)
);

CREATE INDEX plugin_query_precomputations_expires ON plugin_query_precomputations(expires_at);
