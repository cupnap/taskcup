CREATE TABLE webhook_claim_schedule (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_lane smallint NOT NULL DEFAULT 0 CHECK (next_lane BETWEEN 0 AND 3)
);
INSERT INTO webhook_claim_schedule DEFAULT VALUES;

CREATE INDEX webhook_delivery_recent ON webhook_deliveries(subscription_id,created_at DESC,sequence DESC)
  WHERE status='pending';
