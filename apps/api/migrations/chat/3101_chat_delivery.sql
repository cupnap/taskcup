CREATE TABLE chat_inbound_receipts (
  installation_id uuid NOT NULL REFERENCES chat_installations ON DELETE CASCADE,
  delivery_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (installation_id,delivery_id)
);
CREATE INDEX chat_inbound_receipts_age ON chat_inbound_receipts (received_at,installation_id,delivery_id);

CREATE TABLE chat_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_key text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('channel','personal','automation','security','reply')),
  conversation_id uuid NOT NULL REFERENCES chat_conversations ON DELETE CASCADE,
  subscription_id uuid REFERENCES chat_subscriptions ON DELETE CASCADE,
  link_id uuid REFERENCES chat_links ON DELETE CASCADE,
  rule_id uuid REFERENCES automation_rules ON DELETE CASCADE,
  rule_version bigint,
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  issue_id uuid,
  event_type text,
  owner_id uuid REFERENCES users ON DELETE CASCADE,
  actor_id uuid REFERENCES users ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  available_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','retrying','sent','skipped','failed')),
  attempt_count smallint NOT NULL DEFAULT 0,
  lease uuid
);

CREATE INDEX chat_delivery_queue ON chat_deliveries (available_at,id) WHERE state IN ('queued','running','retrying');
CREATE INDEX chat_delivery_age ON chat_deliveries (created_at,id);
CREATE INDEX chat_delivery_conversation ON chat_deliveries (conversation_id);
CREATE INDEX chat_delivery_subscription ON chat_deliveries (subscription_id) WHERE subscription_id IS NOT NULL;
CREATE INDEX chat_delivery_link ON chat_deliveries (link_id) WHERE link_id IS NOT NULL;
CREATE INDEX chat_delivery_rule ON chat_deliveries (rule_id) WHERE rule_id IS NOT NULL;
