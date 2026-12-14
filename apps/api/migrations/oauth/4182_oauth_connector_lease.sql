ALTER TABLE webhook_subscriptions
  ADD COLUMN oauth_auto_renew boolean NOT NULL DEFAULT false,
  ADD COLUMN oauth_gap_since timestamptz;
