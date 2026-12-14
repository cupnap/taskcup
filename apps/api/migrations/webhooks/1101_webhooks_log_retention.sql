CREATE TABLE webhook_delivery_dedup (
  subscription_id uuid NOT NULL REFERENCES webhook_subscriptions ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  PRIMARY KEY(subscription_id,event_id)
);
CREATE INDEX webhook_delivery_dedup_event ON webhook_delivery_dedup(event_id);

CREATE INDEX webhook_previous_secret_expiry ON webhook_subscriptions(previous_secret_until,id)
  WHERE previous_secret_until IS NOT NULL;
CREATE INDEX webhook_deleted_expiry ON webhook_subscriptions(deleted_at,id) WHERE deleted_at IS NOT NULL;

-- Coalesce repeat requests while a replay is scheduled; a completed replay
-- leaves its history and does not prevent an operator starting another one.
ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_subscription_id_event_id_replay_of_key;
CREATE UNIQUE INDEX webhook_replay_active ON webhook_deliveries(subscription_id,event_id,replay_of)
  WHERE replay_of IS NOT NULL AND status IN ('pending','running','retry');
