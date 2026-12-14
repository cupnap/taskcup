-- Older refreshes have no delivery time to prioritize. Let wake handle them first.
ALTER TABLE mail_delivery_head_refreshes ADD COLUMN ready_at timestamptz NOT NULL DEFAULT '-infinity';
