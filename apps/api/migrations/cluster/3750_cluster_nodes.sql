CREATE TABLE cluster_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release text NOT NULL CHECK (release ~ '^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL CHECK (state IN ('ready', 'degraded', 'draining'))
);
