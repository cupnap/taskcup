ALTER TABLE webhook_subscriptions
  ADD COLUMN oauth_grant_id uuid REFERENCES oauth_grants ON DELETE CASCADE,
  ADD COLUMN oauth_expires_at timestamptz,
  ADD COLUMN oauth_started_at timestamptz,
  ADD CONSTRAINT oauth_subscription_lifetime CHECK (
    (oauth_grant_id IS NULL)=(oauth_expires_at IS NULL)
    AND (oauth_grant_id IS NULL)=(oauth_started_at IS NULL)
    AND (oauth_grant_id IS NULL OR (owner_id=actor_id AND project_id IS NOT NULL AND plugin_installation_id IS NULL))
  );
CREATE INDEX webhook_oauth_grant ON webhook_subscriptions(oauth_grant_id) WHERE oauth_grant_id IS NOT NULL;

CREATE INDEX webhook_oauth_expiry ON webhook_subscriptions(oauth_expires_at,id) WHERE oauth_expires_at IS NOT NULL;

CREATE FUNCTION oauth_blocked_projects(client uuid) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT DISTINCT target FROM policy_settings, jsonb_array_elements(data_rules) rule,
    LATERAL policy_rule_projects(rule) target
    WHERE rule->'blocks' ? 'apps' AND (coalesce(jsonb_array_length(rule->'appKeys'),0)=0 OR rule->'appKeys' ? client::text)
$$;
CREATE FUNCTION oauth_visible_projects(client uuid) RETURNS uuid[] LANGUAGE sql STABLE AS $$
  WITH blocked AS MATERIALIZED (SELECT oauth_blocked_projects(client) AS id)
  SELECT CASE WHEN EXISTS(SELECT FROM blocked) THEN ARRAY(SELECT p.id FROM projects p WHERE p.id NOT IN (SELECT id FROM blocked)) END
$$;

-- Rotation never replenishes the request budget of the same grant.
ALTER TABLE oauth_request_budgets DROP COLUMN token_id,
  ADD COLUMN grant_id uuid PRIMARY KEY REFERENCES oauth_grants ON DELETE CASCADE;
