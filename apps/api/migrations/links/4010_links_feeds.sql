CREATE TABLE link_feed_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('calendar','spreadsheet')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  token_hash text NOT NULL UNIQUE,
  past_days smallint CHECK (past_days BETWEEN 0 AND 3650),
  future_days smallint CHECK (future_days BETWEEN 0 AND 3650),
  q text CHECK (length(q)<=8192),
  filter_id uuid REFERENCES query_saved_filters(id) ON DELETE CASCADE,
  columns text[] CHECK (cardinality(columns) BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind='calendar' AND project_id IS NOT NULL AND past_days IS NOT NULL AND future_days IS NOT NULL
          AND q IS NULL AND filter_id IS NULL AND columns IS NULL)
      OR (kind='spreadsheet' AND project_id IS NULL AND past_days IS NULL AND future_days IS NULL
          AND (q IS NULL OR filter_id IS NULL)))
);

CREATE INDEX link_feed_subscriptions_owner ON link_feed_subscriptions(owner_id,created_at DESC,id DESC);
CREATE INDEX link_feed_subscriptions_project ON link_feed_subscriptions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX link_feed_subscriptions_filter ON link_feed_subscriptions(filter_id) WHERE filter_id IS NOT NULL;
