ALTER TABLE webhook_subscriptions ADD COLUMN transport text NOT NULL DEFAULT 'webhook';
ALTER TABLE webhook_subscriptions ADD CONSTRAINT webhook_transport_scope CHECK (
  transport='webhook' OR (transport IN ('slack','teams') AND project_id IS NULL AND
    plugin_installation_id IS NULL AND oauth_grant_id IS NULL AND
    events=ARRAY['security-detect.alert.changed']::text[] AND tql='')
) NOT VALID;
