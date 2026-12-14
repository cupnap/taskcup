ALTER TABLE chat_installations
  ADD COLUMN disabled_at timestamptz,
  ADD COLUMN connected_at timestamptz,
  ADD COLUMN slack_revision integer NOT NULL DEFAULT 0;

ALTER TABLE chat_deliveries DROP CONSTRAINT chat_deliveries_state_check;
ALTER TABLE chat_deliveries ADD CONSTRAINT chat_deliveries_state_check
  CHECK (state IN ('queued','running','sending','retrying','sent','skipped','failed','cancelled','uncertain'));
DROP INDEX chat_delivery_queue;
CREATE INDEX chat_delivery_queue ON chat_deliveries (available_at,id)
  WHERE state IN ('queued','running','sending','retrying');

CREATE TABLE chat_provider_rate_limits (
  provider text NOT NULL,
  scope text NOT NULL,
  method text NOT NULL,
  lease uuid,
  busy_until timestamptz NOT NULL DEFAULT '-infinity',
  blocked_until timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (provider,scope,method)
);
